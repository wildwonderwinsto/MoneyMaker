/**
 * Who to follow, and how big, from the traders in Discover and Following. Pure (no I/O) so
 * the math is tested; `npm run backtest` checks it month by month on stored history.
 *
 * 1. Edge per copied dollar: a trader's own finished, copyable bets over the last year
 *    (LONG_RECORD_DAYS), less what copying 2 minutes late with fees costs, or the copy
 *    replay when the long record is too short. Empirical Bayes pools the group
 *    (src/lib/allocate.ts): long, steady records keep their edge, short or wild ones are
 *    pulled to the group's average.
 * 2. Who: everyone whose pooled edge is above 0 and who still bets, as far as the money
 *    goes: when it can't give each at least 0.1×, the ones expected to make the least per
 *    dollar tied up are left out first (`selectAndWeigh`).
 * 3. How big: risk parity. Each weight is proportional to 1 ÷ the swing of that trader's
 *    month (bet-to-bet luck + doubt about their edge), averaging 1×, then fitted to the
 *    per-trader limit, the app's 5× maximum and the account's equity. Steady earners get
 *    bigger stakes; volatile ones smaller.
 *
 * Why not size by expected profit (Kelly, mean-variance)? Backtested on 20 clean months
 * (2026-12-09, out of sample, each month's bets limited to what the cash could fund),
 * edges ranked traders only weakly (rank correlation 0.115): concentrating on the best
 * estimates mostly concentrated their errors. Risk parity uses only the swings, which are
 * measured far more precisely than edges (Merton 1980). On a $1,000 account it made
 * +$2,581 (up 13 of 20 months, worst −$263) vs. +$763 for equal stakes and +$895 for
 * half-Kelly. Against equal stakes that's +$91 a month (paired t = 2.02), but better in
 * only 9 of 20 months: most of the gain came in a few big months.
 *
 * The forecast shown keeps `edgeKeep` of the pooled edge (the share that lasted in the
 * backtest). The set's spread allows for traders' months moving together (they bet on the
 * same games and the same news): with each pick's swing sᵢ and correlation ρ between any
 * two, Var = (1 − ρ)·Σsᵢ² + ρ·(Σsᵢ)². ρ = 0 is independent traders, ρ = 1 one big bet.
 *
 * Months aren't bell-shaped: most are modest, a few are huge. So the chances and ranges
 * shown aren't read off a normal curve; each is fitted to how often real months landed
 * there in the backtest (`npm run backtest`, section 3): a "bad month" is one that 1 in 10
 * months really fell below, a "good month" one that 1 in 10 really beat.
 */
import type { RiskConfig } from "@/lib/copy/config";
import { shrinkEdges } from "@/lib/allocate";
import type { TraderMetrics } from "@/lib/scoring/metrics";
import { normalCdf } from "@/lib/scoring/stats";

const HORIZON_DAYS = 30;
/** Days a bet stays open when the trader's settle time isn't known. */
const DEFAULT_DAYS_OPEN = 7;
/** The 10th percentile of a normal curve: bad and good months with no fitting. */
const NORMAL_10 = 1.2816;
/**
 * The surest the set's chance of being up is shown: the backtest has ~20 months, too few to
 * confirm anything above 9 in 10 (a 95% forecast there once lost money).
 */
const MAX_SET_CHANCE = 0.9;
/** The app's largest follow weight (setWeightAction). */
export const MAX_WEIGHT = 5;
/** Weights are shown and applied in steps of 0.1. */
const WEIGHT_STEP = 0.1;

export interface ForecastModel {
  /** Return per dollar a 2-minute-late copy with fees loses vs. the leader's own fill. */
  copyDrag: number;
  /** Share of the pooled edge expected to last into the next 30 days. */
  edgeKeep: number;
  /** Multiplier on each trader's profit spread (sets their chance of being up). */
  sdScale: number;
  /** A trader's bad month (1 in 10 below it) = expected − traderBadZ × spread. */
  traderBadZ: number;
  /** Correlation between two traders' months (0 = independent, 1 = they move as one). */
  correlation: number;
  /** The set's chance of being up = Φ(setUpK × expected ÷ spread). */
  setUpK: number;
  /** The set's bad month (1 in 10 below it) = expected − setBadZ × spread. */
  setBadZ: number;
  /** The set's good month (1 in 10 above it) = expected + setGoodZ × spread. */
  setGoodZ: number;
  /**
   * Money really tied up at the busiest moment ÷ the estimate stake × bets a day × median
   * days open (bets bunch up, so the estimate alone is too low). Weights are sized on it.
   */
  capitalScale: number;
}

