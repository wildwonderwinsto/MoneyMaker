/**
 * Scoring job.
 * Stage 1: metrics for every backfilled candidate, Benjamini–Hochberg threshold across all
 *          of them, preliminary tiers.
 * Stage 2: for the shortlist only (expensive), replay recent BUYs as if copied
 *          `copyDelaySeconds` late using minute price history → copy-adjusted ROI.
 */
import { and, gte, inArray, isNotNull, sql } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import {
  evidenceStates,
  markets,
  type ScoreTier,
  traderPnlDaily,
  traderPositions,
  traders,
  traderScores,
} from "@/lib/db/schema";
import { getMidpoints, getPriceHistory, type PricePoint } from "@/lib/polymarket/clob";
import { collect, getActivity, paginate, tradeIds, type Activity } from "@/lib/polymarket/data";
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
  emptyEvidence,
  evidenceTotals,
  updateEvidence,
  type CopyReplay,
  type EvidenceState,
  type MetricsInput,
  type PositionRecord,
  type TraderMetrics,
} from "@/lib/scoring/metrics";
import { scoreTrader, tierIfCopyable, type ScoreResult } from "@/lib/scoring/score";
import { eBenjaminiHochbergThreshold } from "@/lib/scoring/stats";
import { getRiskConfig } from "@/lib/settings";

import { recentProfile } from "./activityHistory";
import { inputsCache } from "./inputsCache";
import { chunk, mapPool, toDate, toEpoch } from "./util";

export interface ScoreOptions {
  shortlistSize: number;
  replaysPerTrader: number;
  /** Days of trade history fetched for copy replays. */
  replayLookbackDays: number;
  /**
   * Most trades fetched per trader for replays. The API returns newest first, so a low cap
   * silently shrinks the window: 2000 covered only the last 10–30 days for active traders.
   * 20k covers 90 days even at the bot limit (200 trades/day); a full 90 days for the most
   * active verified traders was ~6k trades, fetched in ~3 s (Nov 2026).
   */
  maxReplayTrades: number;
}

export const DEFAULT_SCORE: ScoreOptions = {
  shortlistSize: 60,
  // 40 was too few to tell a copyable edge from noise; 150 keeps the daily job well
  // within its time budget (minute price history, rate-limited).
  replaysPerTrader: 150,
  replayLookbackDays: 90,
  maxReplayTrades: 20_000,
};

/** The stored columns scoring reads (titles, slugs, ids and cost are never needed). */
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

