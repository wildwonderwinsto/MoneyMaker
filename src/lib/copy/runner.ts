/**
 * In-process engine loop (started from src/instrumentation.ts on the Node server).
 *
 * - Runs a tick every 15, 30 or 60 seconds (Settings → Speed), finer than cron-job.org's
 *   1-minute minimum. cron-job.org keeps pinging /api/cron/tick: that keeps the free
 *   Render instance awake and runs a tick itself if this loop ever stalls.
 * - Listens to Polymarket's real-time feed and copies followed traders within seconds.
 * - Every piece of engine work goes through ONE queue, so nothing overlaps in-process;
 *   the database lease protects against other processes (e.g. `npm run job -- tick`).
 *   A tick's copy phase and housekeeping phase are queued separately, so a real-time
 *   trade never waits behind settlement or price marking.
 */
import type { Db } from "@/lib/db/client";
import { getDb } from "@/lib/db/client";
import { getRiskConfig } from "@/lib/settings";

import type { LeaderTrade } from "./engine";
import { writeEngineStatus } from "./status";
import { TradeStream } from "./stream";
import { engineWallets, runStreamBatch, runTick, type TickStats } from "./tick";

type Log = (msg: string) => void;

/**
 * Render waits 30 s after SIGTERM before SIGKILL (default `maxShutdownDelaySeconds`,
 * render.com/docs/deploys); finish well inside that. Raise both together if needed.
 */
export const SHUTDOWN_DRAIN_MS = 25_000;

export class EngineRunner {
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stream: TradeStream;
  private started = false;
  private streamEnabled = false;
  intervalSeconds = 30;
  nextTickAt: number | null = null;
  lastTickStartedAt: number | null = null;
  lastStats: TickStats | null = null;

  constructor(
    private readonly db: () => Db,
    private readonly log: Log = (m) => console.log(`[engine] ${m}`),
  ) {
    this.stream = new TradeStream({
      onTrades: (trades) => void this.onStreamTrades(trades),
      log: this.log,
    });
  }

  get isRunning() {
    return this.started;
  }

  get streamStatus() {
    return { ...this.stream.status, enabled: this.streamEnabled };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.log("loop started");
    this.drainOnShutdown();
    void this.refresh().finally(() => this.schedule(0));
  }

