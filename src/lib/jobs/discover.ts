/**
 * Discovery: build a candidate pool from (1) the week and month Polymarket leaderboards and
 * (2) the largest holders of the most active markets (traders who never top a leaderboard),
 * then drop wallets that can't qualify using one cheap /v2/user-stats call each.
 *
 * Blocked wallets and wallets still in their failed-screening cooldown are skipped before
 * any call. Nothing is stored for a wallet here: screening stores the ones it checks.
 *
 * Leaderboards rank by total dollars won, which favours whales and one big win. So the
 * kept candidates are ordered by a quality score instead: profit per dollar traded, and
 * appearing in both time windows and several categories.
 */
import { and, gte, isNotNull } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import { leaderboardSnapshots, traders } from "@/lib/db/schema";
import {
  getHolders,
  getLeaderboard,
  getUserStats,
  type LeaderboardCategory,
  type TimePeriod,
} from "@/lib/polymarket/data";
import { getTopMarkets } from "@/lib/polymarket/gamma";
import type { ScoringConfig } from "@/lib/scoring/config";

import { blockedSet } from "./lifecycle";
import { chunk, mapPool, toDate } from "./util";

export interface DiscoverOptions {
  /** Top-N wallets taken from each leaderboard. */
  perBoard: number;
  /** New wallets screened a day (highest discovery score first). */
  maxCandidates: number;
  timePeriods: TimePeriod[];
  categories: LeaderboardCategory[];
  /** Most-active open markets whose biggest holders are added to the pool. */
  holderMarkets: number;
  holdersPerMarket: number;
}

export const DEFAULT_DISCOVER: DiscoverOptions = {
  perBoard: 300,
  // New wallets screened a day. Stage 1 costs one API call each, so this can be large;
  // only Stage 1 survivors get a full history download.
  maxCandidates: 400,
  // No "all": the all-time boards mostly add dormant whales (owner rework, 2026-12-03).
  timePeriods: ["week", "month"],
  categories: ["overall", "politics", "sports", "crypto", "economics", "tech", "culture"],
  holderMarkets: 40,
  holdersPerMarket: 25,
};

interface Candidate {
  wallet: string;
  name: string | null;
  profileImage: string | null;
  xUsername: string | null;
  verified: boolean;
  /** Best leaderboard rank seen; null if found only through market holders. */
  bestRank: number | null;
  category: string | null;
  categoryRank: number;
  /** Distinct leaderboard time windows (week/month/all) the wallet appeared in. */
  periods: Set<string>;
  /** Distinct non-"overall" categories the wallet appeared in. */
  categories: Set<string>;
}

/**
 * Order candidates by quality rather than size (higher = screened first): up to 2 points
 * for appearing in both time windows, up to 1 for breadth across categories, and up to 3
 * for profit per dollar traded (30%+ earns the maximum).
 */
export function discoveryScore(c: {
  periods: number;
  categories: number;
  efficiency: number;
}): number {
  return (
    Math.min(c.periods, 2) +
    0.25 * Math.min(c.categories, 4) +
    Math.min(3, Math.max(0, c.efficiency / 0.1))
  );
}

const newCandidate = (wallet: string): Candidate => ({
  wallet,
  name: null,
  profileImage: null,
  xUsername: null,
  verified: false,
  bestRank: null,
  category: null,
  categoryRank: Infinity,
  periods: new Set(),
  categories: new Set(),
});

/** A discovered wallet's profile, stored by screening if the wallet is checked. */
export type DiscoveredProfile = typeof traders.$inferInsert;

