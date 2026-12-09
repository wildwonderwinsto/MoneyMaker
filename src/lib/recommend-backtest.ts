/**
 * Walk-forward test of the Recommended tab (src/lib/recommend.ts) and the screening rules on
 * stored trader history. Pure (no I/O): src/scripts/backtest-recommend.ts loads the data.
 *
 * At a cutoff T, a trader's numbers are rebuilt from what was known before T only: bets they
 * opened in the look-back window that had also settled before T. The plan's forecast is then
 * compared with what the bets they opened in [T, T + 30 days) actually returned. Leaders'
 * own fills stand in for the copy replay (its 2-minute-late prices aren't stored); `drag`
 * takes the copy's delay and fee cost off every return, forecast and outcome alike.
 */
import {
  isCopyablePosition,
  LONG_RECORD_DAYS,
  longRecord,
  weightedReturnStats,
  type CopyFilter,
  type PositionRecord,
  type TraderMetrics,
} from "@/lib/scoring/metrics";
import { setSd } from "@/lib/recommend";
import { median, normalCdf } from "@/lib/scoring/stats";

const DAY = 86_400;

export const costOf = (p: PositionRecord) => p.sharesBought * p.avgPrice;
/** When a finished bet's result was known (epoch seconds). */
export const settledAt = (p: PositionRecord) => p.resolvedAt ?? p.lastActivityAt ?? null;
/** Return per dollar as known today: realized plus open marked to the latest price. */
const returnOf = (p: PositionRecord) => (p.realizedPnl + p.unrealizedPnl) / costOf(p);

export interface SnapshotOptions {
  filter: CopyFilter;
  /** Days of bets behind the return estimate (the app's copy look-back). */
  lookbackDays: number;
  /** Days behind the profitable-bets share (the app's screening window). */
  windowDays: number;
  /** Fewer settled bets than this = not measured (the app's minCopyReplays). */
  minBets: number;
  copyLossZ: number;
  /** Return per dollar a copy loses to delay and fees. */
  drag: number;
}

/** The metrics the recommender reads, from bets known at `t` (epoch seconds). */
export function snapshotAt(
  positions: PositionRecord[],
  t: number,
  o: SnapshotOptions,
): Partial<TraderMetrics> {
  const knownFinished = (p: PositionRecord, days: number) => {
    const at = settledAt(p);
    return (
      p.closed &&
      at !== null &&
      at < t &&
      p.firstEntryAt !== null &&
      p.firstEntryAt >= t - days * DAY &&
      p.firstEntryAt < t &&
      costOf(p) > 0
    );
  };
  const hist = positions.filter(
    (p) => knownFinished(p, o.lookbackDays) && isCopyablePosition(p, o.filter),
  );
  const stats =
    hist.length >= o.minBets
      ? weightedReturnStats(
          hist.map((p) => returnOf(p) - o.drag),
          hist.map(costOf),
        )
      : null;

  const window = positions.filter((p) => knownFinished(p, o.windowDays));
  const profitable = window.filter((p) => p.realizedPnl > 0).length;
  const toResolve = hist
    .filter((p) => p.resolvedAt != null && p.firstEntryAt != null && p.resolvedAt >= p.firstEntryAt)
    .map((p) => (p.resolvedAt! - p.firstEntryAt!) / DAY);

  return {
    copyRoi: stats?.mean ?? null,
    copyEffectiveN: stats?.nEff ?? null,
    copyRoiShrunk: stats ? (stats.mean * stats.nEff) / (stats.nEff + 10) : null,
    copyRoiUpper: stats && stats.se !== null ? stats.mean + o.copyLossZ * stats.se : null,
    copyableBuys30d: positions.filter(
      (p) =>
        p.firstEntryAt !== null &&
        p.firstEntryAt >= t - 30 * DAY &&
        p.firstEntryAt < t &&
        isCopyablePosition(p, o.filter),
    ).length,
    medianDaysToResolve: toResolve.length ? median(toResolve) : null,
    finishedBets: window.length,
    profitableBets: profitable,
    profitableBetsPct: window.length ? profitable / window.length : null,
    // The year-long record, as the daily run measures it (no drag: the recommender takes it).
    ...longRecord(positions, t - LONG_RECORD_DAYS * DAY, o.filter, (p) => {
      const at = settledAt(p);
      return at !== null && at < t && p.firstEntryAt !== null && p.firstEntryAt < t;
    }),
  };
}

export interface Outcome {
  /** Copyable bets opened in the horizon. */
  n: number;
  /** Stake-weighted return per dollar (after drag); 0 with no bets. */
  ret: number;
  /** Of those bets, how many are still open (marked, not final). */
  open: number;
}