/**
 * `k` items spread evenly over the whole list. Regression: a whole-number step (every
 * 1st/2nd/… item, then the first k) took only the newest k when there were fewer than 2k
 * items, e.g. 150 of 280 buys = just the last 10 days of a 90-day window. Pure (tested).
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

export async function loadInputs(db: Db, wallets: string[], now: number) {
  const inputs = new Map<string, MetricsInput>();
  const meta = new Map<string, { category: string | null; fullCheckDue: boolean }>();
  // Inside the daily job, history loaded by an earlier stage is reused (see inputsCache).
  const cache = inputsCache();
  for (const part of chunk(wallets, 50)) {
    const missing = cache ? part.filter((w) => !cache.has(w)) : part;
    const [positions, pnl, profiles] = await Promise.all([
      missing.length
        ? db
            .select(SCORING_COLUMNS)
            .from(traderPositions)
            // Unknown cost (shares from splits/conversions, see backfill): the API's realized
            // P&L on these doesn't reconcile with the wallet's own activity (live: $33.4k
            // claimed on an event that paid the wallet $17.6k in all), so they aren't scored.
            .where(
              and(
                inArray(traderPositions.wallet, missing),
                isNotNull(traderPositions.sharesBought),
              ),
            )
        : [],
      missing.length
        ? db
            .select({
              wallet: traderPnlDaily.wallet,
              day: traderPnlDaily.day,
              pnl: traderPnlDaily.pnl,
            })
            .from(traderPnlDaily)
            .where(inArray(traderPnlDaily.wallet, missing))
        : [],
      db.select().from(traders).where(inArray(traders.wallet, part)),
    ]);
    for (const p of profiles) {
      meta.set(p.wallet, { category: p.leaderboardCategory, fullCheckDue: p.fullCheckDue });
      inputs.set(p.wallet, {
        wallet: p.wallet,
        positions: [],
        pnlSeries: [],
        activity: {
          tradeCount: p.tradeCount,
          joinDate: toEpoch(p.joinedAt),
          lastTradeAt: toEpoch(p.lastTradeAt),
        },
        copyReplays: null,
        now,
        // Forward holdout: skill counts only bets opened since the first check, or since the
        // wallet was re-selected (today, for a first check, so it starts as a Candidate).
        holdoutFrom: toEpoch(p.holdoutFrom ?? p.firstCheckedAt) ?? now,
        // Proven tier: the since-Verified record (replayed in stage 2 for the shortlist).
        verifiedFrom: toEpoch(p.verifiedAt),
      });
    }
    // When each market actually settled (the backtest must not know outcomes early).
    const settled = new Map<string, number | null>();
    // Sports game starts: the backtest skips bets opened in play, like the engine.
    const gameStart = new Map<string, number | null>();
    for (const ids of chunk([...new Set(positions.map((r) => r.conditionId))], 1000)) {
      const rows = await db
        .select({ id: markets.conditionId, at: markets.resolvedAt, start: markets.gameStartTime })
        .from(markets)
        .where(inArray(markets.conditionId, ids));
      for (const m of rows) {
        settled.set(m.id, toEpoch(m.at));
        gameStart.set(m.id, toEpoch(m.start));
      }
    }
    for (const r of positions) {
      if (r.sharesBought === null) continue;
      inputs.get(r.wallet)?.positions.push({
        ...toPositionRecord(r),
        resolvedAt: settled.get(r.conditionId) ?? null,
        gameStartAt: gameStart.get(r.conditionId) ?? null,
      });
    }
    for (const r of pnl) {
      inputs
        .get(r.wallet)
        ?.pnlSeries.push({ ts: Date.parse(`${r.day}T00:00:00Z`) / 1000, pnl: r.pnl });
    }
    if (cache) {
      const loaded = new Set(missing);
      for (const [w, input] of inputs) {
        if (!part.includes(w)) continue;
        const hit = cache.get(w);
        if (hit) {
          // Fresh copies: a caller may sort or extend the lists it gets.
          input.positions = hit.positions.map((p) => ({ ...p }));
          input.pnlSeries = hit.pnlSeries.map((p) => ({ ...p }));
        } else if (loaded.has(w)) {
          cache.set(w, {
            positions: input.positions.map((p) => ({ ...p })),
            pnlSeries: input.pnlSeries.map((p) => ({ ...p })),
          });
        }
      }
    }
  }
  return { inputs, meta };
}

/** The copy check's replays (last `replayLookbackDays`). */
export async function buildCopyReplays(
  db: Db,
  wallet: string,
  cfg: ScoringConfig,
  opts: ScoreOptions,
  now: number,
): Promise<CopyReplay[]> {
  return (await buildReplays(db, wallet, cfg, opts, now, null)).replays;
}

export interface Replays {
  /** The copy check's sample: buys in the last `replayLookbackDays`. */
  replays: CopyReplay[];
  /** Proven tier: a sample of the buys since `verifiedFrom`; null = not Verified yet. */
  sinceVerified: CopyReplay[] | null;
  /**
   * Where the since-Verified record starts: `verifiedFrom`, or the oldest trade fetched when
   * the trade cap cut the fetch short (days are only counted where trades were seen).
   */
  verifiedFrom: number | null;
}

