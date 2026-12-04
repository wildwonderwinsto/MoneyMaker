/**
 * Screening (owner rework, 2026-12-03): the staged funnel that decides who appears in
 * Discover. Cheap stages run first so the expensive ones only see survivors:
 *
 *   Stage 1  one /v2/user-pnl call: pace (trades by day) and weekly consistency
 *   Stage 2  full positions backfill: sample, edge, concentration, bots, copyable share
 *   Stage 3  copy replay: buys replayed `copyDelaySeconds` late with slippage and fees
 *
 * Two groups of wallets are screened:
 *   keep   followed and Discover traders: always measured through every stage (their
 *          cards show the latest numbers, with ⚠ on checks they now fail); never discarded
 *   fresh  new wallets from discovery: stop at the first stage they fail; failed ones are
 *          discarded into cooldown, qualified ones enter Discover
 */
import { and, inArray, isNotNull, sql } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import { markets, traderPositions, traders, traderScores } from "@/lib/db/schema";
import { getMidpoints, getPriceHistory, type PricePoint } from "@/lib/polymarket/clob";
import {
  collect,
  getActivity,
  getUserPnl,
  paginate,
  tradeIds,
  type Activity,
  type PnlPoint,
} from "@/lib/polymarket/data";
import {
  DEFAULT_TAKER_FEE_RATE,
  gammaTime,
  getMarketsByConditionIds,
  isComboCondition,
  resolvedPayouts,
  takerFeeRate,
} from "@/lib/polymarket/gamma";
import type { ScoringConfig } from "@/lib/scoring/config";
import {
  computeMetrics,
  paceMetrics,
  type CopyFilter,
  type CopyReplay,
  type MetricsInput,
  type PaceMetrics,
  type PnlPointRecord,
  type PositionRecord,
  type TraderMetrics,
} from "@/lib/scoring/metrics";
import { scoreTrader, type ScoreResult, type Stage } from "@/lib/scoring/score";
import { getRiskConfig } from "@/lib/settings";

import { recentProfile } from "./activityHistory";
import { backfillTrader, DEFAULT_BACKFILL, resolveMarkets } from "./backfill";
import type { DiscoveredProfile } from "./discover";
import { discardFailed } from "./lifecycle";
import { chunk, mapPool, toDate, toEpoch } from "./util";

export interface ScoreOptions {
  /** Copy replays a run (each is minute price history per trade: the slow part). */
  replayBudget: number;
  replaysPerTrader: number;
  /**
   * Most trades fetched per trader for replays. The API returns newest first, so a low cap
   * silently shrinks the window.
   */
  maxReplayTrades: number;
}

export const DEFAULT_SCORE: ScoreOptions = {
  replayBudget: 80,
  replaysPerTrader: 150,
  maxReplayTrades: 20_000,
};

/** How long a followed or Discover trader's last copy replay stands in for a new one. */
export const REPLAY_REUSE_DAYS = 7;

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

/** The stored columns screening reads. */
const SCORING_COLUMNS = {
  wallet: traderPositions.wallet,
  conditionId: traderPositions.conditionId,
  tokenId: traderPositions.tokenId,
  eventId: traderPositions.eventId,
  category: traderPositions.category,
  status: traderPositions.status,
  avgPrice: traderPositions.avgPrice,
  size: traderPositions.size,
  sharesBought: traderPositions.sharesBought,
  realizedPnl: traderPositions.realizedPnl,
  unrealizedPnl: traderPositions.unrealizedPnl,
  won: traderPositions.won,
  firstEntryAt: traderPositions.firstEntryAt,
  lastActivityAt: traderPositions.lastActivityAt,
  endDate: traderPositions.endDate,
};
type PositionRow = Pick<
  typeof traderPositions.$inferSelect,
  Exclude<keyof typeof SCORING_COLUMNS, "wallet">
>;

/**
 * DB row → scoring record. A position is finished once resolved or fully exited. The API's
 * CLOSED status counts as exited: it often leaves dust (a few hundredths of a share) that
 * would otherwise keep a large realized loss out of the score until the market ends.
 */