/**
 * Fitted by `npm run backtest` on 20 clean months, 2025-01 → 2026-08 (121 traders, before
 * today's traders were picked; section 3 of its report). Out of sample (each month forecast
 * with constants fitted on the others): traders' profit forecast +$7,889, made +$7,793; 10%
 * of trader-months fell below their bad month; the set was forecast up 65% of months and
 * was up 72%; 11% of months fell below its bad month and 22% beat its good month (4 of 18:
 * within chance of 10%). Money really tied up ran 4.85x the stake × bets × median-days
 * estimate (a few long-dated bets hold money for months), so weights are sized on that.
 */
export const DEFAULT_MODEL: ForecastModel = {
  copyDrag: 0.038,
  edgeKeep: 0.26,
  sdScale: 1.15,
  traderBadZ: 1.93,
  correlation: 1,
  setUpK: 5.75,
  setBadZ: 0.51,
  setGoodZ: 1.54,
  capitalScale: 4.85,
};
/** No corrections: the formulas as written, independent traders on a normal curve (tests). */
export const RAW_MODEL: ForecastModel = {
  copyDrag: 0,
  edgeKeep: 1,
  sdScale: 1,
  traderBadZ: NORMAL_10,
  correlation: 0,
  setUpK: 1,
  setBadZ: NORMAL_10,
  setGoodZ: NORMAL_10,
  capitalScale: 1,
};

export interface Candidate {
  wallet: string;
  metrics: Partial<TraderMetrics> | null;
}

export type SkipReason = "not_measured" | "no_edge" | "inactive" | "too_big" | "no_room";

export interface TraderPlan {
  wallet: string;
  /** Expected return per copied dollar over the next 30 days (pooled, after edgeKeep). */
  edge: number;
  /** How much of the estimate is their own record vs. the group average (0–1). */
  trust: number;
  /** Which record the edge came from. */
  source: "year" | "replay";
  /** Suggested follow weight (multiple of the normal stake). */
  weight: number;
  /** Normal stake per bet (weight 1). */
  stakeUsd: number;
  betsPer30d: number;
  daysOpen: number;
  /** Money tied up at the suggested weight. */
  capitalUsd: number;
  /** Expected 30-day profit at the suggested weight. */
  expectedProfit: number;
  profitSd: number;
  /** P(this trader alone is ahead after 30 days). */
  chanceUp: number;
  /** 1-in-10 bad 30 days at the suggested weight. */
  badMonth: number;
}

export interface Recommendation {
  picks: TraderPlan[];
  skipped: Array<{ wallet: string; reason: SkipReason; plan: TraderPlan | null }>;
  expectedProfit: number;
  /** Spread of the set's 30-day profit (traders' correlation included). */
  profitSd: number;
  chanceUp: number;
  /** 1 month in 10 ends below this. */
  badMonth: number;
  /** 1 month in 10 ends above this. */
  goodMonth: number;
  capitalUsd: number;
  equity: number;
}

type Sizing = Pick<
  RiskConfig,
  | "sizingMode"
  | "stakePct"
  | "proportionalMultiplier"
  | "fixedUsd"
  | "minCopyUsd"
  | "maxTraderExposurePct"
>;

/** Standard deviation of a sum of swings `sds` with equal correlation `rho` between any two. */
export function setSd(sds: number[], rho: number): number {
  const sumSq = sds.reduce((a, s) => a + s * s, 0);
  const sum = sds.reduce((a, s) => a + s, 0);
  return Math.sqrt(Math.max(0, (1 - rho) * sumSq + rho * sum * sum));
}

/** USDC per copied bet at a typical (1×) conviction and weight 1, as sizeBuy would size it. */
export function stakePerBet(equity: number, cfg: Sizing): number {
  if (cfg.sizingMode === "fixed") return cfg.fixedUsd;
  return Math.max(equity * cfg.stakePct * cfg.proportionalMultiplier, cfg.minCopyUsd);
}

