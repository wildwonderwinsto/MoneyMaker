/**
 * Who to follow: the set of traders whose copies are expected to earn the most over the next
 * 30 days with the money in the paper account. Pure (no I/O) so the math is tested.
 *
 * Per trader, from the copy replay (their trades bought 2 minutes late, with fees):
 * - r: expected return per copied dollar = the replay's mean return shrunk toward 0 for a
 *   small sample (copyRoiShrunk). Zero or less = no reason to expect money.
 * - Chance copying them makes money = P(true copy return > 0) = Φ(mean / SE).
 * - Dollars copied in 30 days = stake per bet × copyable bets in the last 30 days, scaled
 *   down when the per-trader limit can't hold that many open bets at once.
 * - Money tied up = stake × bets per day × days a bet stays open (Little's law), up to the
 *   per-trader limit.
 * - Expected 30-day profit = r × dollars copied; per dollar tied up that is r × 30 / days open.
 *
 * - Chance up = P(copying this trader alone is ahead after 30 days) = Φ(expected / SD), where
 *   the SD adds bet-to-bet luck to the doubt about r. A big-stake coin-flipper with a small
 *   edge has a good average and a poor chance up: they're left out below `minChanceUp`
 *   (owner, 2026-12-09: "what matters is not losing money, not being profitable overall").
 *
 * The set: money is the limit, so traders are taken best return-per-dollar-tied-up first
 * until the account's equity is used (the optimum for a budget with linear payoffs: the
 * fractional-knapsack rule). The set's chance of being up after 30 days adds the traders'
 * variances (bet-to-bet luck plus doubt about r), as if they were independent.
 */
import type { RiskConfig } from "@/lib/copy/config";
import type { TraderMetrics } from "@/lib/scoring/metrics";
import { normalCdf } from "@/lib/scoring/stats";

const HORIZON_DAYS = 30;
/** Days a bet stays open when the trader's settle time isn't known. */
const DEFAULT_DAYS_OPEN = 7;

export interface Candidate {
  wallet: string;
  metrics: Partial<TraderMetrics> | null;
}

export type SkipReason = "not_replayed" | "no_edge" | "inactive" | "too_risky" | "no_money";

/** Bad month: the 30-day result beaten 9 times in 10 (10th percentile, z = 1.2816). */
const BAD_MONTH_Z = 1.2816;
/**
 * Backtested (2026-12-09, 9 clean months, leave-one-month-out): with honest chances few
 * traders top 70%, and a stricter bar cut profit without making up-months more common;
 * spreading over several traders is what kept the set up (8 of 9 months at 60%).
 */
export const DEFAULT_MIN_CHANCE_UP = 0.6;

/**
 * Corrections measured by the walk-forward backtest (npm run backtest): how much of a
 * trader's past edge carried into the next 30 days, and how much wider the real spread of
 * results was than the formula's. Without them the tab promised about twice the profit that
 * came and "96% up" months that were up 71% of the time.
 */
export interface ForecastModel {
  /** Share of the measured edge expected to last (1 = all of it). */
  edgeKeep: number;
  /** Multiplier on the profit's standard deviation (1 = the formula's). */
  sdScale: number;
}
export const RAW_MODEL: ForecastModel = { edgeKeep: 1, sdScale: 1 };
/**
 * Fitted on 166 trader-months (9 months before today's traders were picked, 121 traders):
 * 51% of the measured edge lasted, and results spread 1.5× wider than the formula said.
 * Out of sample it forecast 61% up vs. 60% actual and $9,212 profit vs. $9,066.
 */
export const DEFAULT_MODEL: ForecastModel = { edgeKeep: 0.51, sdScale: 1.5 };
export const CHANCE_UP_CHOICES = [0.5, 0.6, 0.65, 0.7] as const;

export interface TraderPlan {
  wallet: string;
  /** Expected return per copied dollar (shrunk). */
  expectedReturn: number;
  /** P(true copy return > 0). */
  chanceProfitable: number;
  betsPer30d: number;
  daysOpen: number;
  stakeUsd: number;
  /** Share of each bet's stake the per-trader limit lets through (1 = all). */
  fill: number;
  /** Money this trader's copies keep tied up at a time. */
  capitalUsd: number;
  /** Expected profit over the next 30 days. */
  expectedProfit: number;
  /** Standard deviation of that profit. */
  profitSd: number;
  /** P(copying this trader alone is ahead after 30 days). */
  chanceUp: number;
  /** 1-in-10 bad 30 days (10th percentile of profit). */
  badMonth: number;
  /** Expected 30-day profit per dollar tied up. */
  returnOnCapital: number;
}