/**
 * Replay the leader's buys as if copied `copyDelaySeconds` late (slippage + taker fee,
 * mirrored sells). Two even samples share one fetch and one replay per trade: the copy
 * check's (last `replayLookbackDays`) and, once the trader is Verified, the Proven tier's
 * (every bet since `verifiedFrom`, which can reach past the lookback).
 */
export async function buildReplays(
  db: Db,
  wallet: string,
  cfg: ScoringConfig,
  opts: ScoreOptions,
  now: number,
  verifiedFrom: number | null,
): Promise<Replays> {
  // Same minimum as the copy engine's "Ignore trader trades under" (owner, 2026-11-10): it
  // used to be a separate scoring setting that could drift from what is actually copied.
  // The price band too (owner, 2026-11-26): it was 0.02–0.97, so wins on 0.93–0.97 favourites
  // counted toward a copy check for trades the engine (0.03–0.92 by default) never copies.
  const { minLeaderUsd, skipInPlay, minEntryPrice, maxEntryPrice } = await getRiskConfig(db);
  const lookbackStart = Math.floor(now - opts.replayLookbackDays * 86_400);
  const start =
    verifiedFrom === null ? lookbackStart : Math.min(lookbackStart, Math.floor(verifiedFrom));
  const trades: Activity[] = await collect(
    paginate((cursor) => getActivity({ user: wallet, type: "TRADE", start, cursor }), {
      maxItems: opts.maxReplayTrades,
    }),
  );
  // Newest first and capped: a full fetch reaches `start`, a capped one only its oldest row.
  const oldest = trades.reduce((a, t) => Math.min(a, t.timestamp), now);
  const recordFrom =
    verifiedFrom === null
      ? null
      : trades.length >= opts.maxReplayTrades
        ? Math.max(verifiedFrom, oldest)
        : verifiedFrom;

  // The raw trades are only used here, not stored: trader_trades was written but never read
  // (owner, 2026-11-09: 53% of live data in a local run).
  const valid = trades.filter(
    (t) => t.token_id && t.side && t.price !== null && t.price !== undefined,
  );
  const ids = tradeIds(valid);
  const rows = valid.map((t, i) => ({
    id: ids[i],
    wallet,
    ts: toDate(t.timestamp)!,
    conditionId: t.condition_id,
    tokenId: t.token_id!,
    side: t.side!,
    price: t.price!,
    size: t.size,
    usdcSize: t.usdc_size,
    outcome: t.outcome ?? null,
    outcomeIndex: t.outcome_index ?? null,
    title: t.title ?? null,
    slug: t.slug ?? null,
    transactionHash: t.transaction_hash ?? null,
  }));
  // Only trades the copy engine would actually copy: big enough, sensible price, old
  // enough that the delayed entry price exists.
  const buys = rows.filter(
    (t) =>
      t.side === "BUY" &&
      t.usdcSize >= minLeaderUsd &&
      // Same comparisons as the engine, which skips a price above the max or below the min.
      t.price >= minEntryPrice &&
      t.price <= maxEntryPrice &&
      toEpoch(t.ts)! < now - cfg.copyDelaySeconds - 900 &&
      // Combo bets can't be copied (no order book), so they don't take sample slots.
      !isComboCondition(t.conditionId),
  );
  const recent = buys.filter((t) => toEpoch(t.ts)! >= lookbackStart);
  const since = recordFrom === null ? [] : buys.filter((t) => toEpoch(t.ts)! >= recordFrom);
  if (recent.length === 0 && since.length === 0) {
    return {
      replays: [],
      sinceVerified: recordFrom === null ? null : [],
      verifiedFrom: recordFrom,
    };
  }
  // Same rule as the engine: no buys after a game started. That needs each market's game
  // start, so twice the sample is looked up and in-play buys dropped before the final pick.
  const recentCandidates = evenSample(recent, opts.replaysPerTrader * 2);
  const sinceCandidates = evenSample(since, opts.replaysPerTrader * 2);
  const marketsById = new Map(
    (
      await getMarketsByConditionIds([
        ...new Set([...recentCandidates, ...sinceCandidates].map((s) => s.conditionId)),
      ])
    ).map((m) => [m.conditionId, m]),
  );
  const inPlay = (t: (typeof buys)[number]) => {
    const start = gammaTime(marketsById.get(t.conditionId)?.gameStartTime);
    return skipInPlay && start !== null && toEpoch(t.ts)! >= start.getTime() / 1000;
  };
  const recentSample = evenSample(
    recentCandidates.filter((t) => !inPlay(t)),
    opts.replaysPerTrader,
  );
  const sinceSample = evenSample(
    sinceCandidates.filter((t) => !inPlay(t)),
    opts.replaysPerTrader,
  );
  // A trade in both samples is replayed once.
  const sample = [...new Map([...recentSample, ...sinceSample].map((t) => [t.id, t])).values()];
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
    // Copies take liquidity, so they pay the market's taker fee on entry and on any
    // mirrored sell. Redeeming a resolved market is free.
    const rate = market ? takerFeeRate(market) : DEFAULT_TAKER_FEE_RATE;
    const afterFee = (p: number, sign: 1 | -1) => p + sign * rate * p * (1 - p);
    // The engine mirrors sells: the part the leader sold exits near their sell price
    // (minus the same slippage); only the rest rides to resolution.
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
      // Neither settled nor sold by the leader: valued at today's price, not a final result.
      open: !payouts && (exit?.soldFraction ?? 0) < 0.98,
    };
  });
  const byId = new Map(sample.map((t, i) => [t.id, replayed[i]]));
  const pick = (list: typeof sample) =>
    list.map((t) => byId.get(t.id)).filter((r): r is CopyReplay => !!r);
  return {
    replays: pick(recentSample),
    sinceVerified: recordFrom === null ? null : pick(sinceSample),
    verifiedFrom: recordFrom,
  };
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

