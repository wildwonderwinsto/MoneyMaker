/**
 * Turns metrics into pass/fail checks, a verdict and a 0–100 ranking score (owner rework,
 * 2026-12-03). Every check carries a plain-English label so the UI can explain it.
 *
 * Qualified = every hard check passes and at most `maxSoftMisses` soft checks miss.
 * The score only ranks; it never decides who qualifies.
 */
import type { ScoreCheck } from "@/lib/db/schema";
import { usd } from "@/lib/format";

import { MAX_REDEEM_MERGE_SHARE, type ScoringConfig } from "./config";
import type { TraderMetrics } from "./metrics";
import { clamp, wilsonLowerBound } from "./stats";

export type Stage = 1 | 2 | 3;

const pct = (x: number) => `${Math.round(x * 100)}%`;

interface CheckSpec {
  code: string;
  stage: Stage;
  hard: boolean;
  label: string;
  value: number | null;
  threshold: number | null;
  ok: boolean;
  display?: string;
}

const check = (c: CheckSpec): ScoreCheck => c;

/** Every check, in stage order. Checks of stages not measured yet simply fail. */
export function buildChecks(m: TraderMetrics, cfg: ScoringConfig): ScoreCheck[] {
  const atLeast = (v: number | null, t: number) => v !== null && v >= t;
  const atMost = (v: number | null, t: number) => v !== null && v <= t;
  const days = (d: number | null) => (d === null ? "never" : `${d.toFixed(1)} days ago`);
  const bot = Math.max(m.tradesPerDay ?? 0, m.recentTradesPerDay ?? 0);

  return [
    // Stage 1: pace and consistency
    check({
      code: "last_trade_hard",
      stage: 1,
      hard: true,
      label: `Traded in the last ${cfg.hardMaxDaysSinceTrade} days`,
      value: m.daysSinceTrade,
      threshold: cfg.hardMaxDaysSinceTrade,
      ok: atMost(m.daysSinceTrade, cfg.hardMaxDaysSinceTrade),
      display: days(m.daysSinceTrade),
    }),
    check({
      code: "last_trade",
      stage: 1,
      hard: false,
      label: `Traded in the last ${cfg.maxDaysSinceTrade} days`,
      value: m.daysSinceTrade,
      threshold: cfg.maxDaysSinceTrade,
      ok: atMost(m.daysSinceTrade, cfg.maxDaysSinceTrade),
      display: days(m.daysSinceTrade),
    }),
    check({
      code: "active_weeks",
      stage: 1,
      hard: false,
      label: `Traded in at least ${cfg.minActiveWeeks4} of the last 4 weeks`,
      value: m.activeWeeks4,
      threshold: cfg.minActiveWeeks4,
      ok: m.activeWeeks4 >= cfg.minActiveWeeks4,
      display: `${m.activeWeeks4} of 4`,
    }),
    check({
      code: "active_days",
      stage: 1,
      hard: false,
      label: `Traded on at least ${cfg.minActiveDays30} of the last 30 days`,
      value: m.activeDays30,
      threshold: cfg.minActiveDays30,
      ok: m.activeDays30 >= cfg.minActiveDays30,
      display: `${m.activeDays30} days`,
    }),
    check({
      code: "pnl_30d",
      stage: 1,
      hard: true,
      label: "Made money over the last 30 days",
      value: m.pnl30d,
      threshold: 0,
      ok: m.pnl30d !== null && m.pnl30d > 0,
      display: m.pnl30d === null ? "no data" : usd(m.pnl30d, { sign: true }),
    }),
    check({
      code: "pnl_window",
      stage: 1,
      hard: false,
      label: `Made money over the last ${cfg.windowDays} days`,
      value: m.pnlWindow,
      threshold: 0,
      ok: m.pnlWindow !== null && m.pnlWindow > 0,
      display: m.pnlWindow === null ? "no data" : usd(m.pnlWindow, { sign: true }),
    }),
    check({
      code: "recovery",
      stage: 1,
      hard: false,
      label: `Profit over ${cfg.windowDays} days ≥ ${cfg.minRecoveryFactor}× the worst drawdown`,
      value: m.recoveryWindow,
      threshold: cfg.minRecoveryFactor,
      ok: atLeast(m.recoveryWindow, cfg.minRecoveryFactor),
    }),

    // Stage 2: positions over the window
    check({
      code: "sample",
      stage: 2,
      // Hard: accounts with only a few bets can't qualify on a lucky streak.
      hard: true,
      label: `At least ${cfg.minResolved} settled bets over ${cfg.minEvents} different events (last ${cfg.windowDays} days)`,
      value: m.nResolved,
      threshold: cfg.minResolved,
      ok: m.nResolved >= cfg.minResolved && m.nEvents >= cfg.minEvents,
      display: `${m.nResolved} bets / ${m.nEvents} events`,
    }),
    check({
      code: "profitable_bets",
      stage: 2,
      hard: true,
      label: `Made money on ≥ ${pct(cfg.minProfitableBetsPct)} of finished bets (last ${cfg.windowDays} days)`,
      value: m.profitableBetsPct,
      threshold: cfg.minProfitableBetsPct,
      ok: atLeast(m.profitableBetsPct, cfg.minProfitableBetsPct),
      display:
        m.profitableBetsPct === null
          ? "no data"
          : `${m.profitableBets} of ${m.finishedBets} bets (${pct(m.profitableBetsPct)})`,
    }),
    check({
      code: "roi",
      stage: 2,
      hard: false,
      label: `Return on money risked ≥ ${pct(cfg.minRoiShrunk)} (adjusted for sample size)`,
      value: m.roiShrunk,
      threshold: cfg.minRoiShrunk,
      ok: atLeast(m.roiShrunk, cfg.minRoiShrunk),
    }),
    check({
      code: "win_rate",
      stage: 2,
      hard: true,
      label: `Wins at least ${pct(cfg.minWinRate)} of settled bets (last ${cfg.windowDays} days)`,
      value: m.winRate,
      threshold: cfg.minWinRate,
      ok: atLeast(m.winRate, cfg.minWinRate),
    }),
    check({
      code: "edge",
      stage: 2,
      hard: false,
      label: `Wins more often than prices predicted (z ≥ ${cfg.minZSkill})`,
      value: m.zSkill,
      threshold: cfg.minZSkill,
      ok: atLeast(m.zSkill, cfg.minZSkill),
    }),
    check({
      code: "top_market",
      stage: 2,
      hard: true,
      label: `Biggest single win ≤ ${pct(cfg.maxTopMarketShare)} of all profits`,
      value: m.topMarketShare,
      threshold: cfg.maxTopMarketShare,
      ok: atMost(m.topMarketShare, cfg.maxTopMarketShare),
    }),
    check({
      code: "top3_markets",
      stage: 2,
      hard: false,
      label: `Top 3 wins ≤ ${pct(cfg.maxTop3Share)} of all profits`,
      value: m.top3Share,
      threshold: cfg.maxTop3Share,
      ok: atMost(m.top3Share, cfg.maxTop3Share),
    }),
    check({
      code: "bot_activity",
      stage: 2,
      hard: true,
      label: `Not a bot (≤ ${cfg.maxTradesPerDay} trades/day, lifetime and last 30 days; not mostly redeems/merges)`,
      value: bot,
      threshold: cfg.maxTradesPerDay,
      ok: bot <= cfg.maxTradesPerDay && (m.recentRedeemMergeShare ?? 0) <= MAX_REDEEM_MERGE_SHARE,
    }),
    check({
      code: "both_sides",
      stage: 2,
      hard: true,
      label: `Not a market maker (buys both sides in ≤ ${pct(cfg.maxBothSidesRatio)} of markets)`,
      value: m.bothSidesRatio,
      threshold: cfg.maxBothSidesRatio,
      ok: m.bothSidesRatio <= cfg.maxBothSidesRatio,
    }),
    check({
      code: "hold_time",
      stage: 2,
      hard: true,
      label: `Holds positions long enough to copy (median ≥ ${cfg.minMedianHoldHours}h)`,
      value: m.medianHoldHours,
      threshold: cfg.minMedianHoldHours,
      ok: atLeast(m.medianHoldHours, cfg.minMedianHoldHours),
    }),
    check({
      code: "copyable_count",
      stage: 2,
      hard: false,
      label: `At least ${cfg.minCopyableBuys30d} copyable new bets in the last 30 days`,
      value: m.copyableBuys30d,
      threshold: cfg.minCopyableBuys30d,
      ok: m.copyableBuys30d >= cfg.minCopyableBuys30d,
    }),
    check({
      code: "copyable_share",
      stage: 2,
      hard: false,
      label: `At least ${pct(cfg.minCopyableShare)} of new bets are ones the engine can copy`,
      value: m.copyableShare30d,
      threshold: cfg.minCopyableShare,
      ok: atLeast(m.copyableShare30d, cfg.minCopyableShare),
    }),

    // Stage 3: copy replay
    check({
      code: "copy_return",
      stage: 3,
      hard: true,
      label:
        `Makes money when copied ${Math.round(cfg.copyDelaySeconds / 60)} min late, with fees` +
        (m.nCopyReplays >= cfg.minCopyReplays
          ? ` (${m.nCopyReplays} trades replayed)`
          : m.nCopyReplays > 0
            ? ` (only ${m.nCopyReplays} trades to replay; needs ${cfg.minCopyReplays})`
            : ""),
      value: m.copyRoi,
      threshold: 0,
      ok: m.copyRoi !== null && m.copyRoi > 0,
    }),
    check({
      code: "copy_loss",
      stage: 3,
      hard: true,
      label: `Doesn't clearly lose money when copied (copy return + ${cfg.copyLossZ} standard errors ≥ 0)`,
      value: m.copyRoiUpper,
      threshold: 0,
      // Not measured = no verdict here; copy_return still has to pass.
      ok: m.copyRoiUpper === null || m.copyRoiUpper >= 0,
    }),
  ];
}