/** Measured edge per copied dollar, its standard error and the spread of single bets. */
export function measuredEdge(
  m: Partial<TraderMetrics> | null,
  copyLossZ: number,
  model: ForecastModel,
): { mean: number; se: number; sdBet: number; source: "year" | "replay" } | null {
  if (!m) return null;
  if (m.longEdge != null && m.longEdgeSe && m.longEdgeNEff) {
    // A trader whose copies measurably lose more than the usual drag pays that instead.
    const gap = m.roi != null && m.copyRoi != null ? m.roi - m.copyRoi : 0;
    return {
      mean: m.longEdge - Math.max(model.copyDrag, gap),
      se: m.longEdgeSe,
      sdBet: m.longEdgeSe * Math.sqrt(m.longEdgeNEff),
      source: "year",
    };
  }
  if (m.copyRoi != null && m.copyRoiUpper != null && m.copyEffectiveN && copyLossZ > 0) {
    const se = Math.max((m.copyRoiUpper - m.copyRoi) / copyLossZ, 1e-9);
    return { mean: m.copyRoi, se, sdBet: se * Math.sqrt(m.copyEffectiveN), source: "replay" };
  }
  return null;
}

const chanceAhead = (e: number, sd: number) => (sd > 0 ? normalCdf(e / sd) : e > 0 ? 1 : 0);

/**
 * Each measurable trader's next 30 days at weight 1 (steps 1–2 above), plus the wallets
 * that can't be measured. The backtest fits the model's corrections on these.
 */
export function unitPlans(
  candidates: Candidate[],
  equity: number,
  cfg: Sizing,
  copyLossZ: number,
  model: ForecastModel,
) {
  const stake = stakePerBet(equity, cfg);
  const unmeasured: string[] = [];
  const measured: Array<{ c: Candidate; e: NonNullable<ReturnType<typeof measuredEdge>> }> = [];
  for (const c of candidates) {
    const e = measuredEdge(c.metrics, copyLossZ, model);
    if (e) measured.push({ c, e });
    else unmeasured.push(c.wallet);
  }

  const pooled = shrinkEdges(measured.map((x) => ({ mean: x.e.mean, se: x.e.se })));
  const plans = measured.map(({ c, e }, i) => {
    const m = c.metrics!;
    const edge = pooled[i].mean * model.edgeKeep;
    const doubt = pooled[i].sd * model.edgeKeep;
    const bets = Math.max(0, m.copyableBuys30d ?? 0);
    const daysOpen = Math.max(1, m.medianDaysToResolve ?? DEFAULT_DAYS_OPEN);
    const dollars = stake * bets;
    const capital = stake * (bets / HORIZON_DAYS) * daysOpen * model.capitalScale;
    const item = {
      /** Expected 30-day profit at weight 1. */
      expected: edge * dollars,
      /** Its variance at weight 1. */
      variance: model.sdScale ** 2 * (stake * dollars * e.sdBet ** 2 + (dollars * doubt) ** 2),
      /** Money tied up at weight 1. */
      capital,
      /** Most weight allowed (per-trader limit, the app's 5× maximum). */
      maxWeight:
        capital > 0 ? Math.min(MAX_WEIGHT, (cfg.maxTraderExposurePct * equity) / capital) : 0,
    };
    return { c, e, edge, trust: pooled[i].trust, bets, daysOpen, item };
  });
  return { stake, plans, unmeasured };
}

/**
 * Risk-parity weights (step 3): 1 ÷ each eligible trader's monthly swing, averaging 1×,
 * within each one's maximum, then scaled down together if they'd tie up more than `equity`.
 */
export function riskParityWeights(
  items: Array<{ variance: number; capital: number; maxWeight: number }>,
  eligible: boolean[],
  equity: number,
): number[] {
  const inv = items.map((it, i) =>
    eligible[i] && it.variance > 0 && it.capital > 0 ? 1 / Math.sqrt(it.variance) : 0,
  );
  const n = inv.filter((x) => x > 0).length;
  if (n === 0) return inv;
  const avg = inv.reduce((a, b) => a + b, 0) / n;
  const w = inv.map((x, i) => Math.min(x / avg, items[i].maxWeight));
  const used = w.reduce((a, wi, i) => a + wi * items[i].capital, 0);
  return used > equity ? w.map((wi) => (wi * equity) / used) : w;
}

/** Round a weight down to the 0.1 steps it's applied in, so the set still fits the money. */
const stepDown = (w: number) =>
  Math.round(Math.floor(w / WEIGHT_STEP + 1e-9) * WEIGHT_STEP * 10) / 10;

