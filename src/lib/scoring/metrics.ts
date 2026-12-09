/**
 * Pure trader metrics. No I/O: inputs are plain records built from the API and database,
 * so every number here is unit-testable and reproducible.
 *
 * Stage 1 (paceMetrics) reads the daily P&L series with its cumulative trade count.
 * Stage 2 (computeMetrics) reads positions over the last `windowDays`.
 * Stage 3 (copyRoiStats) reads replayed copies.
 */
import type { ScoringConfig } from "./config";
import { mean, median, wilsonLowerBound } from "./stats";

const DAY = 86_400;
const WEEK = 7 * DAY;

export interface PositionRecord {
  conditionId: string;
  tokenId: string;
  eventId: string | null;
  category: string | null;
  /** Volume-weighted average entry price (0–1). */
  avgPrice: number;
  /** Total shares ever bought. */
  sharesBought: number;
  realizedPnl: number;
  unrealizedPnl: number;
  /** True once resolved or fully exited. */
  closed: boolean;
  /** Whether this outcome won; null while unresolved/unknown. */
  won: boolean | null;
  /** Epoch seconds. */
  firstEntryAt: number | null;
  lastActivityAt: number | null;
  /** Market end date (epoch seconds). Unreliable: often a placeholder or before entry. */
  endAt?: number | null;
  /** When the market actually settled (epoch seconds), if known. */
  resolvedAt?: number | null;
  /** Sports: when the game started (epoch seconds); bets opened after it can't be copied. */
  gameStartAt?: number | null;
}

/** One day of the user-pnl series. */
export interface PnlPointRecord {
  /** Epoch seconds. */
  ts: number;
  /** Cumulative P&L in USDC. */
  pnl: number;
  /** Cumulative number of fills; null when the API didn't say. */
  tradeCount: number | null;
}

export interface PnlSeriesPoint {
  ts: number;
  pnl: number;
}

/** A leader BUY replayed as if we entered `copyDelaySeconds` later. */
export interface CopyReplay {
  /** Our cost per share after the delay: price + slippage + taker fee. */
  delayedPrice: number;
  /** 1/0 if resolved, otherwise the latest price (mark-to-market). */
  exitValue: number;
  /** Leader's stake in USDC; copies are sized proportionally (defaults to 1). */
  weight?: number;
  /** When the leader bought (epoch seconds). */
  ts?: number;
  /** Still running: `exitValue` is today's price, not a final result. */
  open?: boolean;
}

/** What the copy engine would copy (its saved filters), for the copyable-trades count. */
export interface CopyFilter {
  minUsd: number;
  minPrice: number;
  maxPrice: number;
  skipInPlay: boolean;
}

// ---------------------------------------------------------------------------
// Stage 1: pace and weekly consistency (daily P&L series)
// ---------------------------------------------------------------------------

export interface WeekResult {
  /** Epoch seconds the week starts (weeks end at `now`, newest last). */
  start: number;
  pnl: number;
  trades: number;
}

export interface PaceMetrics {
  /** Day of the last real trade (the cumulative trade count went up). */
  lastTradeAt: number | null;
  daysSinceTrade: number | null;
  activeDays30: number;
  activeWeeks4: number;
  trades30d: number;
  tradesPerWeek: number;
  /** Last 12 weeks, oldest first. */
  weeks: WeekResult[];
  activeWeeks12: number;
  profitableWeeks12: number;
  /** Profitable share of the active weeks; null with no active week. */
  profitableWeeksPct: number | null;
  pnl30d: number | null;
  /** P&L change over `windowDays`. */
  pnlWindow: number | null;
  maxDrawdownWindow: number;
  /** pnlWindow ÷ worst drawdown inside the window (99 = no drawdown and a profit). */
  recoveryWindow: number | null;
}

/** Cumulative P&L at time t: the last point at or before it, 0 before the first one. */
function pnlAt(sorted: PnlPointRecord[], t: number): number {
  let value = 0;
  for (const p of sorted) {
    if (p.ts > t) break;
    value = p.pnl;
  }
  return value;
}

/**
 * Pace and consistency from the daily series. Each day's new fills (the rise in the
 * cumulative trade count) are counted at that day's point. Weeks run back from `now`.
 */