export function toPositionRecord(r: PositionRow): PositionRecord {
  const finished = r.won !== null || r.status === "CLOSED" || (r.size ?? 0) < 1e-6;
  return {
    conditionId: r.conditionId,
    tokenId: r.tokenId,
    eventId: r.eventId,
    category: r.category,
    avgPrice: r.avgPrice ?? 0,
    sharesBought: r.sharesBought ?? r.size ?? 0,
    // total PnL: realized + unrealized (an unredeemed loser is marked at 0).
    realizedPnl: (r.realizedPnl ?? 0) + (finished ? (r.unrealizedPnl ?? 0) : 0),
    unrealizedPnl: finished ? 0 : (r.unrealizedPnl ?? 0),
    closed: finished,
    won: r.won,
    firstEntryAt: toEpoch(r.firstEntryAt),
    lastActivityAt: toEpoch(r.lastActivityAt),
    endAt: toEpoch(r.endDate),
  };
}

/** Stored positions of these wallets, with each market's settlement time and game start. */
export async function loadPositions(
  db: Db,
  wallets: string[],
): Promise<Map<string, PositionRecord[]>> {
  const out = new Map<string, PositionRecord[]>(wallets.map((w) => [w, []]));
  for (const part of chunk(wallets, 50)) {
    // Unknown cost (shares from splits/conversions, see backfill) isn't scored.
    const rows = await db
      .select(SCORING_COLUMNS)
      .from(traderPositions)
      .where(and(inArray(traderPositions.wallet, part), isNotNull(traderPositions.sharesBought)));
    const settled = new Map<string, { at: number | null; start: number | null }>();
    for (const ids of chunk([...new Set(rows.map((r) => r.conditionId))], 1000)) {
      const found = await db
        .select({ id: markets.conditionId, at: markets.resolvedAt, start: markets.gameStartTime })
        .from(markets)
        .where(inArray(markets.conditionId, ids));
      for (const m of found) settled.set(m.id, { at: toEpoch(m.at), start: toEpoch(m.start) });
    }
    for (const r of rows) {
      if (r.sharesBought === null) continue;
      const s = settled.get(r.conditionId);
      out.get(r.wallet)?.push({
        ...toPositionRecord(r),
        resolvedAt: s?.at ?? null,
        gameStartAt: s?.start ?? null,
      });
    }
  }
  return out;
}

/** API points → the records paceMetrics reads (trading P&L, not rebates or rewards). */
export function toPnlRecords(points: PnlPoint[]): PnlPointRecord[] {
  return points
    .map((p) => ({
      ts: p.timestamp,
      pnl: p.position_pnl ?? p.economic_pnl ?? p.realized_pnl ?? null,
      tradeCount: p.trade_count ?? null,
    }))
    .filter((p): p is PnlPointRecord => p.pnl !== null);
}

// ---------------------------------------------------------------------------
// Copy replay
// ---------------------------------------------------------------------------

/**
 * `k` items spread evenly over the whole list. Regression: a whole-number step (every
 * 1st/2nd/… item, then the first k) took only the newest k when there were fewer than 2k
 * items. Pure (tested).
 */
export function evenSample<T>(items: T[], k: number): T[] {
  const n = Math.min(k, items.length);
  return Array.from({ length: n }, (_, i) => items[Math.floor((i * items.length) / n)]);
}

/** Our entry `delay` seconds after the leader, plus slippage; null if no nearby price. */
export function delayedEntryPrice(
  history: PricePoint[],
  ts: number,
  delay: number,
  slippage: number,
  toleranceSeconds = 900,
): number | null {
  const target = ts + delay;
  const pt = history.find((h) => h.t >= target && h.t <= target + toleranceSeconds);
  return pt ? Math.min(0.999, pt.p + slippage) : null;
}

/**
 * Replay the leader's buys of the last `copyLookbackDays` as if copied `copyDelaySeconds`
 * late (slippage + taker fee, mirrored sells), only trades the copy engine would copy.
 */
