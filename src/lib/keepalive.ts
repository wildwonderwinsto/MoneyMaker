/**
 * Keeps the free Render instance awake from inside the process.
 *
 * Render spins a free web service down after 15 minutes without inbound traffic, and the
 * copy engine stops with it. The cron-job.org heartbeat is meant to prevent that, but it
 * cannot be relied on alone: cron-job.org disables a job after repeated failures (a cold
 * start or a slow tick runs past its 30 s timeout), and then nothing wakes the site. On
 * 2026-12-11 the instance slept from ~15:38 to 22:21 UTC that way.
 *
 * A request to our own public URL goes out through Render's proxy, so it counts as inbound
 * traffic. Render sets RENDER_EXTERNAL_URL; without it (local dev, tests) this does nothing.
 * Set KEEPALIVE=off to disable it. It only keeps a running instance awake and cannot wake a
 * sleeping one, which is why the external cron stays as the backup.
 */

/** Well inside Render's 15-minute idle window, so one failed ping doesn't cost the instance. */
export const KEEPALIVE_INTERVAL_MS = 4 * 60_000;
const PING_TIMEOUT_MS = 20_000;

export interface KeepAliveOptions {
  /** Public base URL of this service (default: RENDER_EXTERNAL_URL). */
  url?: string;
  intervalMs?: number;
  fetchFn?: typeof fetch;
  log?: (msg: string) => void;
}

/** Start pinging `<url>/api/health`. Returns a stop function, or null if there is no URL. */
export function startKeepAlive(opts: KeepAliveOptions = {}): (() => void) | null {
  if (process.env.KEEPALIVE === "off") return null;
  const base = (opts.url ?? process.env.RENDER_EXTERNAL_URL ?? "").trim().replace(/\/+$/, "");
  if (!base) return null;
  const target = `${base}/api/health`;
  const fetchFn = opts.fetchFn ?? fetch;
  const log = opts.log ?? ((m) => console.log(`[keepalive] ${m}`));
  let failures = 0;

  const ping = async () => {
    try {
      const res = await fetchFn(target, {
        cache: "no-store",
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (failures > 0) log(`ping ok again after ${failures} failure(s)`);
      failures = 0;
    } catch (err) {
      failures += 1;
      log(`ping ${target} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const timer = setInterval(() => void ping(), opts.intervalMs ?? KEEPALIVE_INTERVAL_MS);
  // The HTTP server keeps the process alive; this timer must never hold up shutdown.
  timer.unref?.();
  log(`pinging ${target} every ${Math.round((opts.intervalMs ?? KEEPALIVE_INTERVAL_MS) / 1000)}s`);
  return () => clearInterval(timer);
}