export function paceMetrics(
  points: PnlPointRecord[],
  now: number,
  windowDays: number,
): PaceMetrics {
  const sorted = [...points].sort((a, b) => a.ts - b.ts);
  const fills: Array<{ ts: number; n: number }> = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1].tradeCount;
    const b = sorted[i].tradeCount;
    if (a === null || b === null) continue;
    if (b > a) fills.push({ ts: sorted[i].ts, n: b - a });
  }
  const lastTradeAt = fills.at(-1)?.ts ?? null;
  const tradesIn = (from: number, to: number) =>
    fills.filter((f) => f.ts > from && f.ts <= to).reduce((a, f) => a + f.n, 0);
  const daysWithTrades = (from: number) =>
    new Set(fills.filter((f) => f.ts > from).map((f) => Math.floor(f.ts / DAY))).size;

  const weeks: WeekResult[] = [];
  for (let k = 11; k >= 0; k--) {
    const end = now - k * WEEK;
    const start = end - WEEK;
    weeks.push({
      start,
      pnl: sorted.length ? pnlAt(sorted, end) - pnlAt(sorted, start) : 0,
      trades: tradesIn(start, end),
    });
  }
  const active = weeks.filter((w) => w.trades > 0);
  const profitable = active.filter((w) => w.pnl > 0).length;
  const trades30d = tradesIn(now - 30 * DAY, now);

  // The window's equity curve, rebased to 0 at its start.
  const windowStart = now - windowDays * DAY;
  const base = pnlAt(sorted, windowStart);
  const curve: PnlSeriesPoint[] = [
    { ts: windowStart, pnl: 0 },
    ...sorted.filter((p) => p.ts > windowStart).map((p) => ({ ts: p.ts, pnl: p.pnl - base })),
  ];
  const dd = drawdownStats(curve);
  const latest = sorted.at(-1);

  return {
    lastTradeAt,
    daysSinceTrade: lastTradeAt === null ? null : Math.max(0, (now - lastTradeAt) / DAY),
    activeDays30: daysWithTrades(now - 30 * DAY),
    activeWeeks4: weeks.slice(-4).filter((w) => w.trades > 0).length,
    trades30d,
    tradesPerWeek: (trades30d / 30) * 7,
    weeks,
    activeWeeks12: active.length,
    profitableWeeks12: profitable,
    profitableWeeksPct: active.length ? profitable / active.length : null,
    pnl30d: latest ? latest.pnl - pnlAt(sorted, now - 30 * DAY) : null,
    pnlWindow: latest ? latest.pnl - base : null,
    maxDrawdownWindow: dd.maxDrawdown,
    recoveryWindow: latest ? dd.recoveryFactor : null,
  };
}

// ---------------------------------------------------------------------------
// Skill (calibration): wins beyond what entry prices predicted
// ---------------------------------------------------------------------------

export interface SkillResult {
  n: number;
  wins: number;
  expectedWins: number;
  z: number | null;
  edgePerBet: number | null;
}

/**
 * Compare actual wins with the wins implied by entry prices. Under "no skill" each bet wins
 * with probability p (its price), so wins ~ Poisson-binomial, mean Σp, variance Σp(1−p).
 * In-sample (the same bets that got the trader noticed), so it is one signal among several.
 */
export function skillZ(
  positions: PositionRecord[],
  cfg: Pick<ScoringConfig, "minEntryPrice" | "maxEntryPrice">,
): SkillResult {
  const bets = positions.filter(
    (p) => p.won !== null && p.avgPrice >= cfg.minEntryPrice && p.avgPrice <= cfg.maxEntryPrice,
  );
  const wins = bets.filter((p) => p.won).length;
  const expectedWins = bets.reduce((a, p) => a + p.avgPrice, 0);
  const variance = bets.reduce((a, p) => a + p.avgPrice * (1 - p.avgPrice), 0);
  return {
    n: bets.length,
    wins,
    expectedWins,
    z: variance > 0 ? (wins - expectedWins) / Math.sqrt(variance) : null,
    edgePerBet: bets.length ? mean(bets.map((p) => (p.won ? 1 : 0) - p.avgPrice)) : null,
  };
}

// ---------------------------------------------------------------------------
// Concentration (one-hit-wonder test)
// ---------------------------------------------------------------------------

export function concentration(positions: PositionRecord[]) {
  // Aggregate per market (condition) so both legs of one market count once.
  const byMarket = new Map<string, number>();
  for (const p of positions) {
    byMarket.set(p.conditionId, (byMarket.get(p.conditionId) ?? 0) + p.realizedPnl);
  }
  const pnls = [...byMarket.values()].sort((a, b) => b - a);
  const gross = pnls.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const top = (k: number) =>
    pnls
      .slice(0, k)
      .filter((x) => x > 0)
      .reduce((a, b) => a + b, 0);
  const worst = pnls.at(-1);
  return {
    topMarketShare: gross > 0 ? top(1) / gross : null,
    top3Share: gross > 0 ? top(3) / gross : null,
    worstMarketLoss: worst === undefined ? null : Math.min(0, worst),
  };
}