export async function buildCopyReplays(
  db: Db,
  wallet: string,
  cfg: ScoringConfig,
  opts: ScoreOptions,
  now: number,
): Promise<CopyReplay[]> {
  // The engine's own filters, so the replay copies what the engine would.
  const { minLeaderUsd, skipInPlay, minEntryPrice, maxEntryPrice } = await getRiskConfig(db);
  const start = Math.floor(now - cfg.copyLookbackDays * 86_400);
  const trades: Activity[] = await collect(
    paginate((cursor) => getActivity({ user: wallet, type: "TRADE", start, cursor }), {
      maxItems: opts.maxReplayTrades,
    }),
  );
  const valid = trades.filter(
    (t) => t.token_id && t.side && t.price !== null && t.price !== undefined,
  );
  const ids = tradeIds(valid);
  const rows = valid.map((t, i) => ({
    id: ids[i],
    ts: toDate(t.timestamp)!,
    conditionId: t.condition_id,
    tokenId: t.token_id!,
    side: t.side!,
    price: t.price!,
    size: t.size,
    usdcSize: t.usdc_size,
    outcomeIndex: t.outcome_index ?? null,
  }));
  const buys = rows.filter(
    (t) =>
      t.side === "BUY" &&
      t.usdcSize >= minLeaderUsd &&
      t.price >= minEntryPrice &&
      t.price <= maxEntryPrice &&
      toEpoch(t.ts)! < now - cfg.copyDelaySeconds - 900 &&
      // Combo bets can't be copied (no order book).
      !isComboCondition(t.conditionId),
  );
  if (buys.length === 0) return [];
  // Same rule as the engine: no buys after a game started. Twice the sample is looked up
  // and in-play buys dropped before the final pick.
  const candidates = evenSample(buys, opts.replaysPerTrader * 2);
  const marketsById = new Map(
    (await getMarketsByConditionIds([...new Set(candidates.map((s) => s.conditionId))])).map(
      (m) => [m.conditionId, m],
    ),
  );
  const inPlay = (t: (typeof buys)[number]) => {
    const gs = gammaTime(marketsById.get(t.conditionId)?.gameStartTime);
    return skipInPlay && gs !== null && toEpoch(t.ts)! >= gs.getTime() / 1000;
  };
  const sample = evenSample(
    candidates.filter((t) => !inPlay(t)),
    opts.replaysPerTrader,
  );
  const exits = leaderExits(rows);
  const mids = await getMidpoints(sample.map((s) => s.tokenId));

  const replayed = await mapPool(sample, 3, async (t): Promise<CopyReplay | null> => {
    const ts = toEpoch(t.ts)!;
    const history = await getPriceHistory(t.tokenId, {
      startTs: ts,
      endTs: ts + cfg.copyDelaySeconds + 900,
      fidelity: 1,
    }).catch(() => []);
    const delayedPrice = delayedEntryPrice(history, ts, cfg.copyDelaySeconds, cfg.copySlippage);
    if (delayedPrice === null) return null;

    const market = marketsById.get(t.conditionId);
    // Settled: $1 / $0, or $0.50 for a 50/50 resolution. Otherwise mark at the midpoint.
    const payouts = market ? resolvedPayouts(market) : null;
    let holdValue: number | undefined;
    if (payouts && t.outcomeIndex !== null) holdValue = payouts[t.outcomeIndex];
    else holdValue = mids.get(t.tokenId);
    if (holdValue === undefined) return null;
    // Copies take liquidity: the taker fee on entry and any mirrored sell. Redeeming is free.
    const rate = market ? takerFeeRate(market) : DEFAULT_TAKER_FEE_RATE;
    const afterFee = (p: number, sign: 1 | -1) => p + sign * rate * p * (1 - p);
    // The engine mirrors sells: the part the leader sold exits near their sell price.
    const exit = exits.get(t.id);
    const exitValue = exit
      ? exit.soldFraction * afterFee(Math.max(0, exit.avgPrice - cfg.copySlippage), -1) +
        (1 - exit.soldFraction) * holdValue
      : holdValue;
    return {
      delayedPrice: afterFee(delayedPrice, 1),
      exitValue,
      weight: t.usdcSize,
      ts,
      open: !payouts && (exit?.soldFraction ?? 0) < 0.98,
    };
  });
  return replayed.filter((r): r is CopyReplay => !!r);
}

