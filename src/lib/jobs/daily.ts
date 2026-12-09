/**
 * The daily pipeline (owner rework, 2026-12-03): purge → discover → rotation → screen →
 * cleanup. Run by `npm run job -- daily` (src/scripts/job.ts); kept here so it can be tested.
 */
import type { Db } from "@/lib/db/client";
import { httpStats } from "@/lib/http";
import type { ScoringConfig } from "@/lib/scoring/config";

import { cleanupStorage } from "./backfill";
import { DEFAULT_DISCOVER, discoverCandidates, type DiscoverOptions } from "./discover";
import { runForwardLog } from "./forward";
import { runPurge } from "./lifecycle";
import { DEFAULT_ROTATION, pickDailyWallets } from "./rotation";
import { DEFAULT_SCORE, funnelLine, screenWallets } from "./score";
import { JobFailure } from "./util";

export interface DailyOptions {
  discover: DiscoverOptions;
}

export async function dailyJob(
  db: Db,
  cfg: ScoringConfig,
  opts: DailyOptions,
  log: (m: string) => void,
) {
  // Per-step wall time and API traffic, logged and kept in the run's stats.
  const timings: Record<
    string,
    {
      seconds: number;
      requests: number;
      rateLimited: number;
      retries: number;
      retryWaitSeconds: number;
    }
  > = {};
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    const h0 = httpStats();
    try {
      return await fn();
    } finally {
      const h = httpStats();
      const t = {
        seconds: Math.round((Date.now() - t0) / 100) / 10,
        requests: h.requests - h0.requests,
        rateLimited: h.rateLimited - h0.rateLimited,
        retries: h.retries - h0.retries,
        retryWaitSeconds: Math.round((h.retryWaitMs - h0.retryWaitMs) / 100) / 10,
      };
      timings[name] = t;
      log(
        `⏱ ${name}: ${t.seconds}s, ${t.requests} API calls, ${t.rateLimited} × 429, ${t.retries} retries (${t.retryWaitSeconds}s waiting)`,
      );
    }
  };

  // Purge first, so expired and long-unfollowed traders aren't screened again today.
  const purge = await step("purge", () => runPurge(db, cfg, log));
  const discovered = await step("discovery", () => discoverCandidates(db, cfg, opts.discover, log));
  const rotation = await pickDailyWallets(db, discovered.ranked, {
    ...DEFAULT_ROTATION,
    freshCap: opts.discover.maxCandidates,
  });
  log(
    `rotation: ${rotation.followed} followed + ${rotation.discover} in Discover re-checked, ${rotation.fresh.length} new wallets`,
  );
  const screen = await step("screening", () =>
    screenWallets(db, cfg, DEFAULT_SCORE, log, {
      keep: rotation.keep,
      fresh: rotation.fresh,
      profiles: discovered.profiles,
    }),
  );
  // Mostly failed fetches (more than half): an outage, not a day's verdict. Fail loudly so
  // the backup runs retry instead of skipping.
  if (screen.attempted > 0 && screen.errors * 2 > screen.attempted) {
    throw new JobFailure(
      `${screen.errors} of ${screen.attempted} fetches failed (more than half)`,
      { funnel: screen.funnel },
    );
  }
  log(`funnel: ${funnelLine(screen.funnel)}`);
  // After screening, so the forecast uses today's numbers. Never fails the run.
  const forward = await step("forward log", () => runForwardLog(db, new Date(), log));
  const cleaned = await cleanupStorage(db, cfg.failCooldownDays);
  log(
    `removed ${cleaned.markets} orphan markets, ${cleaned.trades} old trades, ${cleaned.snapshots} old leaderboard rows, ${cleaned.cooled} expired cooldown rows`,
  );
  // A shrunken run (e.g. a quick local --limit 5) doesn't count as today's run.
  const full =
    opts.discover.maxCandidates >= DEFAULT_DISCOVER.maxCandidates &&
    opts.discover.perBoard >= DEFAULT_DISCOVER.perBoard;
  return {
    timings,
    full,
    purge,
    discovered: discovered.kept,
    rotation: {
      followed: rotation.followed,
      discover: rotation.discover,
      fresh: rotation.fresh.length,
    },
    funnel: screen.funnel,
    forward,
    cleaned,
  };
}
