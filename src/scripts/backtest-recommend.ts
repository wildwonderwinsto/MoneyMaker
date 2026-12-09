/**
 * Walk-forward test of the Recommended tab and the profitable-bets rule on every stored trader.
 *
 *   npm run backtest -- [--months 24] [--equity 1000] [--drag auto|0.03] [--cache file.json]
 *
 * Read-only. --cache keeps the loaded history in a local file so a rerun doesn't read the
 * database again. See src/lib/recommend-backtest.ts for the method and src/lib/recommend.ts
 * for the model whose corrections this fits.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { createDb } from "@/lib/db/client";
import { traderPnlDaily, traderScores } from "@/lib/db/schema";
import { loadPositions } from "@/lib/jobs/score";
import { kellyWeights, SMALL_GROUP } from "@/lib/allocate";
import {
  DEFAULT_MODEL,
  recommend,
  stakePerBet,
  unitPlans,
  type Candidate,
  type ForecastModel,
} from "@/lib/recommend";
import {
  calibration,
  compareMeans,
  fitCorrelation,
  fitCorrelationDetail,
  fitModel,
  fitProbit,
  quantile,
  outcomeAfter,
  peakCapital,
  betIntervals,
  snapshotAt,
  spearman,
  type Outcome,
} from "@/lib/recommend-backtest";
import type { PositionRecord } from "@/lib/scoring/metrics";
import { median, normalCdf } from "@/lib/scoring/stats";
import { getRiskConfig, getScoringConfig } from "@/lib/settings";

const DAY = 86_400;
const HORIZON = 30;

const { values } = parseArgs({
  options: {
    months: { type: "string", default: "24" },
    equity: { type: "string", default: "1000" },
    drag: { type: "string", default: "auto" },
    cache: { type: "string" },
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
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const sd = (xs: number[]) => {
  const m = mean(xs);
  return xs.length > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)) : 0;
};

/** One-sided sign test: P(at least k of n better by chance). */
function signTest(k: number, n: number): number {
  let p = 0;
  let c = 1;
  for (let i = 0; i <= n; i++) {
    if (i >= k) p += c / 2 ** n;
    c = (c * (n - i)) / (i + 1);
  }
  return p;
}