const cost = (p: PositionRecord) => p.sharesBought * p.avgPrice;

// ---------------------------------------------------------------------------
// Drawdown
// ---------------------------------------------------------------------------

export function drawdownStats(series: PnlSeriesPoint[]) {
  const sorted = [...series].sort((a, b) => a.ts - b.ts);
  let peak = sorted[0]?.pnl ?? 0;
  let maxDrawdown = 0;
  for (const pt of sorted) {
    peak = Math.max(peak, pt.pnl);
    maxDrawdown = Math.max(maxDrawdown, peak - pt.pnl);
  }
  const final = (sorted.at(-1)?.pnl ?? 0) - (sorted[0]?.pnl ?? 0);
  const recoveryFactor =
    sorted.length === 0 ? null : maxDrawdown > 0 ? final / maxDrawdown : final > 0 ? 99 : 0;
  return {
    maxDrawdown,
    recoveryFactor: recoveryFactor === null ? null : Math.min(99, recoveryFactor),
  };
}

// ---------------------------------------------------------------------------
// Copyability
// ---------------------------------------------------------------------------

export interface CopyRoiStats {
  /** Stake-weighted average return (= total copy profit ÷ total copied). */
  mean: number;
  /** Standard error of `mean`; null with a single replay. */
  se: number | null;
  /** Kish effective sample size, (Σw)² ÷ Σw²: few big bets → small. */
  nEff: number;
}

/**
 * Stake-weighted ROI of replayed copies (sized proportionally to the leader's stake), with
 * its standard error from the ratio-estimator (linearization) variance:
 * SE² = n/(n−1) · Σ w²(r − mean)² ÷ (Σw)².
 */
export function copyRoiStats(replays: CopyReplay[]): CopyRoiStats | null {
  const valid = replays.filter(
    (r) => r.delayedPrice > 0 && r.delayedPrice < 0.99 && (r.weight ?? 1) > 0,
  );
  return weightedReturnStats(
    valid.map((r) => (r.exitValue - r.delayedPrice) / r.delayedPrice),
    valid.map((r) => r.weight ?? 1),
  );
}

/** copyRoiStats over plain returns and weights (the backtest uses it on leaders' own bets). */
export function weightedReturnStats(ret: number[], w: number[]): CopyRoiStats | null {
  if (ret.length === 0) return null;
  const total = w.reduce((a, b) => a + b, 0);
  const m = w.reduce((a, wi, i) => a + wi * ret[i], 0) / total;
  const n = ret.length;
  const sq = w.reduce((a, wi, i) => a + wi * wi * (ret[i] - m) ** 2, 0);
  return {
    mean: m,
    se: n > 1 ? Math.sqrt((n / (n - 1)) * sq) / total : null,
    nEff: total ** 2 / w.reduce((a, wi) => a + wi * wi, 0),
  };
}

/** Copy return shrunk toward 0 for few effective bets: mean · nEff / (nEff + 10). */
export function shrunkCopyRoi(mean: number | null, nEff: number | null): number | null {
  if (mean === null || nEff === null) return null;
  return (mean * nEff) / (nEff + 10);
}

export function bothSidesRatio(positions: PositionRecord[]): number {
  const tokensByCondition = new Map<string, Set<string>>();
  for (const p of positions) {
    const set = tokensByCondition.get(p.conditionId) ?? new Set<string>();
    set.add(p.tokenId);
    tokensByCondition.set(p.conditionId, set);
  }
  if (tokensByCondition.size === 0) return 0;
  const both = [...tokensByCondition.values()].filter((s) => s.size > 1).length;
  return both / tokensByCondition.size;
}

/** Combo bets carry a synthetic condition id padded with zeros (see gamma.isComboCondition). */
const isCombo = (conditionId: string) => /0{20,}$/.test(conditionId);

/** Would the copy engine copy this position's entry? (size, price band, combo, in play) */
export function isCopyablePosition(p: PositionRecord, f: CopyFilter): boolean {
  if (cost(p) < f.minUsd) return false;
  if (p.avgPrice < f.minPrice || p.avgPrice > f.maxPrice) return false;
  if (isCombo(p.conditionId)) return false;
  if (
    f.skipInPlay &&
    p.gameStartAt != null &&
    p.firstEntryAt != null &&
    p.firstEntryAt >= p.gameStartAt
  )
    return false;
  return true;
}

// ---------------------------------------------------------------------------
// All metrics
// ---------------------------------------------------------------------------