/**
 * When each copyable bet opened in [t, t + horizon) held money: from its first entry until
 * it settled (or `now`, still open). The backtest uses these for the cash a set really
 * needed, which a median-days estimate can understate when bets bunch up.
 */
export function betIntervals(
  positions: PositionRecord[],
  t: number,
  horizonDays: number,
  filter: CopyFilter,
  now: number,
): Array<[number, number]> {
  return positions
    .filter(
      (p) =>
        p.firstEntryAt !== null &&
        p.firstEntryAt >= t &&
        p.firstEntryAt < t + horizonDays * DAY &&
        costOf(p) > 0 &&
        isCopyablePosition(p, filter),
    )
    .map((p): [number, number] => {
      const end = p.closed ? (settledAt(p) ?? now) : now;
      return [p.firstEntryAt!, Math.max(p.firstEntryAt!, end)];
    });
}

/**
 * The most money tied up at once by copying each wallet's bets at `stake` × its weight:
 * a sweep over open and close times (a bet's money is free again the moment it settles).
 */
export function peakCapital(
  intervals: Map<string, Array<[number, number]>>,
  weights: Map<string, number>,
  stake: number,
): number {
  const events: Array<[number, number]> = [];
  for (const [wallet, w] of weights) {
    if (w <= 0) continue;
    for (const [a, b] of intervals.get(wallet) ?? []) {
      events.push([a, w * stake], [b, -w * stake]);
    }
  }
  // Money coming back before money going out at the same moment.
  events.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let open = 0;
  let peak = 0;
  for (const [, d] of events) {
    open += d;
    peak = Math.max(peak, open);
  }
  return peak;
}