interface TradeRow {
  id: string;
  ts: Date;
  tokenId: string;
  side: string;
  price: number;
  size: number;
}

/**
 * For each BUY: what share of the shares held at that point the leader later sold, and
 * at what average price. Shares are tracked first-in-first-out per token. Pure (tested).
 */
export function leaderExits(
  rows: TradeRow[],
): Map<string, { soldFraction: number; avgPrice: number }> {
  const out = new Map<string, { soldFraction: number; avgPrice: number }>();
  const byToken = new Map<string, TradeRow[]>();
  for (const r of rows) byToken.set(r.tokenId, [...(byToken.get(r.tokenId) ?? []), r]);
  for (const list of byToken.values()) {
    list.sort((a, b) => a.ts.getTime() - b.ts.getTime());
    const lots: Array<{ id: string; size: number; left: number; proceeds: number }> = [];
    for (const r of list) {
      if (r.side === "BUY") {
        lots.push({ id: r.id, size: r.size, left: r.size, proceeds: 0 });
        continue;
      }
      let toSell = r.size;
      for (const lot of lots) {
        if (toSell <= 1e-9) break;
        const take = Math.min(lot.left, toSell);
        lot.left -= take;
        lot.proceeds += take * r.price;
        toSell -= take;
      }
    }
    for (const lot of lots) {
      const sold = lot.size - lot.left;
      if (sold > 1e-9 && lot.size > 0) {
        out.set(lot.id, { soldFraction: sold / lot.size, avgPrice: lot.proceeds / sold });
      }
    }
  }
  return out;
}

/** The copy fields a replay measures, reused as a set. */
const COPY_FIELDS = [
  "copyRoi",
  "copyRoiShrunk",
  "copyRoiUpper",
  "copyEffectiveN",
  "copyOpenReplays",
  "nCopyReplays",
  "copyReplayedAt",
] as const satisfies readonly (keyof TraderMetrics)[];

/**
 * A trader not replayed this run keeps their last replay's copy numbers for up to
 * REPLAY_REUSE_DAYS instead of reading "not measured". Pure (tested).
 */
export function withStoredReplay(
  m: TraderMetrics,
  stored: Record<string, unknown> | undefined,
  now: number,
): TraderMetrics {
  if (!stored || m.copyReplayedAt !== null) return m;
  const at = stored.copyReplayedAt;
  if (typeof at !== "number" || now - at > REPLAY_REUSE_DAYS * 86_400) return m;
  const out: Record<string, unknown> = { ...m };
  for (const k of COPY_FIELDS) out[k] = stored[k] ?? m[k];
  return out as unknown as TraderMetrics;
}

// ---------------------------------------------------------------------------
// The funnel
// ---------------------------------------------------------------------------

export interface StageReport {
  /** Fresh wallets that entered the stage. */
  entered: number;
  passed: number;
  /** Among the fresh wallets that stopped here: how many failed each check. */
  fails: Record<string, number>;
}

export interface FunnelReport {
  screened: number;
  stage1: StageReport;
  stage2: StageReport;
  stage3: StageReport;
  /** Fresh wallets that qualified today and entered Discover. */
  qualified: number;
  /** Fresh Stage 2 survivors not replayed (replay budget): screened again tomorrow. */
  pending: number;
  /** Fresh wallets whose data couldn't be fetched: screened again later. */
  errors: number;
  /** Followed and Discover traders re-measured. */
  rechecked: number;
}

const emptyStage = (): StageReport => ({ entered: 0, passed: 0, fails: {} });

/** Short funnel line for the Discover tab. Pure (tested). */
export function funnelLine(f: FunnelReport): string {
  return `${f.screened.toLocaleString("en-US")} screened → ${f.stage1.passed} active & consistent → ${f.stage2.passed} clean → ${f.qualified} copyable`;
}