export interface Verdict {
  qualified: boolean;
  hardFails: number;
  softMisses: number;
}

/** The verdict on the checks of stages up to `stage` (all by default). */
export function verdict(checks: ScoreCheck[], cfg: ScoringConfig, stage: Stage = 3): Verdict {
  const inScope = checks.filter((c) => (c.stage ?? 3) <= stage);
  const hardFails = inScope.filter((c) => c.hard && !c.ok).length;
  const softMisses = inScope.filter((c) => !c.hard && !c.ok).length;
  return {
    qualified: hardFails === 0 && softMisses <= cfg.maxSoftMisses,
    hardFails,
    softMisses,
  };
}

/** Recovery factor on a log scale: 2× → 0.46, 5× → 0.75, 10× or more → 1, 0 or less → 0. */
export function recoveryPart(recoveryFactor: number | null): number {
  return clamp(Math.log1p(Math.max(0, recoveryFactor ?? 0)) / Math.log(11));
}

/**
 * Consistency: share of finished bets that made money, shrunk toward 50% for few bets:
 * (profitable + 2) / (bets + 4). Metrics stored before the per-bet count fall back to
 * profitable weeks.
 */
export function shrunkConsistency(
  m: Partial<
    Pick<TraderMetrics, "profitableBets" | "finishedBets" | "profitableWeeks12" | "activeWeeks12">
  >,
) {
  if (m.finishedBets != null && m.profitableBets != null)
    return (m.profitableBets + 2) / (m.finishedBets + 4);
  return ((m.profitableWeeks12 ?? 0) + 2) / ((m.activeWeeks12 ?? 0) + 4);
}

