/**
 * The Recommended tab's forward log (owner, 2026-12-09). A backtest can be tuned until it
 * looks good; the future can't. So once a week the daily run saves the tab's forecast (who,
 * at what weight, expected profit and its range) and, after the 30 days plus a week for late
 * bets to settle, grades it against what those traders' bets really returned, measured the
 * same way as `npm run backtest` (src/lib/recommend-backtest.ts `outcomeAfter`).
 *
 * The verdict uses only forecasts whose 30 days don't overlap (weekly forecasts share most
 * of their days, so they aren't independent evidence). Two checks, each on what the tab
 * actually claims rather than on a bell curve (months are heavy-tailed):
 *   - chance up: if each forecast's chance pᵢ is honest, the count of months up has mean
 *     Σpᵢ and variance Σpᵢ(1 − pᵢ), so z = (up − Σpᵢ) ÷ √Σpᵢ(1 − pᵢ) is about standard
 *     normal. Too low = too optimistic, too high = too cautious.
 *   - range: 8 months in 10 should end between the bad and good month, so the count inside
 *     is Binomial(n, 0.8): z = (inside − 0.8n) ÷ √(0.16n). Too low = the range is too narrow.
 * With two checks, each uses |z| > 2.24 (2.5% two-sided, Bonferroni) for a 5% false alarm.
 *
 * This file is pure apart from `currentRecommendation` (database reads, no API calls); the
 * job that writes and grades the log is src/lib/jobs/forward.ts.
 */
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";

import type { RiskConfig } from "@/lib/copy/config";
import { ensureDefaultAccount, loadAccountState } from "@/lib/copy/account";
import type { Db } from "@/lib/db/client";
import {
  follows,
  traderScores,
  traders,
  type ForecastPick,
  type ForecastPickResult,
  type forecastLog,
} from "@/lib/db/schema";
import { outcomeAfter } from "@/lib/recommend-backtest";
import { recommend, type Candidate } from "@/lib/recommend";
import type { CopyFilter, PositionRecord, TraderMetrics } from "@/lib/scoring/metrics";
import { getRiskConfig, getScoringConfig } from "@/lib/settings";

const DAY_MS = 86_400_000;
/** A new forecast is logged once this many days have passed since the last one. */
export const LOG_EVERY_DAYS = 7;
/** The forecast's horizon, as on the tab. */
export const HORIZON_DAYS = 30;
/** Days after the horizon before grading, so bets opened near its end have mostly settled. */
export const GRADE_AFTER_DAYS = 7;
/** Independent forecasts needed before a verdict (fewer is too little evidence). */
export const MIN_FOR_VERDICT = 6;

export type ForecastLogRow = typeof forecastLog.$inferSelect;

/** Traders the Recommended tab chooses from: Discover plus every follow (paused too). */
export async function loadCandidates(db: Db): Promise<Candidate[]> {
  const rows = await db
    .select({ wallet: traders.wallet, metrics: traderScores.metrics })
    .from(traders)
    .leftJoin(traderScores, eq(traderScores.wallet, traders.wallet))
    .leftJoin(follows, eq(follows.wallet, traders.wallet))
    .where(
      or(and(isNotNull(traders.surfacedAt), isNull(follows.wallet)), isNotNull(follows.wallet)),
    );
  return rows.map((r) => ({
    wallet: r.wallet,
    metrics: (r.metrics ?? null) as Partial<TraderMetrics> | null,
  }));
}

/** The engine's copy filter: which of a leader's bets a copy would take. */
export function copyFilterOf(risk: RiskConfig): CopyFilter {
  return {
    minUsd: risk.minLeaderUsd,
    minPrice: risk.minEntryPrice,
    maxPrice: risk.maxEntryPrice,
    skipInPlay: risk.skipInPlay,
  };
}

/** What the Recommended tab shows right now (the page and the log both use this). */
export async function currentRecommendation(db: Db) {
  const account = await ensureDefaultAccount(db);
  const [state, risk, scoring, candidates] = await Promise.all([
    loadAccountState(db, account.id),
    getRiskConfig(db),
    getScoringConfig(db),
    loadCandidates(db),
  ]);
  return {
    rec: recommend(candidates, state.equity, risk, scoring.copyLossZ),
    copyFilter: copyFilterOf(risk),
  };
}