export interface TraderMetrics extends PaceMetrics {
  // Stage 2 (positions over the window)
  nResolved: number;
  nEvents: number;
  nClosed: number;
  /** Finished bets with money in (cost > 0) over the window, and how many made money. */
  finishedBets: number;
  profitableBets: number;
  /** profitableBets ÷ finishedBets; null with none. */
  profitableBetsPct: number | null;
  totalCost: number;
  totalPnl: number;
  roi: number | null;
  roiShrunk: number | null;
  winRate: number | null;
  /** Settled bets behind winRate (entry price inside the edge-test band). */
  winBets: number;
  /**
   * Win rate adjusted for sample size (95% Wilson lower bound): 9 of 10 → 60%, 180 of 300
   * → 54%, 240 of 300 → 75%. The ranking score uses this so a few lucky bets don't win.
   */
  winRateLow: number | null;
  expectedWinRate: number | null;
  zSkill: number | null;
  edgePerBet: number | null;
  topMarketShare: number | null;
  top3Share: number | null;
  worstMarketLoss: number | null;
  bothSidesRatio: number;
  medianHoldHours: number | null;
  /** Median days from entry to settlement of the window's resolved bets. */
  medianDaysToResolve: number | null;
  newPositions30d: number;
  copyableBuys30d: number;
  copyableShare30d: number | null;
  tradesPerDay: number | null;
  recentTradesPerDay: number | null;
  recentRedeemMergeShare: number | null;
  primaryCategory: string | null;
  // Stage 3 (copy replay)
  /** Plain stake-weighted average return of the replayed copies. */
  copyRoi: number | null;
  /** Shrunk toward 0 for few effective bets (the score uses this). */
  copyRoiShrunk: number | null;
  /** Optimistic copy return (mean + copyLossZ standard errors); below 0 = clearly loses. */
  copyRoiUpper: number | null;
  copyEffectiveN: number | null;
  copyOpenReplays: number;
  nCopyReplays: number;
  /** When the copy fields were measured (epoch seconds); null = never replayed. */
  copyReplayedAt: number | null;
  // Long record (the Recommended tab's edge estimate)
  /**
   * Stake-weighted return per dollar of their own finished, copyable bets over the last
   * LONG_RECORD_DAYS (no copy delay or fees taken off), with its standard error and Kish
   * effective sample size. Null under LONG_RECORD_MIN_BETS bets.
   */
  longEdge?: number | null;
  longEdgeSe?: number | null;
  longEdgeNEff?: number | null;
  longBets?: number;
}

/**
 * The record the Recommended tab weighs. Backtested (2026-12-09): a year of a trader's own
 * bets predicted the next month better than the last 60 days did.
 */
export const LONG_RECORD_DAYS = 365;
export const LONG_RECORD_MIN_BETS = 20;

/** Long-record edge from their own finished, copyable bets opened since `since`. */
export function longRecord(
  positions: PositionRecord[],
  since: number,
  filter: CopyFilter,
  known: (p: PositionRecord) => boolean = () => true,
): Pick<TraderMetrics, "longEdge" | "longEdgeSe" | "longEdgeNEff" | "longBets"> {
  const bets = positions.filter(
    (p) =>
      p.closed &&
      cost(p) > 0 &&
      p.firstEntryAt !== null &&
      p.firstEntryAt >= since &&
      known(p) &&
      isCopyablePosition(p, filter),
  );
  const stats =
    bets.length >= LONG_RECORD_MIN_BETS
      ? weightedReturnStats(
          bets.map((p) => p.realizedPnl / cost(p)),
          bets.map(cost),
        )
      : null;
  return {
    longEdge: stats?.mean ?? null,
    longEdgeSe: stats?.se ?? null,
    longEdgeNEff: stats?.nEff ?? null,
    longBets: bets.length,
  };
}

export interface MetricsInput {
  wallet: string;
  /** Stage 1, from the daily P&L series. */
  pace: PaceMetrics;
  positions: PositionRecord[];
  activity: {
    /** Lifetime number of fills. */
    tradeCount: number | null;
    /** Epoch seconds. */
    joinDate: number | null;
  };
  copyFilter: CopyFilter;
  /** Null = not replayed this run. */
  copyReplays: CopyReplay[] | null;
  /** Last 30 days of activity (bot check); null = not looked up. */
  recentActivity?: { tradesPerDay: number; redeemMergeShare: number } | null;
  /** Epoch seconds; injectable for tests. */
  now: number;
}