function scoreRow(
  wallet: string,
  m: TraderMetrics,
  r: ScoreResult,
  category: string | null,
  copyDelaySeconds: number,
) {
  return {
    wallet,
    computedAt: new Date(),
    tier: r.tier,
    score: r.score,
    passed: r.passed,
    nResolved: m.nResolved,
    nEvents: m.nEvents,
    winRate: m.winRate,
    expectedWinRate: m.expectedWinRate,
    zSkill: m.zSkill,
    roi: m.roi,
    roiShrunk: m.roiShrunk,
    totalPnl: m.totalPnl,
    topMarketShare: m.topMarketShare,
    top3Share: m.top3Share,
    profitableMonthsPct: m.profitableMonthsPct,
    maxDrawdown: m.maxDrawdown,
    sharpe: m.sharpe,
    copyAdjRoi: m.copyAdjRoi,
    oosRoi: m.oosRoi,
    lastTradeAt: toDate(m.lastTradeAt),
    primaryCategory: m.primaryCategory ?? category,
    checks: r.checks,
    // The delay the copy check used, so pages label the copy return with it (not "2 min").
    metrics: { ...m, copyDelaySeconds } as unknown as Record<string, unknown>,
  };
}

type EvidenceRows = Map<string, { holdoutFrom: number; state: EvidenceState }>;

/** Stored running evidence for these wallets. */
export async function loadEvidence(db: Db, wallets: string[]): Promise<EvidenceRows> {
  const out: EvidenceRows = new Map();
  for (const part of chunk(wallets, 500)) {
    const rows = await db.select().from(evidenceStates).where(inArray(evidenceStates.wallet, part));
    for (const r of rows)
      out.set(r.wallet, { holdoutFrom: toEpoch(r.holdoutFrom)!, state: r.state });
  }
  return out;
}