export async function discoverCandidates(
  db: Db,
  cfg: ScoringConfig,
  opts: DiscoverOptions,
  log: (m: string) => void,
  now = new Date(),
): Promise<{
  /** Every qualified wallet, best first: the daily rotation picks from this. */
  ranked: string[];
  profiles: Map<string, DiscoveredProfile>;
  boards: number;
  seen: number;
  skipped: number;
  kept: number;
  fromHolders: number;
}> {
  const pool = new Map<string, Candidate>();
  const snapshots: (typeof leaderboardSnapshots.$inferInsert)[] = [];
  let boards = 0;

  for (const timePeriod of opts.timePeriods) {
    for (const category of opts.categories) {
      const res = await getLeaderboard({
        timePeriod,
        category,
        sortBy: "PNL",
        limit: Math.min(1000, opts.perBoard),
      });
      boards++;
      for (const entry of res.data.slice(0, opts.perBoard)) {
        if (entry.pnl <= 0) continue;
        const wallet = entry.user_id.toLowerCase();
        snapshots.push({
          timePeriod,
          category,
          sortBy: "PNL",
          rank: entry.rank,
          wallet,
          pnl: entry.pnl,
          volume: entry.volume,
        });
        const c = pool.get(wallet) ?? newCandidate(wallet);
        c.name ??= entry.user_name || null;
        c.profileImage ??= entry.profile_image || null;
        c.xUsername ??= entry.x_username || null;
        c.verified ||= entry.verified ?? false;
        c.bestRank = Math.min(c.bestRank ?? Infinity, entry.rank);
        c.periods.add(timePeriod);
        if (category !== "overall") {
          c.categories.add(category);
          if (entry.rank < c.categoryRank) {
            c.category = category;
            c.categoryRank = entry.rank;
          }
        }
        pool.set(wallet, c);
      }
    }
  }
  log(`${boards} leaderboards → ${pool.size} unique wallets`);

  // Biggest holders of today's most active markets: finds steady traders who never
  // reach a leaderboard. Failures here are non-fatal (leaderboards are enough to run).
  let fromHolders = 0;
  try {
    const top = await getTopMarkets(opts.holderMarkets);
    for (const part of chunk(
      top.map((m) => m.conditionId),
      20,
    )) {
      for (const h of await getHolders(part, opts.holdersPerMarket)) {
        const wallet = h.proxy_wallet.toLowerCase();
        if (!pool.has(wallet)) {
          fromHolders++;
          pool.set(wallet, {
            ...newCandidate(wallet),
            name: h.name || null,
            profileImage: h.profile_image || null,
            verified: h.verified ?? false,
          });
        }
      }
    }
    log(`market holders added ${fromHolders} wallets not on any leaderboard`);
  } catch (err) {
    log(`holder discovery skipped: ${err instanceof Error ? err.message : String(err)}`);
  }

  for (const part of chunk(snapshots, 1000)) await db.insert(leaderboardSnapshots).values(part);

  // Blocked wallets never come back; wallets that failed screening wait out their cooldown.
  // Both are skipped before the user-stats call (owner rework, 2026-12-03).
  const blocked = await blockedSet(db);
  const cooling = new Set(
    (
      await db
        .select({ w: traders.wallet })
        .from(traders)
        .where(
          and(
            isNotNull(traders.lastCheckedAt),
            gte(traders.lastCheckedAt, new Date(now.getTime() - cfg.failCooldownDays * 86_400_000)),
          ),
        )
    ).map((r) => r.w),
  );
  const candidates = [...pool.values()].filter(
    (c) => !blocked.has(c.wallet) && !cooling.has(c.wallet),
  );
  const skipped = pool.size - candidates.length;
  log(`skipped ${skipped} blocked or recently screened wallets`);

  // Pre-filter with lifetime stats.
  let statsFailed = 0;
  const stats = await mapPool(candidates, 6, (c) =>
    getUserStats(c.wallet).catch(() => {
      statsFailed++;
      return null;
    }),
  );
  // An outage, not a pool of unqualified wallets: fail rather than report 0 candidates.
  if (candidates.length > 0 && statsFailed === candidates.length) {
    throw new Error(`user-stats failed for all ${candidates.length} candidates`);
  }
  const nowSec = now.getTime() / 1000;

  const kept: Array<{ c: Candidate; score: number }> = [];
  const rows: (typeof traders.$inferInsert)[] = [];
  let losers = 0;
  candidates.forEach((c, i) => {
    const s = stats[i];
    const tradeCount = s?.all_time_pnl?.trade_count ?? null;
    const joinDate = s?.join_date ?? null;
    if (!s) return;
    const days = joinDate ? Math.max(1, (nowSec - joinDate) / 86_400) : null;
    const tooFewMarkets = s.trades < cfg.minMarketsTraded;
    const isBot = tradeCount !== null && days !== null && tradeCount / days > cfg.maxTradesPerDay;
    const realized = s.all_time_pnl?.realized_pnl ?? 0;
    const volume = s.all_time_pnl?.volume_usdc ?? 0;
    // Lifetime losers can't pass the profit checks; don't let them take a slot.
    if (realized <= 0) losers++;
    if (tooFewMarkets || isBot || realized <= 0) return;

    rows.push({
      wallet: c.wallet,
      name: c.name,
      profileImage: c.profileImage,
      xUsername: c.xUsername,
      verifiedBadge: c.verified,
      tradeCount,
      marketsTraded: s.trades,
      joinedAt: toDate(joinDate),
      bestRank: c.bestRank,
      leaderboardCategory: c.category,
    });
    kept.push({
      c,
      score: discoveryScore({
        periods: c.periods.size,
        categories: c.categories.size,
        efficiency: volume > 0 ? realized / volume : 0,
      }),
    });
  });
  kept.sort((a, b) => b.score - a.score);
  log(`dropped ${losers} lifetime-losing wallets`);

  const profiles = new Map(rows.map((r) => [r.wallet, r]));
  const ranked = kept.map((k) => k.c.wallet);
  log(`pre-filter kept ${kept.length}/${candidates.length}`);
  return {
    ranked,
    profiles,
    boards,
    seen: pool.size,
    skipped,
    kept: kept.length,
    fromHolders,
  };
}
