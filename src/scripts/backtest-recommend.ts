/**
 * Walk-forward test of the Recommended tab and the profitable-bets rule on every stored trader.
 *
 *   npm run backtest -- [--months 12] [--equity 1000] [--drag auto|0.03] [--cache file.json]
 *
 * Read-only. --cache keeps the loaded history in a local file so a rerun doesn't read the
 * database again. See src/lib/recommend-backtest.ts for the method.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { createDb } from "@/lib/db/client";
import { traderPnlDaily, traderScores } from "@/lib/db/schema";
import { loadPositions } from "@/lib/jobs/score";
import {
  calibration,
  compareMeans,
  fitModel,
  outcomeAfter,
  snapshotAt,
  spearman,
  type Outcome,
} from "@/lib/recommend-backtest";
import {
  DEFAULT_MIN_CHANCE_UP,
  DEFAULT_MODEL,
  planTrader,
  RAW_MODEL,
  recommend,
  type ForecastModel,
  type TraderPlan,
} from "@/lib/recommend";
import type { PositionRecord } from "@/lib/scoring/metrics";
import { median } from "@/lib/scoring/stats";
import { getRiskConfig, getScoringConfig } from "@/lib/settings";

const DAY = 86_400;
const HORIZON = 30;

const { values } = parseArgs({
  options: {
    months: { type: "string", default: "12" },
    equity: { type: "string", default: "1000" },
    drag: { type: "string", default: "auto" },
    cache: { type: "string" },
    /** The Recommended tab's bar: least chance of being up after 30 days. */
    bar: { type: "string", default: String(DEFAULT_MIN_CHANCE_UP) },
  },
});

interface Data {
  loadedAt: number;
  positions: Record<string, PositionRecord[]>;
  pnl: Record<string, Array<[number, number]>>;
  /** Today's measured gap between leaders' own return and the 2-minute-late copy. */
  gaps: number[];
  risk: Awaited<ReturnType<typeof getRiskConfig>>;
  scoring: Awaited<ReturnType<typeof getScoringConfig>>;
}

async function load(): Promise<Data> {
  if (values.cache && existsSync(values.cache)) {
    return JSON.parse(readFileSync(values.cache, "utf8")) as Data;
  }
  const { db, close } = createDb(process.env.DATABASE_URL!);
  try {
    const scores = await db
      .select({ wallet: traderScores.wallet, metrics: traderScores.metrics })
      .from(traderScores);
    const wallets = scores.map((s) => s.wallet);
    const [positions, pnlRows, risk, scoring] = await Promise.all([
      loadPositions(db, wallets),
      db.select().from(traderPnlDaily),
      getRiskConfig(db),
      getScoringConfig(db),
    ]);
    const pnl: Data["pnl"] = {};
    for (const r of pnlRows) {
      (pnl[r.wallet] ??= []).push([Date.parse(r.day) / 1000, r.pnl]);
    }
    const gaps = scores
      .map((s) => s.metrics as { roi?: number | null; copyRoi?: number | null })
      .filter((m) => m.roi != null && m.copyRoi != null)
      .map((m) => m.roi! - m.copyRoi!);
    const data: Data = {
      loadedAt: Math.floor(Date.now() / 1000),
      positions: Object.fromEntries(positions),
      pnl,
      gaps,
      risk,
      scoring,
    };
    if (values.cache) writeFileSync(values.cache, JSON.stringify(data));
    return data;
  } finally {
    await close();
  }
}

/** The old weekly rule at t: ≥ 6 of 12 weeks with a bet opened, ≥ 60% of those in profit. */
function weeklyPass(positions: PositionRecord[], pnl: Array<[number, number]>, t: number) {
  const at = (x: number) => {
    let v = 0;
    for (const [ts, p] of pnl) {
      if (ts > x) break;
      v = p;
    }
    return v;
  };
  let active = 0;
  let green = 0;
  for (let k = 0; k < 12; k++) {
    const end = t - k * 7 * DAY;
    const start = end - 7 * DAY;
    const traded = positions.some(
      (p) => p.firstEntryAt !== null && p.firstEntryAt >= start && p.firstEntryAt < end,
    );
    if (!traded) continue;
    active++;
    if (at(end) - at(start) > 0) green++;
  }
  return active >= 6 && green / active >= 0.6;
}