interface Month {
  t: number;
  clean: boolean;
  cands: Candidate[];
  /** What following each trader at weight 1 made over the 30 days. */
  unit: Map<string, number>;
  out: Map<string, Outcome>;
  /** When each wallet's copyable bets in the 30 days held money. */
  intervals: Map<string, Array<[number, number]>>;
  weekly: Map<string, boolean>;
}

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
  const Z = scoring.copyLossZ;
  const now = data.loadedAt;
  // Traders were picked on their last `windowDays`: outcomes ending before that are clean.
  const selectionStart = now - scoring.windowDays * DAY;
  const base: ForecastModel = {
    ...DEFAULT_MODEL,
    copyDrag: drag,
    edgeKeep: 1,
    sdScale: 1,
    correlation: 0,
    capitalScale: 1,
  };

  // ------------------------------------------------------------ what was known, what came
  const months: Month[] = [];
  for (let k = 0; k < Number(values.months); k++) {
    const t = now - (HORIZON + 30 * k) * DAY;
    const m: Month = {
      t,
      clean: t + HORIZON * DAY <= selectionStart,
      cands: [],
      unit: new Map(),
      out: new Map(),
      intervals: new Map(),
      weekly: new Map(),
    };
    for (const [wallet, positions] of Object.entries(data.positions)) {
      const metrics = snapshotAt(positions, t, {
        filter,
        lookbackDays: scoring.copyLookbackDays,
        windowDays: scoring.windowDays,
        minBets: scoring.minCopyReplays,
        copyLossZ: Z,
        drag,
      });
      m.cands.push({ wallet, metrics });
      m.out.set(wallet, outcomeAfter(positions, t, HORIZON, filter, drag));
      m.intervals.set(wallet, betIntervals(positions, t, HORIZON, filter, now));
      m.weekly.set(wallet, weeklyPass(positions, data.pnl[wallet] ?? [], t));
    }
    const { stake, plans } = unitPlans(m.cands, equity, risk, Z, base);
    for (const p of plans) {
      const o = m.out.get(p.c.wallet)!;
      m.unit.set(p.c.wallet, stake * o.n * o.ret);
    }
    if (plans.length >= SMALL_GROUP) months.push(m);
  }
  const clean = months.filter((m) => m.clean);

  /** Each trader-month's uncorrected forecast at weight 1 and what it made. */
  const unitRows = (ms: Month[]) =>
    ms.flatMap((m) =>
      unitPlans(m.cands, equity, risk, Z, base).plans.map((p) => ({
        t: m.t,
        wallet: p.c.wallet,
        expected: p.item.expected,
        sd: Math.sqrt(p.item.variance),
        actual: m.unit.get(p.c.wallet) ?? 0,
        edge: p.edge,
        ret: m.out.get(p.c.wallet)!.ret,
      })),
    );
  /** Follow the recommendation for the month: forecast, spread, what it made. */
  /**
   * The share of a month's bets the cash could really fund at these weights: if copying them
   * would at some moment have tied up more than the account, the bets past that point are
   * skipped (the engine is cash-first), which this scales in proportionally.
   */
  const stakeOf = stakePerBet(equity, risk);
  const funded = (m: Month, weights: Map<string, number>) => {
    const peak = peakCapital(m.intervals, weights, stakeOf);
    return peak > equity ? equity / peak : 1;
  };
  const follow = (m: Month, model: ForecastModel) => {
    const rec = recommend(m.cands, equity, risk, Z, model);
    const share = funded(m, new Map(rec.picks.map((p) => [p.wallet, p.weight])));
    const actual =
      share * rec.picks.reduce((a, p) => a + p.weight * (m.unit.get(p.wallet) ?? 0), 0);
    return { rec, actual, share };
  };
  /**
   * Every correction, from these months only: edgeKeep and sdScale from the trader-months
   * (the share of edge that lasted; the spread that makes their chance of being up right),
   * a trader's bad month (the 90th percentile of how far below forecast they fell), then
   * the correlation that makes the followed sets' misses one spread on average, and the
   * set's chance-up scale, bad and good months, from the sets' own months.
   */
  const fitOn = (ms: Month[]): ForecastModel => {
    const rows = unitRows(ms).filter((r) => r.expected > 0);
    // Trader-months are the large sample (hundreds): the share of edge that lasted and the
    // spread that makes each trader's chance of being up right. (Fitting the share on the
    // followed sets instead, only ~18 months with one +$1,490 outlier, overstated every
    // trader's forecast 4x out of sample: tried and rejected 2026-12-09.)
    const { edgeKeep, sdScale } = fitModel(rows);
    const sets = (mo: ForecastModel) =>
      ms.map((m) => follow(m, mo)).filter((r) => r.rec.picks.length > 0 && r.rec.profitSd > 0);
    // capitalScale: how much more money the followed sets really tied up at their busiest
    // moment than estimated (median over months). The sets change with it: settle in rounds.
    let capitalScale = 1;
    for (let i = 0; i < 3; i++) {
      const trial: ForecastModel = { ...base, edgeKeep, sdScale, capitalScale };
      const ratios = ms.flatMap((m) => {
        const rec = recommend(m.cands, equity, risk, Z, trial);
        if (!rec.picks.length || rec.capitalUsd <= 0) return [];
        const peak = peakCapital(
          m.intervals,
          new Map(rec.picks.map((p) => [p.wallet, p.weight])),
          stakeOf,
        );
        // The estimate already includes capitalScale: undo it to compare with the raw one.
        return [(peak * capitalScale) / rec.capitalUsd];
      });
      capitalScale = ratios.length ? Math.max(1, median(ratios)) : 1;
    }
    let model: ForecastModel = {
      ...base,
      edgeKeep,
      sdScale,
      capitalScale,
      traderBadZ: Math.max(
        0,
        quantile(
          rows.map((r) => (edgeKeep * r.expected - r.actual) / (sdScale * r.sd)),
          0.9,
        ),
      ),
    };
    model = {
      ...model,
      correlation: fitCorrelation(
        sets(model).map((r) => ({
          miss: r.actual - r.rec.expectedProfit,
          sds: r.rec.picks.map((p) => p.profitSd),
        })),
      ),
    };
    const z = sets(model).map((r) => ({
      z: (r.actual - r.rec.expectedProfit) / r.rec.profitSd,
      x: r.rec.expectedProfit / r.rec.profitSd,
      up: r.actual > 0,
    }));
    return {
      ...model,
      setUpK: fitProbit(z, 10),
      setBadZ: Math.max(
        0,
        quantile(
          z.map((r) => -r.z),
          0.9,
        ),
      ),
      setGoodZ: Math.max(
        0,
        quantile(
          z.map((r) => r.z),
          0.9,
        ),
      ),
    };
  };
  /** Weights → what they made, after the per-trader limit, 5× and the money. */
  const madeWith = (m: Month, weights: Map<string, number>) => {
    const { plans } = unitPlans(m.cands, equity, risk, Z, base);
    let w = plans.map((p) => Math.min(weights.get(p.c.wallet) ?? 0, p.item.maxWeight));
    const used = w.reduce((a, wi, i) => a + wi * plans[i].item.capital, 0);
    if (used > equity) w = w.map((wi) => (wi * equity) / used);
    const share = funded(m, new Map(plans.map((p, i) => [p.c.wallet, w[i]])));
    return share * plans.reduce((a, p, i) => a + w[i] * (m.unit.get(p.c.wallet) ?? 0), 0);
  };
  /** Baseline: everyone with a positive measured edge at the normal stake. */
  const everyone = (m: Month) =>
    madeWith(
      m,
      new Map(
        unitPlans(m.cands, equity, risk, Z, base)
          .plans.filter((p) => p.e.mean > 0 && p.bets > 0)
          .map((p) => [p.c.wallet, 1]),
      ),
    );
  /** Alternative: half-Kelly on the pooled edges, on the honest (spread-widened) risk. */
  const halfKelly = (m: Month, model: ForecastModel) => {
    const { plans } = unitPlans(m.cands, equity, risk, Z, model);
    const w = kellyWeights(
      // Correlated traders: each one's risk counts (1 + ρ(n − 1)) times over.
      plans.map((p) => ({
        ...p.item,
        variance: p.item.variance * (1 + model.correlation * (plans.length - 1)),
      })),
      equity,
      0.5,
    );
    return madeWith(m, new Map(plans.map((p, i) => [p.c.wallet, w[i]])));
  };

  const log = console.log;
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  log(`# Recommended tab backtest`);
  log(
    `${Object.keys(data.positions).length} traders · ${months.length} monthly cutoffs with ≥ ${SMALL_GROUP} measurable traders (${clean.length} clean) · ` +
      `equity $${equity} · copy drag ${pct(drag, 1)} per $ (median own-vs-copy gap of ${data.gaps.length} traders today)`,
  );
  log(
    `Clean: the 30 days after the cutoff end before ${day(selectionStart)}, when today's traders were picked. ` +
      `Every number below is out of sample: each month is forecast with corrections fitted on the other clean months only.\n`,
  );

  // ------------------------------------------------- 1. leave-one-month-out, clean months
  const cv = clean.map((m) => {
    const model = fitOn(clean.filter((o) => o.t !== m.t));
    const { rec, actual, share } = follow(m, model);
    return { m, rec, actual, share, base: everyone(m), kelly: halfKelly(m, model) };
  });

  log(`## 1. Following the recommendation each month (out of sample)`);
  const line = (name: string, xs: number[]) => {
    const g = xs.reduce((a, x) => a + Math.log(Math.max(1e-9, 1 + x / equity)), 0);
    log(
      `  ${name.padEnd(34)} total ${usd(xs.reduce((a, b) => a + b, 0)).padStart(7)} · avg ${usd(mean(xs)).padStart(5)}/mo · ` +
        `sd $${sd(xs).toFixed(0).padStart(4)} · Sharpe ${(mean(xs) / Math.max(1e-9, sd(xs))).toFixed(2)} · ` +
        `up ${xs.filter((x) => x > 0).length}/${xs.length} · worst ${usd(Math.min(...xs))} · log-growth ${g.toFixed(2)}`,
    );
  };
  line(
    "recommended (Bayes + risk parity)",
    cv.map((c) => c.actual),
  );
  line(
    "everyone with an edge, 1x each",
    cv.map((c) => c.base),
  );
  line(
    "half-Kelly on the same edges",
    cv.map((c) => c.kelly),
  );
  log(
    `  cash check: the recommended sets could fund ${pct(mean(cv.filter((c) => c.rec.picks.length).map((c) => c.share)))} of their bets on average (worst month ${pct(Math.min(...cv.filter((c) => c.rec.picks.length).map((c) => c.share)))}); results above are scaled to that`,
  );
  for (const [name, other] of [
    ["everyone", cv.map((c) => c.base)],
    ["half-Kelly", cv.map((c) => c.kelly)],
  ] as const) {
    const diff = cv.map((c, i) => c.actual - other[i]);
    const better = diff.filter((x) => x > 0).length;
    log(
      `  recommended vs. ${name}: ${usd(mean(diff))}/mo (paired t = ${(mean(diff) / Math.max(1e-9, sd(diff) / Math.sqrt(diff.length))).toFixed(2)}), ` +
        `better in ${better} of ${diff.length} months (sign test p = ${p3(signTest(better, diff.length))})`,
    );
  }
  log(`  month       traders  forecast (chance up)   1-in-10 bad … good        actual  everyone`);
  for (const c of cv) {
    const r = c.rec;
    const mark = !r.picks.length
      ? " "
      : c.actual < r.badMonth
        ? "↓"
        : c.actual > r.goodMonth
          ? "↑"
          : " ";
    log(
      `  ${day(c.m.t)}  ${String(r.picks.length).padStart(5)}   ${usd(r.expectedProfit).padStart(6)} (${pct(r.chanceUp).padStart(3)})   ${usd(r.badMonth).padStart(6)} … ${usd(r.goodMonth).padEnd(7)} ${mark} ${usd(c.actual).padStart(6)}  ${usd(c.base).padStart(6)}`,
    );
  }
  const active = cv.filter((c) => c.rec.picks.length > 0);
  const setCal = calibration(active.map((c) => ({ p: c.rec.chanceUp, up: c.actual > 0 })));
  log(
    `  forecast profit ${usd(active.reduce((a, c) => a + c.rec.expectedProfit, 0))} in total, made ${usd(active.reduce((a, c) => a + c.actual, 0))}; median month forecast ${usd(median(active.map((c) => c.rec.expectedProfit)))}, made ${usd(median(active.map((c) => c.actual)))}`,
  );
  const below = active.filter((c) => c.actual < c.rec.badMonth).length;
  const above = active.filter((c) => c.actual > c.rec.goodMonth).length;
  log(
    `  forecast honesty, ${active.length} months: forecast ${pct(setCal.predicted)} of months up, ${pct(setCal.observed)} were (p = ${p3(setCal.pValue)}) · ` +
      `below the bad month ${below} (${pct(below / Math.max(1, active.length))}, 10% ideal) · above the good month ${above} (${pct(above / Math.max(1, active.length))}, 10% ideal)\n`,
  );

  // --------------------------------------------- 2. per trader, out of sample
  log(`## 2. Per trader (out of sample)`);
  const traderRows = clean.flatMap((m) => {
    const model = fitOn(clean.filter((o) => o.t !== m.t));
    return unitRows([m]).map((r) => ({
      ...r,
      p: normalCdf((model.edgeKeep * r.expected) / Math.max(1e-9, model.sdScale * r.sd)),
      bad: model.edgeKeep * r.expected - model.traderBadZ * model.sdScale * r.sd,
      forecast: model.edgeKeep * r.expected,
    }));
  });
  const cal = calibration(
    traderRows.filter((r) => r.expected !== 0).map((r) => ({ p: r.p, up: r.actual > 0 })),
  );
  log(`  chance up after 30 days    trader-months  forecast  actually up  95% range`);
  for (const b of cal.bins) {
    log(
      `  ${pct(b.lo).padStart(4)}–${pct(b.hi).padEnd(5)}            ${String(b.n).padStart(13)}  ${pct(b.predicted).padStart(8)}  ${pct(b.observed).padStart(11)}  ${pct(b.low)}–${pct(b.high)}`,
    );
  }
  log(
    `  overall forecast ${pct(cal.predicted)} vs. ${pct(cal.observed)} actual (p = ${p3(cal.pValue)}) · Brier skill ${pct(cal.skill, 1)} (above 0 = beats guessing the average)`,
  );
  const picked = traderRows.filter((r) => r.expected > 0);
  log(
    `  forecast profit of trader-months with an edge (weight 1): ${usd(picked.reduce((a, r) => a + r.forecast, 0))} · made ${usd(picked.reduce((a, r) => a + r.actual, 0))}`,
  );
  const fell = picked.filter((r) => r.actual < r.bad).length;
  log(
    `  below their bad month: ${fell} of ${picked.length} trader-months with an edge (${pct(fell / Math.max(1, picked.length))}, 10% ideal)`,
  );
  const ic = spearman(
    traderRows.map((r) => r.edge),
    traderRows.map((r) => r.ret),
  );
  log(
    `  pooled edge vs. next month's return per $: rank correlation ${ic.rho.toFixed(3)} (p = ${p3(ic.pValue)}, n = ${ic.n})\n`,
  );

  // ----------------------------------------------- 3. the numbers to ship
  const shipped = fitOn(clean);
  const corr = fitCorrelationDetail(
    clean
      .map((m) => follow(m, shipped))
      .filter((r) => r.rec.picks.length > 0)
      .map((r) => ({
        miss: r.actual - r.rec.expectedProfit,
        sds: r.rec.picks.map((p) => p.profitSd),
      })),
  );
  log(`## 3. Fitted on every clean month (src/lib/recommend.ts DEFAULT_MODEL)`);
  if (corr.short > 1) {
    log(
      `  note: even fully correlated, the sets' misses ran ${corr.short.toFixed(2)}x their spread (months are heavy-tailed), so ranges are fitted to real months (setBadZ, setGoodZ), not read off a normal curve`,
    );
  }
  const fmt = (m: ForecastModel) =>
    `copyDrag ${m.copyDrag.toFixed(3)} · edgeKeep ${m.edgeKeep.toFixed(2)} · sdScale ${m.sdScale.toFixed(2)} · traderBadZ ${m.traderBadZ.toFixed(2)} · ` +
    `correlation ${m.correlation.toFixed(2)} · setUpK ${m.setUpK.toFixed(2)} · setBadZ ${m.setBadZ.toFixed(2)} · setGoodZ ${m.setGoodZ.toFixed(2)} · capitalScale ${m.capitalScale.toFixed(2)}`;
  log(`  fitted:      ${fmt(shipped)}`);
  log(`  shipped now: ${fmt(DEFAULT_MODEL)}\n`);

  // ----------------------------------------------- 4. screening rules, clean months
  log(`## 4. Screening rules (clean months, next-30-day return per $ copied)`);
  const judged = clean.flatMap((m) =>
    m.cands
      .filter(
        (c) => (c.metrics?.finishedBets ?? 0) >= scoring.minResolved && m.out.get(c.wallet)!.n > 0,
      )
      .map((c) => ({
        ret: m.out.get(c.wallet)!.ret,
        share: c.metrics?.profitableBetsPct ?? 0,
        weekly: m.weekly.get(c.wallet) ?? false,
      })),
  );
  const rule = (pass: (r: (typeof judged)[number]) => boolean, name: string) => {
    const a = judged.filter(pass);
    const b = judged.filter((r) => !pass(r));
    const c = compareMeans(
      a.map((r) => r.ret),
      b.map((r) => r.ret),
    );
    const up = (xs: typeof judged) =>
      pct(xs.filter((r) => r.ret > 0).length / Math.max(1, xs.length));
    log(
      `  ${name.padEnd(26)} pass ${String(c.nA).padStart(3)} → ${pct(c.meanA, 1).padStart(6)} (up ${up(a)}) · fail ${String(c.nB).padStart(3)} → ${pct(c.meanB, 1).padStart(6)} (up ${up(b)}) · p = ${p3(c.pValue)}`,
    );
  };
  rule(
    (r) => r.share >= scoring.minProfitableBetsPct,
    `≥ ${pct(scoring.minProfitableBetsPct)} profitable bets`,
  );
  rule((r) => r.weekly, "old weekly rule");
  log("");

  // ----------------------------------------------- 5. every month, shipped model
  log(`## 5. Every month with the shipped model (recent months favour today's traders)`);
  for (const m of months) {
    const { rec, actual } = follow(m, DEFAULT_MODEL);
    log(
      `  ${day(m.t)}${m.clean ? " clean" : "      "}  ${String(rec.picks.length).padStart(2)} traders  forecast ${usd(rec.expectedProfit).padStart(6)} (${pct(rec.chanceUp)} up, 1 in 10: ${usd(rec.badMonth)} … ${usd(rec.goodMonth)})  actual ${usd(actual).padStart(6)}`,
    );
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