export interface ScreenInput {
  keep: string[];
  fresh: string[];
  profiles?: Map<string, DiscoveredProfile>;
}

/** The engine's copy filters, as the copyable-trades count needs them. */
async function copyFilterOf(db: Db): Promise<CopyFilter> {
  const risk = await getRiskConfig(db);
  return {
    minUsd: risk.minLeaderUsd,
    minPrice: risk.minEntryPrice,
    maxPrice: risk.maxEntryPrice,
    skipInPlay: risk.skipInPlay,
  };
}

export async function screenWallets(
  db: Db,
  cfg: ScoringConfig,
  opts: ScoreOptions,
  log: (m: string) => void,
  input: ScreenInput,
): Promise<{
  funnel: FunnelReport;
  qualified: string[];
  failed: string[];
  /** Fetch failures (Stage 1 or backfill), any group. */
  errors: number;
  /** Wallets that reached a fetch (for the job's health check). */
  attempted: number;
}> {
  const nowDate = new Date();
  const now = Math.floor(nowDate.getTime() / 1000);
  const keepSet = new Set(input.keep);
  const fresh = input.fresh.filter((w) => !keepSet.has(w));
  const all = [...input.keep, ...fresh];
  const funnel: FunnelReport = {
    screened: fresh.length,
    stage1: emptyStage(),
    stage2: emptyStage(),
    stage3: emptyStage(),
    qualified: 0,
    pending: 0,
    errors: 0,
    rechecked: 0,
  };
  const copyFilter = await copyFilterOf(db);
  let errors = 0;

  // Profiles first, so every screened wallet has a row to stamp.
  const profileRows = all.map((w) => input.profiles?.get(w) ?? { wallet: w });
  for (const part of chunk(profileRows, 500)) {
    await db
      .insert(traders)
      .values(part)
      .onConflictDoUpdate({
        target: traders.wallet,
        set: {
          name: sql`coalesce(excluded.name, ${traders.name})`,
          profileImage: sql`coalesce(excluded.profile_image, ${traders.profileImage})`,
          xUsername: sql`coalesce(excluded.x_username, ${traders.xUsername})`,
          verifiedBadge: sql`excluded.verified_badge or ${traders.verifiedBadge}`,
          tradeCount: sql`coalesce(excluded.trade_count, ${traders.tradeCount})`,
          marketsTraded: sql`coalesce(excluded.markets_traded, ${traders.marketsTraded})`,
          joinedAt: sql`coalesce(excluded.joined_at, ${traders.joinedAt})`,
          bestRank: sql`coalesce(excluded.best_rank, ${traders.bestRank})`,
          leaderboardCategory: sql`coalesce(excluded.leaderboard_category, ${traders.leaderboardCategory})`,
          updatedAt: nowDate,
        },
      });
  }
  const profiles = new Map<string, { tradeCount: number | null; joinDate: number | null }>();
  for (const part of chunk(all, 500)) {
    const rows = await db
      .select({ w: traders.wallet, n: traders.tradeCount, joined: traders.joinedAt })
      .from(traders)
      .where(inArray(traders.wallet, part));
    for (const r of rows) profiles.set(r.w, { tradeCount: r.n, joinDate: toEpoch(r.joined) });
  }

  const inputs = new Map<string, MetricsInput>();
  const results = new Map<string, ScoreResult>();
  const metrics = new Map<string, TraderMetrics>();
  const failed: string[] = [];
  const stoppedAt = new Map<string, Stage>();
  const measure = (w: string, stage: Stage) => {
    const m = computeMetrics(inputs.get(w)!, cfg);
    metrics.set(w, m);
    const r = scoreTrader(m, cfg, stage);
    results.set(w, r);
    return r;
  };
  const stop = (w: string, stage: Stage) => {
    stoppedAt.set(w, stage);
    failed.push(w);
    const report = funnel[`stage${stage}`];
    for (const c of results.get(w)!.checks)
      if ((c.stage ?? 3) === stage && !c.ok) report.fails[c.code] = (report.fails[c.code] ?? 0) + 1;
  };

  // Stage 1: pace and weekly consistency, one call each.
  const pnl = new Map<string, PnlPoint[]>();
  await mapPool(all, 4, async (w) => {
    try {
      const points = await getUserPnl({ user: w, interval: "all", fidelity: "1d" });
      pnl.set(w, points);
      const pace: PaceMetrics = paceMetrics(toPnlRecords(points), now, cfg.windowDays);
      inputs.set(w, {
        wallet: w,
        pace,
        positions: [],
        activity: profiles.get(w) ?? { tradeCount: null, joinDate: null },
        copyFilter,
        copyReplays: null,
        now,
      });
    } catch (err) {
      errors++;
      if (!keepSet.has(w)) funnel.errors++;
      log(`P&L fetch failed for ${w}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  const stage2: string[] = [];
  for (const w of all) {
    if (!inputs.has(w)) continue;
    const r = measure(w, 1);
    if (keepSet.has(w)) {
      stage2.push(w);
      continue;
    }
    funnel.stage1.entered++;
    if (r.qualified) {
      funnel.stage1.passed++;
      stage2.push(w);
    } else stop(w, 1);
  }
  log(
    `stage 1: ${funnel.stage1.passed}/${funnel.stage1.entered} new wallets active and consistent`,
  );

  // Stage 2: full positions history for survivors (and every kept trader).
  const backfilled: string[] = [];
  await mapPool(stage2, 3, async (w) => {
    try {
      await backfillTrader(db, w, DEFAULT_BACKFILL, pnl.get(w));
      backfilled.push(w);
    } catch (err) {
      errors++;
      if (!keepSet.has(w)) funnel.errors++;
      log(`backfill failed for ${w}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  await resolveMarkets(db, log);
  const positions = await loadPositions(db, backfilled);
  for (const w of backfilled) inputs.set(w, { ...inputs.get(w)!, positions: positions.get(w)! });
  // The recent bot check (last 30 days of activity) only for wallets still in the running.
  const stage3: string[] = [];
  const recentFor: string[] = [];
  for (const w of backfilled) {
    const r = measure(w, 2);
    if (keepSet.has(w) || r.qualified) recentFor.push(w);
    else {
      funnel.stage2.entered++;
      stop(w, 2);
    }
  }
  await mapPool(recentFor, 2, async (w) => {
    try {
      const p = await recentProfile(w, now);
      inputs.set(w, { ...inputs.get(w)!, recentActivity: p });
    } catch {
      // Falls back to the lifetime bot check.
    }
  });
  for (const w of recentFor) {
    const r = measure(w, 2);
    if (keepSet.has(w)) {
      stage3.push(w);
      continue;
    }
    funnel.stage2.entered++;
    if (r.qualified) {
      funnel.stage2.passed++;
      stage3.push(w);
    } else stop(w, 2);
  }
  log(`stage 2: ${funnel.stage2.passed}/${funnel.stage2.entered} new wallets clean`);

  // Stage 3: copy replay. New survivors first (they need a verdict), best score first;
  // then kept traders whose last replay is too old to reuse, oldest first.
  const stored = new Map<string, Record<string, unknown>>();
  for (const part of chunk(input.keep, 500)) {
    const rows = await db
      .select({ w: traderScores.wallet, metrics: traderScores.metrics })
      .from(traderScores)
      .where(inArray(traderScores.wallet, part));
    for (const r of rows) stored.set(r.w, r.metrics);
  }
  const reusable = (w: string) => {
    const at = stored.get(w)?.copyReplayedAt;
    return typeof at === "number" && now - at <= REPLAY_REUSE_DAYS * 86_400;
  };
  const freshQueue = stage3
    .filter((w) => !keepSet.has(w))
    .sort((a, b) => results.get(b)!.score - results.get(a)!.score);
  const keepQueue = stage3
    .filter((w) => keepSet.has(w) && !reusable(w))
    .sort(
      (a, b) =>
        Number(stored.get(a)?.copyReplayedAt ?? 0) - Number(stored.get(b)?.copyReplayedAt ?? 0),
    );
  const toReplay = [...freshQueue, ...keepQueue].slice(0, opts.replayBudget);
  const replayed = new Set<string>();
  await mapPool(toReplay, 2, async (w) => {
    try {
      const replays = await buildCopyReplays(db, w, cfg, opts, now);
      inputs.set(w, { ...inputs.get(w)!, copyReplays: replays });
      replayed.add(w);
    } catch (err) {
      log(`copy replay failed for ${w}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  const pending: string[] = [];
  const qualified: string[] = [];
  for (const w of stage3) {
    measure(w, 3);
    if (!replayed.has(w)) {
      const m = withStoredReplay(metrics.get(w)!, stored.get(w), now);
      metrics.set(w, m);
      results.set(w, scoreTrader(m, cfg, 3));
    }
    if (keepSet.has(w)) continue;
    if (!replayed.has(w)) {
      pending.push(w);
      continue;
    }
    funnel.stage3.entered++;
    if (results.get(w)!.qualified) {
      funnel.stage3.passed++;
      qualified.push(w);
    } else stop(w, 3);
  }
  funnel.qualified = qualified.length;
  funnel.pending = pending.length;
  log(
    `stage 3: ${funnel.stage3.passed}/${funnel.stage3.entered} new wallets copyable; ${pending.length} left for tomorrow (replay budget)`,
  );

  // Kept traders measured as far as their data got (a failed fetch keeps the stored score).
  const scoredKeep = input.keep.filter((w) => results.has(w) && backfilled.includes(w));
  funnel.rechecked = scoredKeep.length;
  const rows = [...scoredKeep, ...qualified].map((w) => {
    const m = metrics.get(w)!;
    const r = results.get(w)!;
    return {
      wallet: w,
      computedAt: nowDate,
      qualified: r.qualified,
      score: r.score,
      lastTradeAt: toDate(m.lastTradeAt),
      primaryCategory: m.primaryCategory,
      checks: r.checks,
      metrics: {
        ...m,
        // The delay the copy check used, so pages label the copy return with it.
        copyDelaySeconds: cfg.copyDelaySeconds,
        softMisses: r.softMisses,
        hardFails: r.hardFails,
      } as unknown as Record<string, unknown>,
    };
  });
  for (const part of chunk(rows, 200)) {
    await db
      .insert(traderScores)
      .values(part)
      .onConflictDoUpdate({
        target: traderScores.wallet,
        set: {
          computedAt: sql`excluded.computed_at`,
          qualified: sql`excluded.qualified`,
          score: sql`excluded.score`,
          lastTradeAt: sql`excluded.last_trade_at`,
          primaryCategory: sql`excluded.primary_category`,
          checks: sql`excluded.checks`,
          metrics: sql`excluded.metrics`,
        },
      });
  }
  const checked = [...scoredKeep, ...qualified];
  for (const part of chunk(checked, 500)) {
    await db
      .update(traders)
      .set({ lastCheckedAt: nowDate, marketsAtCheck: sql`${traders.marketsTraded}` })
      .where(inArray(traders.wallet, part));
  }
  // Newly qualified wallets enter Discover; their 7-day clock starts now.
  for (const part of chunk(qualified, 500)) {
    await db
      .update(traders)
      .set({
        surfacedAt: sql`coalesce(${traders.surfacedAt}, ${nowDate.toISOString()}::timestamptz)`,
      })
      .where(inArray(traders.wallet, part));
  }
  // Failed: data deleted, cooldown stamped. Pending: data deleted, no stamp (tomorrow).
  await discardFailed(db, failed, nowDate);
  await discardFailed(db, pending, nowDate);
  if (pending.length) {
    for (const part of chunk(pending, 500)) {
      await db.update(traders).set({ lastCheckedAt: null }).where(inArray(traders.wallet, part));
    }
  }
  log(
    `stopped at stage 1/2/3: ${[1, 2, 3].map((s) => [...stoppedAt.values()].filter((v) => v === s).length).join("/")}`,
  );

  return { funnel, qualified, failed, errors, attempted: all.length };
}