  /**
   * Render sends SIGTERM on every deploy/restart (`npm start` sets NEXT_MANUAL_SIG_HANDLE, so
   * this handler, not Next.js, decides when to exit). Start no new work, let work in flight
   * finish (each run releases its own lease), then exit, inside Render's grace period.
   * Releasing the lease here would let the next instance run beside a run still writing.
   */
  private drainOnShutdown() {
    const onSignal = (signal: NodeJS.Signals) => {
      void this.shutdown().finally(() => {
        // Exit only if nobody else will (e.g. Next.js, when it handles signals itself).
        if (process.listenerCount(signal) === 0) process.exit(0);
      });
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
  }

  /**
   * Stop the loop and wait for work in flight, at most `timeoutMs`. Returns false if it gave
   * up: that run is cut off when the process exits, and its lease lapses on its own within
   * LEASE_TTL_MS, so the next instance waits rather than overlapping it.
   */
  async shutdown(timeoutMs = SHUTDOWN_DRAIN_MS): Promise<boolean> {
    this.stop();
    this.log("shutting down: waiting for engine work in progress");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const drained = await Promise.race([this.drain().then(() => true as const), deadline]);
    clearTimeout(timer);
    this.log(drained ? "engine work finished" : "gave up waiting; its lease will lapse");
    return drained;
  }

  stop() {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.stream.stop();
  }

  /** Wait until queued engine work (including work queued meanwhile) has finished. */
  private async drain() {
    let current: Promise<unknown>;
    do {
      current = this.queue;
      await current;
    } while (current !== this.queue);
  }

  /** Serialize engine work. A failure never blocks later work. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private schedule(delayMs: number) {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.nextTickAt = Date.now() + delayMs;
    this.timer = setTimeout(() => void this.loopOnce(), delayMs);
    this.timer.unref?.();
  }

  private async loopOnce() {
    const startedAt = Date.now();
    try {
      await this.tick();
    } catch (err) {
      this.log(`tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Keep a steady cadence: the next tick is due `interval` after this one started.
    this.schedule(Math.max(1_000, startedAt + this.intervalSeconds * 1000 - Date.now()));
    await this.publishStatus().catch(() => undefined);
  }

  /** Run one full tick now (queued behind any work in progress). */
  async tick(): Promise<TickStats> {
    this.lastTickStartedAt = Date.now();
    const copy = await this.enqueue(() => runTick(this.db(), Date.now(), { housekeeping: false }));
    const house = await this.enqueue(() => runTick(this.db(), Date.now(), { copy: false }));
    await this.refresh().catch(() => undefined);
    const stats: TickStats = {
      ...copy,
      settled: house.settled,
      hedged: house.hedged,
      closed: copy.closed + house.closed,
      tookProfit: house.tookProfit,
      errors: [...copy.errors, ...house.errors],
      durationMs: copy.durationMs + house.durationMs,
      skipped: copy.skipped ?? house.skipped,
    };
    this.lastStats = stats;
    if (stats.tookProfit) {
      const t = stats.tookProfit;
      this.log(
        `took profit: equity ${t.equity.toFixed(2)} ≥ target ${t.target.toFixed(2)}; sold ${t.sold}, ${t.left} left open`,
      );
    }
    if (stats.errors.length) this.log(`tick errors: ${stats.errors.slice(0, 3).join(" | ")}`);
    return stats;
  }

  private async onStreamTrades(trades: LeaderTrade[]) {
    try {
      const stats = await this.enqueue(() => runStreamBatch(this.db(), trades));
      if (stats.copied || stats.closed) {
        this.log(
          `real-time: ${stats.copied} copied, ${stats.closed} closed in ${stats.durationMs}ms`,
        );
      }
      await writeEngineStatus(this.db(), { lastStreamBatchAt: new Date().toISOString() });
    } catch (err) {
      this.log(`real-time batch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private recovering: Promise<void> | null = null;

  /**
   * Run a catch-up tick in the background (used by /api/cron/tick when the loop looks
   * stalled). Never waits for it: the cron caller must get a fast answer, because
   * cron-job.org counts a slow reply as a failure and disables the job after enough of them.
   * Returns false if a catch-up tick is already running.
   */
  recover(): boolean {
    if (this.recovering) return false;
    this.recovering = this.tick()
      .then(() => this.publishStatus())
      .catch((err) => this.log(`recovery tick failed: ${err instanceof Error ? err.message : err}`))
      .finally(() => {
        this.recovering = null;
      });
    return true;
  }

  /** Re-read settings and the follow list (call after either changes). */
  async refresh() {
    const db = this.db();
    // Followed leaders, plus unfollowed ones we still hold copies from (their exits count).
    const [cfg, watched] = await Promise.all([getRiskConfig(db), engineWallets(db)]);
    this.stream.setFollowed(watched);
    const wantStream = cfg.realtime && watched.length > 0;
    if (wantStream && !this.streamEnabled) this.stream.start();
    if (!wantStream && this.streamEnabled) this.stream.stop();
    this.streamEnabled = wantStream;

    if (cfg.tickIntervalSeconds !== this.intervalSeconds) {
      this.intervalSeconds = cfg.tickIntervalSeconds;
      // Pull the next tick in if the new interval is shorter.
      if (this.nextTickAt && this.lastTickStartedAt) {
        const due = this.lastTickStartedAt + this.intervalSeconds * 1000;
        if (due < this.nextTickAt) this.schedule(Math.max(1_000, due - Date.now()));
      }
    }
  }

  async publishStatus() {
    await writeEngineStatus(this.db(), {
      lastTickAt: new Date().toISOString(),
      lastTickMs: this.lastStats?.durationMs ?? null,
      nextTickAt: this.nextTickAt ? new Date(this.nextTickAt).toISOString() : null,
      intervalSeconds: this.intervalSeconds,
      loopAliveAt: new Date().toISOString(),
      stream: { ...this.stream.status, enabled: this.streamEnabled },
    });
  }
}

const globalForEngine = globalThis as unknown as { __mmEngine?: EngineRunner };

/** The process-wide runner (created on first use; started by instrumentation). */
export function getRunner(): EngineRunner {
  globalForEngine.__mmEngine ??= new EngineRunner(getDb);
  return globalForEngine.__mmEngine;
}

/** Start the loop once per process. */
export function startEngine() {
  getRunner().start();
}

/** Tell a running loop that follows or settings changed (no-op if no loop runs here). */
export async function notifyEngine() {
  const runner = globalForEngine.__mmEngine;
  if (runner?.isRunning) await runner.refresh().catch(() => undefined);
}
