/**
 * The daily pipeline's own decisions (src/lib/jobs/daily.ts): the order of the steps, when
 * a run counts as a success, and what a failed or partial run must not do. Discovery,
 * screening and cleanup are stubbed; they are tested in discover/rotation/jobs tests.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Db } from "@/lib/db/client";
import { blockedWallets, follows, jobRuns, traders } from "@/lib/db/schema";
import { fetchJson } from "@/lib/http";
import * as backfill from "@/lib/jobs/backfill";
import { dailyJob } from "@/lib/jobs/daily";
import * as discover from "@/lib/jobs/discover";
import * as score from "@/lib/jobs/score";
import { runJob, succeededRecently } from "@/lib/jobs/util";
import { DEFAULT_SCORING_CONFIG as cfg } from "@/lib/scoring/config";

import { createTestDb } from "./helpers/db";

vi.mock("@/lib/jobs/discover", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jobs/discover")>()),
  discoverCandidates: vi.fn(),
}));
vi.mock("@/lib/jobs/backfill", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jobs/backfill")>()),
  cleanupStorage: vi.fn(),
}));
vi.mock("@/lib/jobs/score", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jobs/score")>()),
  screenWallets: vi.fn(),
}));

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());

const WALLETS = Array.from({ length: 6 }, (_, i) => `0x${String(i).padStart(40, "0")}`);
const opts = { discover: discover.DEFAULT_DISCOVER };
const DAY = 86_400_000;

const funnel = (): score.FunnelReport => ({
  screened: 6,
  stage1: { entered: 6, passed: 2, fails: {} },
  stage2: { entered: 2, passed: 1, fails: {} },
  stage3: { entered: 1, passed: 1, fails: {} },
  qualified: 1,
  pending: 0,
  errors: 0,
  rechecked: 0,
});
const screened = (errors = 0, attempted = 6) => ({
  funnel: funnel(),
  qualified: [],
  failed: [],
  errors,
  attempted,
});

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete(jobRuns);
  await db.delete(follows);
  await db.delete(traders);
  await db.delete(blockedWallets);
  vi.mocked(discover.discoverCandidates).mockResolvedValue({
    ranked: WALLETS,
    profiles: new Map(),
    boards: 1,
    seen: WALLETS.length,
    skipped: 0,
    kept: WALLETS.length,
    fromHolders: 0,
  });
  vi.mocked(score.screenWallets).mockResolvedValue(screened());
  vi.mocked(backfill.cleanupStorage).mockResolvedValue({
    markets: 0,
    trades: 0,
    snapshots: 0,
    cooled: 0,
  });
});

const lastRun = async () => (await db.select().from(jobRuns)).at(-1)!;

describe("daily job health", () => {
  it("a normal run succeeds and counts as today's run", async () => {
    await runJob(db, "daily", (log) => dailyJob(db, cfg, opts, log));
    expect(await succeededRecently(db, "daily")).toBe(true);
    expect(backfill.cleanupStorage).toHaveBeenCalledWith(db, cfg.failCooldownDays);
  });

  it("screens today's discoveries plus everyone followed or in Discover", async () => {
    await db
      .insert(traders)
      .values([
        { wallet: "0xshown", surfacedAt: new Date() },
        { wallet: "0xfol" },
        { wallet: WALLETS[0] },
      ]);
    await db.insert(follows).values([{ wallet: "0xfol" }, { wallet: WALLETS[0] }]);
    const stats = await runJob(db, "daily", (log) => dailyJob(db, cfg, opts, log));
    const input = vi.mocked(score.screenWallets).mock.calls[0][4];
    expect(input.keep.sort()).toEqual([WALLETS[0], "0xfol", "0xshown"].sort());
    // Someone already followed isn't "new" even when discovery finds them again.
    expect(input.fresh).toEqual(WALLETS.slice(1));
    expect(stats.rotation).toEqual({ followed: 2, discover: 1, fresh: 5 });
  });

  it("purges before discovery, so removed traders aren't screened again the same day", async () => {
    const order: string[] = [];
    vi.mocked(discover.discoverCandidates).mockImplementation(async () => {
      order.push(`discover:${(await db.select().from(blockedWallets)).length}`);
      return {
        ranked: ["0xold"],
        profiles: new Map(),
        boards: 1,
        seen: 1,
        skipped: 0,
        kept: 1,
        fromHolders: 0,
      };
    });
    await db
      .insert(traders)
      .values({ wallet: "0xold", surfacedAt: new Date(Date.now() - 8 * DAY) });
    const on = { ...cfg, purgeMode: "on" as const };
    const stats = await runJob(db, "daily", (log) => dailyJob(db, on, opts, log));
    expect(order).toEqual(["discover:1"]);
    expect(stats.purge).toMatchObject({ mode: "on", expired: 1, purged: 1 });
    // Discovery offered it again (as a test double, it ignores blocks); rotation still drops it.
    expect(vi.mocked(score.screenWallets).mock.calls[0][4].fresh).toEqual([]);
  });

  it("fails, and cleans up nothing, when more than half the fetches failed", async () => {
    // Owner decision (2026-11-08): over 50% failed = an outage, backups retry.
    vi.mocked(score.screenWallets).mockResolvedValue(screened(4, 6));
    await expect(runJob(db, "daily", (log) => dailyJob(db, cfg, opts, log))).rejects.toThrow(
      /4 of 6 fetches failed/,
    );
    expect(backfill.cleanupStorage).not.toHaveBeenCalled();
    const run = await lastRun();
    expect(run.status).toBe("error");
    expect(run.stats).toMatchObject({ funnel: { screened: 6 } });
    expect(await succeededRecently(db, "daily")).toBe(false);
  });

  it("exactly half failing is still a run", async () => {
    vi.mocked(score.screenWallets).mockResolvedValue(screened(3, 6));
    await runJob(db, "daily", (log) => dailyJob(db, cfg, opts, log));
    expect(await succeededRecently(db, "daily")).toBe(true);
  });

  it("records each step's time and API calls in the run's stats (0957678)", async () => {
    // The slow-run investigation relies on these: which step was slow, and whether it was
    // 429s/retries or plain latency. The stubbed screening makes one real (stubbed) request.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ ok: true }));
    vi.mocked(score.screenWallets).mockImplementation(async () => {
      await fetchJson("https://x.test/a", { schema: z.object({ ok: z.boolean() }) });
      return screened();
    });
    await runJob(db, "daily", (log) => dailyJob(db, cfg, opts, log));
    fetchSpy.mockRestore();
    const timings = (await lastRun()).stats?.timings as Record<
      string,
      { seconds: number; requests: number; rateLimited: number }
    >;
    expect(Object.keys(timings ?? {}).sort()).toEqual([
      "discovery",
      "forward log",
      "purge",
      "screening",
    ]);
    expect(timings.screening.requests).toBe(1);
    expect(timings.discovery.requests).toBe(0);
    expect(timings.screening.rateLimited).toBe(0);
  });

  it("saves the Recommended tab's forecast after screening, and reports it", async () => {
    const order: string[] = [];
    vi.mocked(score.screenWallets).mockImplementation(async () => {
      order.push("screen");
      return screened();
    });
    const stats = await runJob(db, "daily", (log) => {
      return dailyJob(db, cfg, opts, (m) => {
        if (m.startsWith("forward log:")) order.push("forward");
        log(m);
      });
    });
    expect(order).toEqual(["screen", "forward"]);
    // Nobody in Discover or followed: nothing to forecast, and the run still succeeds.
    expect(stats.forward).toMatchObject({ logged: false, graded: 0 });
  });

  it("a shrunken run (--limit 5, --per-board) doesn't count as today's run", async () => {
    // Regression (J5): a quick local `daily --limit 5` made the scheduled run skip all day.
    const small = [
      { discover: { ...opts.discover, maxCandidates: 5 } },
      { discover: { ...opts.discover, perBoard: 10 } },
    ];
    const runs = [];
    for (const o of small) runs.push(await runJob(db, "daily", (log) => dailyJob(db, cfg, o, log)));
    expect(await succeededRecently(db, "daily")).toBe(false);
    expect(runs.map((r) => r.full)).toEqual([false, false]);
    // A bigger-than-default pool is still a full run.
    const big = { discover: { ...opts.discover, maxCandidates: 1000 } };
    await runJob(db, "daily", (log) => dailyJob(db, cfg, big, log));
    expect(await succeededRecently(db, "daily")).toBe(true);
  });
});