export interface Recommendation {
  picks: TraderPlan[];
  skipped: Array<{ wallet: string; reason: SkipReason; plan: TraderPlan | null }>;
  expectedProfit: number;
  profitSd: number;
  /** P(the whole set is up after 30 days), normal approximation. */
  chanceUp: number;
  /** 1-in-10 bad 30 days for the whole set. */
  badMonth: number;
  minChanceUp: number;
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

/** USDC per copied bet at a typical (1×) conviction, as sizeBuy would size it. */
export function stakePerBet(equity: number, cfg: Sizing): number {
  if (cfg.sizingMode === "fixed") return cfg.fixedUsd;
  return Math.max(equity * cfg.stakePct * cfg.proportionalMultiplier, cfg.minCopyUsd);
}

function chanceAhead(expected: number, sd: number): number {
  return sd > 0 ? normalCdf(expected / sd) : expected > 0 ? 1 : 0;
}

/** One trader's numbers, or why they can't be planned. */
export function planTrader(
  c: Candidate,
  equity: number,
  cfg: Sizing,
  copyLossZ: number,
  model: ForecastModel = DEFAULT_MODEL,
): { plan: TraderPlan | null; reason: SkipReason | null } {
  const m = c.metrics;
  const mean = m?.copyRoi ?? null;
  const nEff = m?.copyEffectiveN ?? null;
  const upper = m?.copyRoiUpper ?? null;
  if (mean === null || nEff === null || upper === null || copyLossZ <= 0) {
    return { plan: null, reason: "not_replayed" };
  }
  const shrink = nEff / (nEff + 10);
  const measured = m?.copyRoiShrunk ?? mean * shrink;
  const r = measured * model.edgeKeep;
  const se = Math.max((upper - mean) / copyLossZ, 1e-9);

  const bets = Math.max(0, m?.copyableBuys30d ?? 0);
  const daysOpen = Math.max(1, m?.medianDaysToResolve ?? DEFAULT_DAYS_OPEN);
  const stake = stakePerBet(equity, cfg);
  const need = stake * (bets / HORIZON_DAYS) * daysOpen;
  const cap = equity * cfg.maxTraderExposurePct;
  const fill = need > 0 ? Math.min(1, cap / need) : 0;
  const dollars = stake * bets * fill;

  // Bet-to-bet spread of returns: SE = σ / √nEff.
  const sigma = se * Math.sqrt(nEff);
  const luckVar = (stake * fill) ** 2 * sigma ** 2 * bets;
  const doubtVar = (dollars * se * shrink) ** 2;

  const expectedProfit = r * dollars;
  const profitSd = model.sdScale * Math.sqrt(luckVar + doubtVar);
  const plan: TraderPlan = {
    wallet: c.wallet,
    expectedReturn: r,
    chanceProfitable: normalCdf(mean / se),
    betsPer30d: bets,
    daysOpen,
    stakeUsd: stake,
    fill,
    capitalUsd: Math.min(need, cap),
    expectedProfit,
    profitSd,
    chanceUp: chanceAhead(expectedProfit, profitSd),
    badMonth: expectedProfit - BAD_MONTH_Z * profitSd,
    returnOnCapital: (r * HORIZON_DAYS) / daysOpen,
  };
  if (r <= 0) return { plan, reason: "no_edge" };
  if (bets === 0) return { plan, reason: "inactive" };
  return { plan, reason: null };
}

/** The best set to follow with `equity` dollars. */
export function recommend(
  candidates: Candidate[],
  equity: number,
  cfg: Sizing,
  copyLossZ: number,
  minChanceUp = DEFAULT_MIN_CHANCE_UP,
  model: ForecastModel = DEFAULT_MODEL,
): Recommendation {
  const skipped: Recommendation["skipped"] = [];
  const ready: TraderPlan[] = [];
  for (const c of candidates) {
    const { plan, reason } = planTrader(c, equity, cfg, copyLossZ, model);
    if (reason || !plan) skipped.push({ wallet: c.wallet, reason: reason ?? "not_replayed", plan });
    else if (plan.chanceUp < minChanceUp)
      skipped.push({ wallet: c.wallet, reason: "too_risky", plan });
    else ready.push(plan);
  }

  ready.sort(
    (a, b) => b.returnOnCapital - a.returnOnCapital || b.expectedProfit - a.expectedProfit,
  );
  const picks: TraderPlan[] = [];
  let left = Math.max(0, equity);
  for (const p of ready) {
    if (left <= 0) {
      skipped.push({ wallet: p.wallet, reason: "no_money", plan: p });
      continue;
    }
    // The last pick gets what is left: scale its profit with its share of the money.
    const share = p.capitalUsd > left ? left / p.capitalUsd : 1;
    const pick =
      share === 1
        ? p
        : {
            ...p,
            capitalUsd: left,
            expectedProfit: p.expectedProfit * share,
            profitSd: p.profitSd * share,
            badMonth: p.badMonth * share,
          };
    picks.push(pick);
    left -= pick.capitalUsd;
  }

  const expectedProfit = picks.reduce((a, p) => a + p.expectedProfit, 0);
  const profitSd = Math.sqrt(picks.reduce((a, p) => a + p.profitSd ** 2, 0));
  return {
    picks,
    skipped,
    expectedProfit,
    profitSd,
    chanceUp: picks.length === 0 ? 0 : chanceAhead(expectedProfit, profitSd),
    badMonth: expectedProfit - BAD_MONTH_Z * profitSd,
    minChanceUp,
    capitalUsd: picks.reduce((a, p) => a + p.capitalUsd, 0),
    equity,
  };
}