export function computeMetrics(input: MetricsInput, cfg: ScoringConfig): TraderMetrics {
  const { positions, now, pace } = input;
  const windowStart = now - cfg.windowDays * DAY;
  const settledAt = (p: PositionRecord) => p.resolvedAt ?? p.lastActivityAt ?? 0;
  // Finished within the window: realized P&L, ROI, edge and concentration use these.
  const closed = positions.filter((p) => p.closed && settledAt(p) >= windowStart);
  const resolved = closed.filter((p) => p.won !== null);
  const touched = positions.filter((p) => (p.lastActivityAt ?? 0) >= windowStart);

  const totalCost = closed.reduce((a, p) => a + cost(p), 0);
  const totalPnl = closed.reduce((a, p) => a + p.realizedPnl, 0);
  const roi = totalCost > 0 ? totalPnl / totalCost : null;
  const nClosed = closed.length;
  // A sold-for-profit bet counts as profitable, an unredeemed loser (marked at 0) as a loss.
  const finishedBets = closed.filter((p) => cost(p) > 0);
  const profitableBets = finishedBets.filter((p) => p.realizedPnl > 0).length;
  const skill = skillZ(resolved, cfg);
  const conc = concentration(closed);

  const holds = closed
    .filter((p) => p.firstEntryAt && p.lastActivityAt && p.lastActivityAt >= p.firstEntryAt)
    .map((p) => (p.lastActivityAt! - p.firstEntryAt!) / 3600);
  const toResolve = resolved
    .filter((p) => p.firstEntryAt && p.resolvedAt && p.resolvedAt >= p.firstEntryAt)
    .map((p) => (p.resolvedAt! - p.firstEntryAt!) / DAY);

  const fresh = positions.filter((p) => (p.firstEntryAt ?? 0) >= now - 30 * DAY);
  const copyable = fresh.filter((p) => isCopyablePosition(p, input.copyFilter)).length;

  const costByCategory = new Map<string, number>();
  for (const p of touched) {
    if (p.category) costByCategory.set(p.category, (costByCategory.get(p.category) ?? 0) + cost(p));
  }
  const primaryCategory = [...costByCategory.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  const days = input.activity.joinDate ? Math.max(1, (now - input.activity.joinDate) / DAY) : null;
  const replays = input.copyReplays;
  // Too few replays is not evidence either way: report "not measured".
  const copy = replays && replays.length >= cfg.minCopyReplays ? copyRoiStats(replays) : null;

  return {
    ...pace,
    nResolved: resolved.length,
    nEvents: new Set(resolved.map((p) => p.eventId ?? p.conditionId)).size,
    nClosed,
    finishedBets: finishedBets.length,
    profitableBets,
    profitableBetsPct: finishedBets.length ? profitableBets / finishedBets.length : null,
    totalCost,
    totalPnl,
    roi,
    roiShrunk: roi === null ? null : roi * (nClosed / (nClosed + cfg.roiShrinkK)),
    winRate: skill.n ? skill.wins / skill.n : null,
    winBets: skill.n,
    winRateLow: skill.n ? wilsonLowerBound(skill.wins, skill.n) : null,
    expectedWinRate: skill.n ? skill.expectedWins / skill.n : null,
    zSkill: skill.z,
    edgePerBet: skill.edgePerBet,
    topMarketShare: conc.topMarketShare,
    top3Share: conc.top3Share,
    worstMarketLoss: conc.worstMarketLoss,
    bothSidesRatio: bothSidesRatio(touched),
    medianHoldHours: holds.length ? median(holds) : null,
    medianDaysToResolve: toResolve.length ? median(toResolve) : null,
    newPositions30d: fresh.length,
    copyableBuys30d: copyable,
    copyableShare30d: fresh.length ? copyable / fresh.length : null,
    tradesPerDay:
      input.activity.tradeCount !== null && days ? input.activity.tradeCount / days : null,
    recentTradesPerDay: input.recentActivity?.tradesPerDay ?? null,
    recentRedeemMergeShare: input.recentActivity?.redeemMergeShare ?? null,
    primaryCategory,
    copyRoi: copy?.mean ?? null,
    copyRoiShrunk: copy ? shrunkCopyRoi(copy.mean, copy.nEff) : null,
    copyRoiUpper: copy && copy.se !== null ? copy.mean + cfg.copyLossZ * copy.se : null,
    copyEffectiveN: copy?.nEff ?? null,
    copyOpenReplays: replays?.filter((r) => r.open).length ?? 0,
    nCopyReplays: replays?.length ?? 0,
    copyReplayedAt: replays ? now : null,
    ...longRecord(positions, now - LONG_RECORD_DAYS * DAY, input.copyFilter),
  };
}