const pct = (x: number, d = 0) => `${(x * 100).toFixed(d)}%`;
const usd = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(0)}`;
const p3 = (p: number) => (p < 0.001 ? "<0.001" : p.toFixed(3));

async function main() {
  const data = await load();
  const { risk, scoring } = data;
  const equity = Number(values.equity);
  const drag = values.drag === "auto" ? Math.max(0, median(data.gaps)) : Number(values.drag);
  const filter = {
    minUsd: risk.minLeaderUsd,
    minPrice: risk.minEntryPrice,
    maxPrice: risk.maxEntryPrice,
    skipInPlay: risk.skipInPlay,
  };
  const now = data.loadedAt;
  // Traders were picked on their last `windowDays`: outcomes ending before that are clean.
  const selectionStart = now - scoring.windowDays * DAY;
  const cutoffs = Array.from(
    { length: Number(values.months) },
    (_, k) => now - (HORIZON + 30 * k) * DAY,
  );
  const bar = Number(values.bar);

  // What was known at each cutoff and what came after: the same whatever the model.
  interface Case {
    t: number;
    wallet: string;
    clean: boolean;
    metrics: ReturnType<typeof snapshotAt>;
    out: Outcome;
    weekly: boolean;
  }
  const cases: Case[] = [];
  for (const t of cutoffs) {
    for (const [wallet, positions] of Object.entries(data.positions)) {
      cases.push({
        t,
        wallet,
        clean: t + HORIZON * DAY <= selectionStart,
        metrics: snapshotAt(positions, t, {
          filter,
          lookbackDays: scoring.copyLookbackDays,
          windowDays: scoring.windowDays,
          minBets: scoring.minCopyReplays,
          copyLossZ: scoring.copyLossZ,
          drag,
        }),
        out: outcomeAfter(positions, t, HORIZON, filter, drag),
        weekly: weeklyPass(positions, data.pnl[wallet] ?? [], t),
      });
    }
  }

  interface Row extends Case {
    plan: TraderPlan | null;
    reason: string | null;
    /** What copying them for the 30 days made, sized as the plan sizes them. */
    actual: number;
  }
  const evaluate = (cs: Case[], model: ForecastModel): Row[] =>
    cs.map((c) => {
      const { plan, reason } = planTrader(
        { wallet: c.wallet, metrics: c.metrics },
        equity,
        risk,
        scoring.copyLossZ,
        model,
      );
      return {
        ...c,
        plan,
        reason,
        actual: plan ? plan.stakeUsd * plan.fill * c.out.n * c.out.ret : 0,
      };
    });
  /** Trader-months the tab weighs: a positive forecast edge and recent bets. */
  const considered = (rs: Row[]) =>
    rs.filter((r) => r.plan && (r.reason === null || r.reason === "too_risky"));

  interface SetResult {
    t: number;
    picks: number;
    predicted: number;
    chanceUp: number;
    actual: number;
  }
  const runSet = (rs: Row[], model: ForecastModel, minChanceUp: number): SetResult => {
    const byWallet = new Map(rs.map((r) => [r.wallet, r]));
    const rec = recommend(
      rs.map((r) => ({ wallet: r.wallet, metrics: r.metrics })),
      equity,
      risk,
      scoring.copyLossZ,
      minChanceUp,
      model,
    );
    let actual = 0;
    for (const p of rec.picks) {
      const full = byWallet.get(p.wallet)!;
      const share = full.plan && full.plan.capitalUsd > 0 ? p.capitalUsd / full.plan.capitalUsd : 1;
      actual += full.actual * share;
    }
    return {
      t: rs[0]?.t ?? 0,
      picks: rec.picks.length,
      predicted: rec.expectedProfit,
      chanceUp: rec.chanceUp,
      actual,
    };
  };
  const fitRows = (rs: Row[]) =>
    considered(rs).map((r) => ({
      expected: r.plan!.expectedProfit,
      sd: r.plan!.profitSd,
      actual: r.actual,
    }));

  const log = console.log;
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  const months = (rs: { t: number }[]) => [...new Set(rs.map((r) => r.t))];

  function reportTraders(title: string, rs: Row[]) {
    const c = considered(rs);
    const cal = calibration(c.map((r) => ({ p: r.plan!.chanceUp, up: r.actual > 0 })));
    log(`### ${title}: ${cal.n} trader-months`);
    log(`  forecast    trader-months  forecast avg  actually up  95% range`);
    for (const b of cal.bins) {
      log(
        `  ${pct(b.lo).padStart(4)}–${pct(b.hi).padEnd(5)} ${String(b.n).padStart(13)}  ${pct(b.predicted).padStart(12)}  ${pct(b.observed).padStart(11)}  ${pct(b.low)}–${pct(b.high)}`,
      );
    }
    log(
      `  overall: forecast ${pct(cal.predicted)} up vs. ${pct(cal.observed)} actual (gap z = ${cal.z.toFixed(2)}, p = ${p3(cal.pValue)})`,
    );
    log(
      `  Brier score ${cal.brier.toFixed(3)} vs. ${cal.baselineBrier.toFixed(3)} for always guessing ${pct(cal.observed)} → skill ${pct(cal.skill, 1)} (above 0 = it tells traders apart)`,
    );
    const pred = c.map((r) => r.plan!.expectedProfit);
    const act = c.map((r) => r.actual);
    const s = spearman(pred, act);
    log(
      `  profit: forecast ${usd(pred.reduce((a, b) => a + b, 0))} vs. actual ${usd(act.reduce((a, b) => a + b, 0))} · rank correlation ${s.rho.toFixed(2)} (p = ${p3(s.pValue)})`,
    );
    const down = c.filter((r) => r.actual < 0).length;
    const flat = c.filter((r) => r.actual === 0).length;
    log(`  outcomes: ${c.length - down - flat} up, ${flat} flat (no bets), ${down} down`);
    const picked = c.filter((r) => r.plan!.chanceUp >= bar);
    const left = c.filter((r) => r.plan!.chanceUp < bar);
    const cm = compareMeans(
      picked.map((r) => r.actual),
      left.map((r) => r.actual),
    );
    const upShare = (xs: Row[]) =>
      pct(xs.filter((r) => r.actual > 0).length / Math.max(1, xs.length));
    log(
      `  at the ${pct(bar)} bar: kept ${cm.nA} (avg ${usd(cm.meanA)}, up ${upShare(picked)}) vs. left out ${cm.nB} (avg ${usd(cm.meanB)}, up ${upShare(left)}) · p = ${p3(cm.pValue)}\n`,
    );
  }

  function reportSets(title: string, sets: SetResult[]) {
    const active = sets.filter((s) => s.picks > 0);
    log(
      `  ${title.padEnd(34)} avg ${(sets.reduce((a, s) => a + s.picks, 0) / Math.max(1, sets.length)).toFixed(1)} traders · forecast ${usd(sets.reduce((a, s) => a + s.predicted, 0))} · actual ${usd(sets.reduce((a, s) => a + s.actual, 0))} · up ${active.filter((s) => s.actual > 0).length} of ${active.length} months (forecast ${pct(active.reduce((a, s) => a + s.chanceUp, 0) / Math.max(1, active.length))})`,
    );
  }

  const cleanCases = cases.filter((c) => c.clean);
  const cleanMonths = months(cleanCases);
  log(`# Recommended tab backtest`);
  log(
    `${Object.keys(data.positions).length} traders · ${cutoffs.length} monthly cutoffs ${day(cutoffs.at(-1)!)} → ${day(cutoffs[0])} · ` +
      `equity $${equity} · copy drag ${pct(drag, 1)} per $ (median own-vs-copy gap of ${data.gaps.length} traders today)`,
  );
  log(
    `Clean months: the 30 days after the cutoff end before ${day(selectionStart)}, when today's traders were picked (${cleanMonths.length} months). ` +
      `Later months favour today's traders and are shown for reference only.\n`,
  );

  // 1. The raw formula.
  log(`## 1. Raw formula (no corrections)`);
  const raw = evaluate(cleanCases, RAW_MODEL);
  reportTraders("Clean months", raw);

  // 2. Corrections, checked leave-one-month-out: each month is forecast by a model fitted on
  //    the other clean months only.
  log(`## 2. Calibrated, tested out of sample (leave one month out)`);
  const cvRows: Row[] = [];
  const cvSets: SetResult[] = [];
  const rawSets: SetResult[] = [];
  for (const m of cleanMonths) {
    const train = raw.filter((r) => r.t !== m);
    const fit = fitModel(fitRows(train));
    const test = evaluate(
      cleanCases.filter((c) => c.t === m),
      fit,
    );
    cvRows.push(...test);
    cvSets.push(runSet(test, fit, bar));
    rawSets.push(
      runSet(
        raw.filter((r) => r.t === m),
        RAW_MODEL,
        bar,
      ),
    );
  }
  reportTraders("Clean months, each forecast by a model that never saw it", cvRows);
  log(`Following each month's recommended set (${pct(bar)} bar):`);
  reportSets("raw formula", rawSets);
  reportSets("calibrated (out of sample)", cvSets);
  log("");

  // 3. The model to ship: fitted on every clean month.
  const fit = fitModel(fitRows(raw));
  log(`## 3. Fitted on all clean months (the numbers to ship)`);
  log(
    `  edgeKeep = ${fit.edgeKeep.toFixed(3)} (share of past edge that lasted) · sdScale = ${fit.sdScale.toFixed(3)} (k = ${fit.k.toFixed(2)})`,
  );
  log(
    `  shipped now in src/lib/recommend.ts: edgeKeep ${DEFAULT_MODEL.edgeKeep}, sdScale ${DEFAULT_MODEL.sdScale}\n`,
  );

  // 4. Screening rules, clean months.
  log(`## 4. Screening rules (clean months, next-30-day return per $ copied)`);
  const judged = raw.filter(
    (r) => (r.metrics.finishedBets ?? 0) >= scoring.minResolved && r.out.n > 0,
  );
  const rule = (pass: (r: Row) => boolean, name: string) => {
    const a = judged.filter(pass);
    const b = judged.filter((r) => !pass(r));
    const c = compareMeans(
      a.map((r) => r.out.ret),
      b.map((r) => r.out.ret),
    );
    const up = (xs: Row[]) => pct(xs.filter((r) => r.out.ret > 0).length / Math.max(1, xs.length));
    log(
      `  ${name.padEnd(26)} pass ${String(c.nA).padStart(3)} → ${pct(c.meanA, 1).padStart(6)} (up ${up(a)}) · fail ${String(c.nB).padStart(3)} → ${pct(c.meanB, 1).padStart(6)} (up ${up(b)}) · difference p = ${p3(c.pValue)}`,
    );
  };
  rule(
    (r) => (r.metrics.profitableBetsPct ?? 0) >= scoring.minProfitableBetsPct,
    `≥ ${pct(scoring.minProfitableBetsPct)} profitable bets`,
  );
  rule((r) => r.weekly, "old weekly rule");
  const persist = spearman(
    judged.map((r) => r.metrics.profitableBetsPct ?? 0),
    judged.map((r) => r.out.ret),
  );
  log(
    `  profitable-bets share vs. next month's return: rank correlation ${persist.rho.toFixed(2)} (p = ${p3(persist.pValue)})\n`,
  );

  // 5. For reference: every month with the shipped model (recent months are in-sample).
  log(`## 5. Every month with the shipped model (recent months favour today's traders)`);
  for (const m of months(cases).sort((a, b) => b - a)) {
    const rs = evaluate(
      cases.filter((c) => c.t === m),
      DEFAULT_MODEL,
    );
    const s = runSet(rs, DEFAULT_MODEL, bar);
    log(
      `  ${day(m)}${rs[0]?.clean ? " clean" : "      "}  ${String(s.picks).padStart(2)} traders  forecast ${usd(s.predicted).padStart(6)} (${pct(s.chanceUp)} up)  actual ${usd(s.actual).padStart(6)}`,
    );
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