/** 1 when the last trade is ≤ 2 days old, 0.5 at 5 days, 0 at 7 days or never. */
export function recencyFactor(daysSinceTrade: number | null): number {
  if (daysSinceTrade === null) return 0;
  if (daysSinceTrade <= 2) return 1;
  if (daysSinceTrade <= 5) return 1 - (0.5 * (daysSinceTrade - 2)) / 3;
  if (daysSinceTrade <= 7) return 0.5 - (0.5 * (daysSinceTrade - 5)) / 2;
  return 0;
}

/**
 * Sample-adjusted win rate as a 0–1 part: a lower bound of 40% or less → 0, 80% or more → 1.
 * Metrics stored before winRateLow existed fall back to the raw rate over settled bets.
 */
export function winRatePart(
  m: Pick<TraderMetrics, "winRate" | "winRateLow" | "nResolved">,
): number {
  const low =
    m.winRateLow ??
    (m.winRate === null ? 0 : wilsonLowerBound(m.winRate * m.nResolved, m.nResolved));
  return clamp((low - 0.4) / 0.4);
}

/** The parts of the composite score, in points (sum = score). */
export function scoreParts(m: TraderMetrics) {
  return {
    winRate: 50 * winRatePart(m),
    copy: 15 * clamp((m.copyRoiShrunk ?? 0) / 0.15),
    consistency: 12 * shrunkConsistency(m),
    pace: 8 * clamp(m.copyableBuys30d / 30) * recencyFactor(m.daysSinceTrade),
    edge: 7 * clamp((m.zSkill ?? 0) / 3),
    recovery: 5 * recoveryPart(m.recoveryWindow),
    diversification: 3 * (1 - (m.top3Share ?? 1)),
  };
}

/**
 * Weighted composite (0–100) for ranking (owner, 2026-12-04: rank by win rate): win rate
 * (sample-adjusted) 50, copy return 15, weekly consistency 12, pace 8, edge 7, recovery 5,
 * diversification 3.
 */
export function compositeScore(m: TraderMetrics): number {
  const total = Object.values(scoreParts(m)).reduce((a, b) => a + b, 0);
  return Math.round(total * 10) / 10;
}

export interface ScoreResult extends Verdict {
  score: number;
  checks: ScoreCheck[];
}

export function scoreTrader(m: TraderMetrics, cfg: ScoringConfig, stage: Stage = 3): ScoreResult {
  const checks = buildChecks(m, cfg);
  return { ...verdict(checks, cfg, stage), score: compositeScore(m), checks };
}