export async function saveEvidence(db: Db, states: EvidenceRows) {
  for (const part of chunk([...states], 200)) {
    await db
      .insert(evidenceStates)
      .values(
        part.map(([wallet, s]) => ({
          wallet,
          holdoutFrom: new Date(s.holdoutFrom * 1000),
          state: s.state,
          updatedAt: new Date(),
        })),
      )
      .onConflictDoUpdate({
        target: evidenceStates.wallet,
        set: {
          holdoutFrom: sql`excluded.holdout_from`,
          state: sql`excluded.state`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }
}

/**
 * Replace the from-scratch skill evidence with the running total: fold this check's newly
 * final events (post-pick bets only) into the wallet's state — a new state if the holdout
 * restarted — and report its totals. Idempotent for the same data.
 */
export function withRunningEvidence(
  m: TraderMetrics,
  input: MetricsInput,
  states: EvidenceRows,
  cfg: ScoringConfig,
): TraderMetrics {
  const from = input.holdoutFrom;
  if (from === null || from === undefined) return m;
  const prev = states.get(input.wallet);
  const base = prev && prev.holdoutFrom === from ? prev.state : emptyEvidence();
  const tested = input.positions.filter((p) => p.firstEntryAt !== null && p.firstEntryAt >= from);
  const state = updateEvidence(base, tested, cfg, input.now);
  states.set(input.wallet, { holdoutFrom: from, state });
  const t = evidenceTotals(state);
  return { ...m, eSkill: t.eSkill, eNoEdge: t.eNoEdge };
}

const VERIFIED_TIERS: ReadonlySet<ScoreTier> = new Set(["proven", "elite", "verified"]);

/**
 * Start the Proven tier's record the first time a full check finds the trader Verified,
 * Elite or Proven. An existing start is kept (a dip to the Watchlist doesn't reset it, so
 * the record keeps the bad stretch); the rotation clears it when a re-pick restarts the
 * holdout.
 */
export async function stampVerified(
  db: Db,
  rows: Array<{ wallet: string; tier: ScoreTier }>,
  at: Date,
) {
  const wallets = rows.filter((r) => VERIFIED_TIERS.has(r.tier)).map((r) => r.wallet);
  for (const part of chunk(wallets, 500)) {
    await db
      .update(traders)
      .set({ verifiedAt: sql`coalesce(${traders.verifiedAt}, ${at.toISOString()}::timestamptz)` })
      .where(inArray(traders.wallet, part));
  }
}

/** Days of earlier checks the luck test is pooled over (owner decision 2026-11-08). */
const POOLED_BH_DAYS = 30;

/**
 * Sequential skill evidence of wallets tested in the window (enough post-pick bets), except
 * those re-checked now. Testing more wallets means more lucky passes, so e-BH is applied
 * over everyone tested recently, not just today's batch. Rows scored before the sequential
 * test have no evidence stored; they count as 1 (no evidence), so they still count as tests.
 */
export interface ReplayCandidate {
  wallet: string;
  score: number;
  /** A full check is due (cheap re-check found skill) or skill passed today. */
  urgent: boolean;
  /** When last replayed (epoch seconds), null = never. */
  replayedAt: number | null;
  /** Verified/Elite/Candidate once the copy check passes (not Watchlist). */
  wouldPass: boolean;
}

/**
 * Stage 2's replay order (owner, 2026-11-26), so the daily slots rotate through every
 * eligible trader instead of replaying the same top scores each day:
 * (a) urgent: full check due or skill passed today; (b) never replayed; (c) the rest,
 * oldest replay first. Within a group, would-be Verified/Elite/Candidates go before the
 * Watchlist (so followed Watchlist traders don't crowd Candidates out), then the oldest
 * replay, then score. Pure (tested).
 */
export function replayOrder(list: ReplayCandidate[]): string[] {
  const group = (c: ReplayCandidate) => (c.urgent ? 0 : c.replayedAt === null ? 1 : 2);
  const age = (c: ReplayCandidate) => c.replayedAt ?? -Infinity;
  return [...list]
    .sort(
      (a, b) =>
        group(a) - group(b) ||
        Number(b.wouldPass) - Number(a.wouldPass) ||
        age(a) - age(b) ||
        b.score - a.score,
    )
    .map((c) => c.wallet);
}

/** How long a trader's last copy replay stands in for one when not replayed today. */
export const REPLAY_REUSE_DAYS = 14;

/** The copy-check fields a replay measures, reused as a set. */
const COPY_FIELDS = [
  "copyAdjRoi",
  "copyAdjRoiMean",
  "copyRoiUpper",
  "copyEffectiveN",
  "copyReplayDays",
  "copyOpenReplays",
  "nCopyReplays",
  "copyReplayedAt",
] as const satisfies readonly (keyof TraderMetrics)[];
/** The Proven tier's since-Verified record, reused with them while a Verified start exists. */
const SINCE_VERIFIED_FIELDS = [
  "sinceVerifiedFrom",
  "sinceVerifiedDays",
  "sinceVerifiedCopies",
  "sinceVerifiedCopyRoi",
  "sinceVerifiedCopyRoiMean",
  "sinceVerifiedOpenCopies",
] as const satisfies readonly (keyof TraderMetrics)[];

/**
 * When a stored score's copy fields were measured (epoch seconds), or null. Rows written
 * before `copyReplayedAt` existed (2026-11-26) count as replayed when they hold replays:
 * a run without a replay wrote 0 replays, so their computed time is the replay's.
 */
export function storedReplayedAt(row: {
  metrics: Record<string, unknown>;
  computedAt: Date;
}): number | null {
  const m = row.metrics;
  if ("copyReplayedAt" in m) return typeof m.copyReplayedAt === "number" ? m.copyReplayedAt : null;
  return typeof m.nCopyReplays === "number" && m.nCopyReplays > 0
    ? Math.floor(row.computedAt.getTime() / 1000)
    : null;
}

/**
 * Owner, 2026-11-26: a trader not replayed today keeps their last replay's copy check for
 * up to REPLAY_REUSE_DAYS, instead of failing it as "not measured". The since-Verified
 * record comes along only while the trader still has a Verified start (a re-pick clears
 * it). Pure (tested).
 */
export function withStoredReplay(
  m: TraderMetrics,
  stored: { metrics: Record<string, unknown>; computedAt: Date } | undefined,
  hasVerifiedStart: boolean,
  now: number,
): TraderMetrics {
  if (!stored || m.copyReplayedAt !== null) return m;
  const at = storedReplayedAt(stored);
  if (at === null || now - at > REPLAY_REUSE_DAYS * 86_400) return m;
  const out: Record<string, unknown> = { ...m, copyReplayedAt: at };
  for (const k of COPY_FIELDS) if (k !== "copyReplayedAt") out[k] = stored.metrics[k] ?? m[k];
  if (hasVerifiedStart && typeof stored.metrics.sinceVerifiedFrom === "number")
    for (const k of SINCE_VERIFIED_FIELDS) out[k] = stored.metrics[k] ?? m[k];
  return out as unknown as TraderMetrics;
}

export async function recentTestedEValues(
  db: Db,
  since: Date,
  exclude: ReadonlySet<string>,
  minResolved: number,
): Promise<number[]> {
  const rows = await db
    .select({ wallet: traderScores.wallet, metrics: traderScores.metrics })
    .from(traderScores)
    .where(gte(traderScores.computedAt, since));
  return rows
    .filter((r) => !exclude.has(r.wallet))
    .map((r) => r.metrics as { eSkill?: number | null; nHoldout?: number | null })
    .filter((m) => (m.nHoldout ?? 0) >= minResolved)
    .map((m) => (typeof m.eSkill === "number" ? m.eSkill : 1));
}

export async function scoreAll(
  db: Db,
  baseCfg: ScoringConfig,
  opts: ScoreOptions,
  log: (m: string) => void,
  /** Wallets checked this run (the daily rotation). Omitted: every backfilled wallet. */
  only?: string[],
): Promise<{
  scored: number;
  shortlisted: number;
  verified: number;
  rejected: string[];
  candidates: string[];
}> {
  const now = Math.floor(Date.now() / 1000);
  const walletRows = await db
    .select({ wallet: traders.wallet })
    .from(traders)
    .where(
      only
        ? and(isNotNull(traders.lastBackfillAt), inArray(traders.wallet, only.length ? only : [""]))
        : isNotNull(traders.lastBackfillAt),
    );
  const wallets = walletRows.map((r) => r.wallet);
  const { inputs, meta } = await loadInputs(db, wallets, now);
  const earlier = await recentTestedEValues(
    db,
    new Date((now - POOLED_BH_DAYS * 86_400) * 1000),
    new Set(wallets),
    baseCfg.minResolved,
  );
  // The Monte Carlo luck p-value is kept for display only; it no longer decides a tier.
  const cfg = baseCfg;

  // Stage 1
  // Running skill evidence (owner, 2026-11-09): the full check folds new final events into
  // the same total the cheap re-checks use, so the two never disagree.
  const states = await loadEvidence(db, [...inputs.keys()]);
  // Last stored scores: a recent copy replay stands in for one when not replayed today.
  const stored = new Map<string, { metrics: Record<string, unknown>; computedAt: Date }>();
  for (const part of chunk([...inputs.keys()], 500)) {
    const prev = await db
      .select({
        wallet: traderScores.wallet,
        metrics: traderScores.metrics,
        computedAt: traderScores.computedAt,
      })
      .from(traderScores)
      .where(inArray(traderScores.wallet, part));
    for (const r of prev) stored.set(r.wallet, r);
  }
  const measure = (input: MetricsInput) =>
    withStoredReplay(
      withRunningEvidence(computeMetrics(input, cfg), input, states, cfg),
      stored.get(input.wallet),
      (input.verifiedFrom ?? null) !== null,
      now,
    );
  const metrics = new Map<string, TraderMetrics>();
  for (const [wallet, input] of inputs) metrics.set(wallet, measure(input));
  // Only wallets with enough post-pick bets are tested; the rest are Candidates.
  const eValues = [
    ...[...metrics.values()]
      .filter((m) => (m.nHoldout ?? Infinity) >= cfg.minResolved)
      .map((m) => m.eSkill),
    ...earlier,
  ];
  const ctx = {
    eThreshold: eBenjaminiHochbergThreshold(eValues, cfg.fdrQ),
    candidates: eValues.length,
  };
  log(
    `stage 1: ${metrics.size} traders, ${eValues.length} tested, e-BH bar ${ctx.eThreshold.toExponential(2)}`,
  );

  const prelim = new Map<string, ScoreResult>();
  for (const [wallet, m] of metrics) prelim.set(wallet, scoreTrader(m, cfg, ctx));

  // Recent bot check (owner, 2026-11-09): last 30 days of activity for wallets still in the
  // running. A failed lookup falls back to the lifetime check (logged).
  const live = [...prelim].filter(([, r]) => r.tier !== "rejected").map(([w]) => w);
  let profileFailures = 0;
  await mapPool(live, 2, async (wallet) => {
    try {
      const input = { ...inputs.get(wallet)!, recentActivity: await recentProfile(wallet, now) };
      inputs.set(wallet, input);
      const m = measure(input);
      metrics.set(wallet, m);
      prelim.set(wallet, scoreTrader(m, cfg, ctx));
    } catch {
      profileFailures++;
    }
  });
  log(`recent activity checked for ${live.length} traders (${profileFailures} lookups failed)`);

  // Stage 2: shortlist = everyone who would pass, be a Candidate or be watchlisted apart
  // from copy ROI. Those who'd be Verified/Elite/Candidate once copy ROI passes go first
  // (owner, 2026-11-26): before replay, copy ROI fails for everyone, so a Candidate looked
  // like a Watchlist trader, and one ranked past the cut went unreplayed and was demoted.
  // Order (owner, 2026-11-26): see replayOrder; the 60 slots rotate through everyone.
  const shortlist = replayOrder(
    [...prelim.entries()]
      .filter(([, r]) => {
        const failed = r.checks.filter((c) => !c.ok && c.code !== "copy_roi");
        return failed.length === 0 || r.tier === "watchlist" || r.tier === "candidate";
      })
      .map(([w, r]) => {
        const ifCopyable = tierIfCopyable(metrics.get(w)!, r, cfg);
        return {
          wallet: w,
          score: r.score,
          urgent:
            (meta.get(w)?.fullCheckDue ?? false) ||
            r.checks.some((c) => c.code === "skill" && c.ok),
          replayedAt: metrics.get(w)!.copyReplayedAt,
          wouldPass: ifCopyable !== "watchlist" && ifCopyable !== "rejected",
        };
      }),
  ).slice(0, opts.shortlistSize);
  log(`stage 2: replaying copies for ${shortlist.length} shortlisted traders`);

  const replayed = new Set<string>();
  await mapPool(shortlist, 2, async (wallet) => {
    try {
      const prev = inputs.get(wallet)!;
      const r = await buildReplays(db, wallet, cfg, opts, now, prev.verifiedFrom ?? null);
      const input = {
        ...prev,
        copyReplays: r.replays,
        sinceVerifiedReplays: r.sinceVerified,
        verifiedFrom: r.verifiedFrom,
      };
      const m = measure(input);
      metrics.set(wallet, m);
      prelim.set(wallet, scoreTrader(m, cfg, ctx));
      replayed.add(wallet);
    } catch (err) {
      log(`copy replay failed for ${wallet}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const rows = [...metrics.entries()].map(([wallet, m]) =>
    scoreRow(
      wallet,
      m,
      prelim.get(wallet)!,
      meta.get(wallet)?.category ?? null,
      cfg.copyDelaySeconds,
    ),
  );
  for (const part of chunk(rows, 200)) {
    await db
      .insert(traderScores)
      .values(part)
      .onConflictDoUpdate({
        target: traderScores.wallet,
        set: Object.fromEntries(
          Object.keys(part[0])
            .filter((k) => k !== "wallet")
            .map((k) => [
              k,
              sql.raw(`excluded.${k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`),
            ]),
        ),
      });
  }

  // When each wallet was checked: the first check starts its holdout (kept once set), the
  // last one drives the rotation's re-check cadence and cool-down.
  const checked = new Date(now * 1000);
  for (const part of chunk(wallets, 500)) {
    await db
      .update(traders)
      .set({
        firstCheckedAt: sql`coalesce(${traders.firstCheckedAt}, ${checked.toISOString()}::timestamptz)`,
        lastCheckedAt: checked,
        lastFullCheckAt: checked,
        marketsAtCheck: sql`${traders.marketsTraded}`,
      })
      .where(inArray(traders.wallet, part));
  }
  // A due full check is done only once its copies were replayed (owner, 2026-11-26): it used
  // to be cleared either way, so a Candidate proven by a cheap re-check but left out of the
  // replays lost its place at the front of the line. Due ones replay first, so rarely so.
  for (const part of chunk([...replayed], 500)) {
    await db.update(traders).set({ fullCheckDue: false }).where(inArray(traders.wallet, part));
  }

  await saveEvidence(db, states);
  await stampVerified(db, rows, checked);

  const tiers = rows.reduce<Record<string, number>>((acc, r) => {
    acc[r.tier] = (acc[r.tier] ?? 0) + 1;
    return acc;
  }, {});
  log(`tiers: ${JSON.stringify(tiers)}`);
  return {
    scored: rows.length,
    shortlisted: shortlist.length,
    verified: (tiers.verified ?? 0) + (tiers.elite ?? 0) + (tiers.proven ?? 0),
    rejected: rows.filter((r) => r.tier === "rejected").map((r) => r.wallet),
    candidates: rows.filter((r) => r.tier === "candidate").map((r) => r.wallet),
  };
}