/**
 * Who gets money when there isn't enough for everyone (step 2 → 3). Risk parity over every
 * trader with an edge can spread $1,000 so thin over a hundred traders that most round to
 * 0×. Then traders are left out one at a time until everyone left gets at least the
 * smallest step, keeping as many as possible (spreading is what made money in the
 * backtest). Who goes first: the one expected to make the least per dollar tied up. Why:
 * with risk parity each trader gets the same risk budget b, i.e. weight b ÷ swingᵢ, so with
 * the money all used the set's expected profit is equity × Σ(expectedᵢ ÷ swingᵢ) ÷
 * Σ(moneyᵢ ÷ swingᵢ), a ratio of sums; leaving out the trader with the lowest
 * expectedᵢ ÷ moneyᵢ raises it most. When money isn't short, only a trader whose own weight
 * is under a step is left out. Traders whose bets are too big for their per-trader limit
 * even at the smallest step never qualify.
 */
export function selectAndWeigh(
  items: Array<{ expected: number; variance: number; capital: number; maxWeight: number }>,
  eligibleIn: boolean[],
  equity: number,
): { weights: number[]; chosen: boolean[] } {
  const chosen = eligibleIn.map((e, i) => e && items[i].maxWeight >= WEIGHT_STEP);
  const perDollar = items.map((it) => (it.capital > 0 ? it.expected / it.capital : 0));
  for (;;) {
    const weights = riskParityWeights(items, chosen, equity);
    const weak = chosen.map((c, i) => c && stepDown(weights[i]) === 0);
    if (!weak.some(Boolean)) return { weights, chosen };
    const used = weights.reduce((a, w, i) => a + w * items[i].capital, 0);
    const short = used >= equity * (1 - 1e-9);
    let drop = -1;
    chosen.forEach((c, i) => {
      if (c && (short || weak[i]) && (drop < 0 || perDollar[i] < perDollar[drop])) drop = i;
    });
    chosen[drop] = false;
  }
}

/** The set to follow with `equity` dollars, and each trader's weight. */
export function recommend(
  candidates: Candidate[],
  equity: number,
  cfg: Sizing,
  copyLossZ: number,
  model: ForecastModel = DEFAULT_MODEL,
): Recommendation {
  const { stake, plans, unmeasured } = unitPlans(candidates, equity, cfg, copyLossZ, model);
  const skipped: Recommendation["skipped"] = unmeasured.map((wallet) => ({
    wallet,
    reason: "not_measured",
    plan: null,
  }));
  const { weights: raw } = selectAndWeigh(
    plans.map((p) => p.item),
    plans.map((p) => p.edge > 0 && p.bets > 0),
    equity,
  );
  const planAt = (p: (typeof plans)[number], weight: number): TraderPlan => {
    const expectedProfit = weight * p.item.expected;
    const profitSd = weight * Math.sqrt(p.item.variance);
    return {
      wallet: p.c.wallet,
      edge: p.edge,
      trust: p.trust,
      source: p.e.source,
      weight,
      stakeUsd: stake,
      betsPer30d: p.bets,
      daysOpen: p.daysOpen,
      capitalUsd: weight * p.item.capital,
      expectedProfit,
      profitSd,
      chanceUp: chanceAhead(p.item.expected, Math.sqrt(p.item.variance)),
      badMonth: expectedProfit - model.traderBadZ * profitSd,
    };
  };

  const picks: TraderPlan[] = [];
  plans.forEach((p, i) => {
    const weight = stepDown(raw[i]);
    if (weight > 0) picks.push(planAt(p, weight));
    else
      skipped.push({
        wallet: p.c.wallet,
        reason:
          p.edge <= 0
            ? "no_edge"
            : p.bets === 0
              ? "inactive"
              : p.item.maxWeight < WEIGHT_STEP
                ? "too_big"
                : "no_room",
        plan: planAt(p, 1),
      });
  });
  picks.sort((a, b) => b.expectedProfit - a.expectedProfit);

  const expectedProfit = picks.reduce((a, p) => a + p.expectedProfit, 0);
  const profitSd = setSd(
    picks.map((p) => p.profitSd),
    model.correlation,
  );
  return {
    picks,
    skipped,
    expectedProfit,
    profitSd,
    chanceUp: picks.length
      ? Math.min(MAX_SET_CHANCE, chanceAhead(model.setUpK * expectedProfit, profitSd))
      : 0,
    badMonth: expectedProfit - model.setBadZ * profitSd,
    goodMonth: expectedProfit + model.setGoodZ * profitSd,
    capitalUsd: picks.reduce((a, p) => a + p.capitalUsd, 0),
    equity,
  };
}