/** What copying the bets opened in [t, t + horizon) returned, as known today. */
export function outcomeAfter(
  positions: PositionRecord[],
  t: number,
  horizonDays: number,
  filter: CopyFilter,
  drag: number,
): Outcome {
  const bets = positions.filter(
    (p) =>
      p.firstEntryAt !== null &&
      p.firstEntryAt >= t &&
      p.firstEntryAt < t + horizonDays * DAY &&
      costOf(p) > 0 &&
      isCopyablePosition(p, filter),
  );
  const w = bets.reduce((a, p) => a + costOf(p), 0);
  return {
    n: bets.length,
    ret: w > 0 ? bets.reduce((a, p) => a + costOf(p) * (returnOf(p) - drag), 0) / w : 0,
    open: bets.filter((p) => !p.closed).length,
  };
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

export interface CalibrationBin {
  lo: number;
  hi: number;
  n: number;
  /** Average forecast chance in the bin. */
  predicted: number;
  /** Share that actually ended up. */
  observed: number;
  /** 95% Wilson interval of `observed`. */
  low: number;
  high: number;
}

function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

/** Reliability table plus Brier score against always forecasting the base rate. */
export function calibration(
  rows: Array<{ p: number; up: boolean }>,
  edges = [0, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0001],
) {
  const bins: CalibrationBin[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const inBin = rows.filter((r) => r.p >= edges[i] && r.p < edges[i + 1]);
    if (inBin.length === 0) continue;
    const k = inBin.filter((r) => r.up).length;
    const [low, high] = wilson(k, inBin.length);
    bins.push({
      lo: edges[i],
      hi: Math.min(1, edges[i + 1]),
      n: inBin.length,
      predicted: inBin.reduce((a, r) => a + r.p, 0) / inBin.length,
      observed: k / inBin.length,
      low,
      high,
    });
  }
  const n = rows.length;
  const base = n ? rows.filter((r) => r.up).length / n : 0;
  const brier = n ? rows.reduce((a, r) => a + (r.p - Number(r.up)) ** 2, 0) / n : 0;
  const baseline = n ? rows.reduce((a, r) => a + (base - Number(r.up)) ** 2, 0) / n : 0;
  const predicted = n ? rows.reduce((a, r) => a + r.p, 0) / n : 0;
  // Is the average forecast off from the hit rate by more than chance? (z of the gap)
  const variance = rows.reduce((a, r) => a + r.p * (1 - r.p), 0);
  const z =
    variance > 0 ? (rows.filter((r) => r.up).length - predicted * n) / Math.sqrt(variance) : 0;
  return {
    n,
    bins,
    brier,
    baselineBrier: baseline,
    /** 1 − brier/baseline: above 0 = better than always guessing the base rate. */
    skill: baseline > 0 ? 1 - brier / baseline : 0,
    predicted,
    observed: base,
    z,
    pValue: 2 * (1 - normalCdf(Math.abs(z))),
  };
}

function ranks(xs: number[]): number[] {
  const order = xs.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array<number>(xs.length);
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    for (let k = i; k <= j; k++) r[order[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  if (n < 2) return 0;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/** Spearman rank correlation and its two-sided p-value (t approximation). */
export function spearman(a: number[], b: number[]) {
  const rho = pearson(ranks(a), ranks(b));
  const n = a.length;
  const t = n > 2 && Math.abs(rho) < 1 ? rho * Math.sqrt((n - 2) / (1 - rho * rho)) : 0;
  return { rho, n, pValue: 2 * (1 - normalCdf(Math.abs(t))) };
}

/** Difference of two group means with Welch's z and two-sided p-value. */
export function compareMeans(a: number[], b: number[]) {
  const stats = (xs: number[]) => {
    const n = xs.length;
    const m = n ? xs.reduce((s, x) => s + x, 0) / n : 0;
    const v = n > 1 ? xs.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1) : 0;
    return { n, m, v };
  };
  const x = stats(a);
  const y = stats(b);
  const se = Math.sqrt((x.n ? x.v / x.n : 0) + (y.n ? y.v / y.n : 0));
  const z = se > 0 ? (x.m - y.m) / se : 0;
  return {
    meanA: x.m,
    meanB: y.m,
    nA: x.n,
    nB: y.n,
    diff: x.m - y.m,
    z,
    pValue: 2 * (1 - normalCdf(Math.abs(z))),
  };
}

// ---------------------------------------------------------------------------
// Calibration fit
// ---------------------------------------------------------------------------

export interface FitRow {
  /** The raw formula's expected 30-day profit and its standard deviation. */
  expected: number;
  sd: number;
  /** What copying them actually made. */
  actual: number;
}

/**
 * Fit the forecast corrections (src/lib/recommend.ts ForecastModel) to past trader-months:
 * - edgeKeep = Σ actual ÷ Σ forecast (how much of the forecast profit came), at most 1;
 * - the chance up becomes Φ(k · expected ÷ sd), with k picked by maximum likelihood on
 *   who actually ended up; then sdScale = edgeKeep ÷ k (expected and SD both rescaled).
 */
export function fitModel(rows: FitRow[]): { edgeKeep: number; sdScale: number; k: number } {
  const sumE = rows.reduce((a, r) => a + r.expected, 0);
  const sumA = rows.reduce((a, r) => a + r.actual, 0);
  const edgeKeep = sumE > 0 ? Math.min(1, Math.max(0.05, sumA / sumE)) : 1;
  const k = fitProbit(
    rows.map((r) => ({ x: r.sd > 0 ? r.expected / r.sd : 0, up: r.actual > 0 })),
    2,
  );
  return { edgeKeep, sdScale: edgeKeep / k, k };
}

/** k maximising the likelihood of P(up) = Φ(k·x), by grid search over (0, max]. */
export function fitProbit(rows: Array<{ x: number; up: boolean }>, max = 5): number {
  let best = { k: 1, ll: -Infinity };
  for (let k = 0.02; k <= max + 1e-9; k += 0.01) {
    let ll = 0;
    for (const r of rows) {
      const p = Math.min(1 - 1e-6, Math.max(1e-6, normalCdf(k * r.x)));
      ll += r.up ? Math.log(p) : Math.log(1 - p);
    }
    if (ll > best.ll) best = { k, ll };
  }
  return best.k;
}

/** The q-th quantile of `xs` (linear between order statistics); 0 for none. */
export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const i = q * (s.length - 1);
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

/**
 * The correlation ρ between traders' months that makes the sets' misses, in their standard
 * deviations, average one: mean of miss² ÷ Var(ρ) = 1 (method of moments, by bisection;
 * Var(ρ) rises with ρ). Clamped to [0, 1]; `short` > 1 says even ρ = 1 left the misses that
 * many times wider than forecast (then the traders' own swings are underestimated).
 */
export function fitCorrelation(sets: Array<{ miss: number; sds: number[] }>): number {
  return fitCorrelationDetail(sets).rho;
}

export function fitCorrelationDetail(sets: Array<{ miss: number; sds: number[] }>): {
  rho: number;
  short: number;
} {
  const usable = sets.filter((s) => s.sds.some((x) => x > 0));
  if (usable.length === 0) return { rho: 0, short: 1 };
  const meanZ2 = (rho: number) =>
    usable.reduce((a, s) => a + s.miss ** 2 / setSd(s.sds, rho) ** 2, 0) / usable.length;
  if (meanZ2(0) <= 1) return { rho: 0, short: 1 };
  if (meanZ2(1) >= 1) return { rho: 1, short: Math.sqrt(meanZ2(1)) };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (meanZ2(mid) > 1) lo = mid;
    else hi = mid;
  }
  return { rho: (lo + hi) / 2, short: 1 };
}