/** Each logged pick's 30 days at its logged weight and stake (as the backtest measures it). */
export function gradePicks(
  picks: ForecastPick[],
  positions: Map<string, { source: ForecastPickResult["source"]; list: PositionRecord[] }>,
  madeAt: Date,
  filter: CopyFilter,
  drag: number,
): { results: ForecastPickResult[]; actualProfit: number } {
  const t = madeAt.getTime() / 1000;
  const results = picks.map((p): ForecastPickResult => {
    const found = positions.get(p.wallet);
    if (!found || found.source === "missing") {
      return { wallet: p.wallet, bets: 0, ret: 0, open: 0, profit: 0, source: "missing" };
    }
    const o = outcomeAfter(found.list, t, HORIZON_DAYS, filter, drag);
    return {
      wallet: p.wallet,
      bets: o.n,
      ret: o.ret,
      open: o.open,
      profit: p.weight * p.stakeUsd * o.n * o.ret,
      source: found.source,
    };
  });
  return { results, actualProfit: results.reduce((a, r) => a + r.profit, 0) };
}

/** Graded forecasts whose 30-day windows don't overlap, earliest first (greedy). */
export function nonOverlapping<T extends { madeAt: Date; dueAt: Date }>(rows: T[]): T[] {
  const out: T[] = [];
  for (const r of [...rows].sort((a, b) => a.madeAt.getTime() - b.madeAt.getTime())) {
    const last = out.at(-1);
    if (!last || r.madeAt.getTime() >= last.dueAt.getTime()) out.push(r);
  }
  return out;
}

export type Verdict =
  "waiting" | "too_early" | "on_track" | "too_optimistic" | "too_cautious" | "too_narrow";

/** |z| beyond this fails a check: 2.5% two-sided each, 5% for both together (Bonferroni). */
export const VERDICT_Z = 2.24;

export interface ForwardSummary {
  logged: number;
  graded: number;
  /** When the oldest waiting forecast is graded. */
  nextGradeAt: Date | null;
  /** Over every graded forecast. */
  forecastTotal: number;
  actualTotal: number;
  up: number;
  /** How many were expected up (Σ chance up). */
  expectedUp: number;
  /** Ended below the bad month / above the good month (each about 1 in 10 if honest). */
  below: number;
  above: number;
  /** The verdict's evidence: non-overlapping forecasts only. */
  independent: number;
  /** Months up vs. expected, in standard deviations (independent forecasts). */
  upZ: number;
  /** Months inside the range vs. 8 in 10, in standard deviations (independent forecasts). */
  rangeZ: number;
  verdict: Verdict;
}

export const gradeDueAt = (r: { dueAt: Date }) =>
  new Date(r.dueAt.getTime() + GRADE_AFTER_DAYS * DAY_MS);

export function summarize(rows: ForecastLogRow[]): ForwardSummary {
  const graded = rows.filter(
    (r): r is ForecastLogRow & { actualProfit: number } =>
      r.gradedAt != null && r.actualProfit != null,
  );
  const waiting = rows.filter((r) => r.gradedAt == null);
  const isUp = (r: { actualProfit: number }) => r.actualProfit > 0;
  const outside = (r: { actualProfit: number; badMonth: number; goodMonth: number }) =>
    r.actualProfit < r.badMonth || r.actualProfit > r.goodMonth;

  const independent = nonOverlapping(graded);
  const n = independent.length;
  const ups = independent.filter(isUp).length;
  const pSum = independent.reduce((a, r) => a + r.chanceUp, 0);
  const pVar = independent.reduce((a, r) => a + r.chanceUp * (1 - r.chanceUp), 0);
  const upZ = pVar > 0 ? (ups - pSum) / Math.sqrt(pVar) : 0;
  const inside = n - independent.filter(outside).length;
  const rangeZ = n ? (inside - 0.8 * n) / Math.sqrt(0.16 * n) : 0;

  const verdict: Verdict =
    graded.length === 0
      ? "waiting"
      : n < MIN_FOR_VERDICT
        ? "too_early"
        : upZ < -VERDICT_Z
          ? "too_optimistic"
          : rangeZ < -VERDICT_Z
            ? "too_narrow"
            : upZ > VERDICT_Z
              ? "too_cautious"
              : "on_track";
  const next = waiting.map(gradeDueAt).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
  return {
    logged: rows.length,
    graded: graded.length,
    nextGradeAt: next,
    forecastTotal: graded.reduce((a, r) => a + r.expectedProfit, 0),
    actualTotal: graded.reduce((a, r) => a + r.actualProfit, 0),
    up: graded.filter(isUp).length,
    expectedUp: graded.reduce((a, r) => a + r.chanceUp, 0),
    below: graded.filter((r) => r.actualProfit < r.badMonth).length,
    above: graded.filter((r) => r.actualProfit > r.goodMonth).length,
    independent: n,
    upZ,
    rangeZ,
    verdict,
  };
}
