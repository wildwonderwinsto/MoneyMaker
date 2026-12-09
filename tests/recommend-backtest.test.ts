/** The Recommended tab's walk-forward test (src/lib/recommend-backtest.ts). */
import { describe, expect, it } from "vitest";

import {
  calibration,
  compareMeans,
  fitCorrelationDetail,
  fitModel,
  fitProbit,
  quantile,
  outcomeAfter,
  snapshotAt,
  spearman,
} from "@/lib/recommend-backtest";
import type { PositionRecord } from "@/lib/scoring/metrics";
import { normalCdf, seededRandom } from "@/lib/scoring/stats";

const DAY = 86_400;
const T = 1_780_000_000;
const filter = { minUsd: 1, minPrice: 0.03, maxPrice: 0.92, skipInPlay: true };
const opts = {
  filter,
  lookbackDays: 60,
  windowDays: 90,
  minBets: 3,
  copyLossZ: 2,
  drag: 0,
};

/** A $50 bet at 50¢ opened `daysBefore` T, settled `settledDaysBefore` T (negative = after). */
function bet(
  id: string,
  daysBefore: number,
  pnl: number,
  settledDaysBefore: number | null = daysBefore - 1,
): PositionRecord {
  const settled = settledDaysBefore === null ? null : T - settledDaysBefore * DAY;
  return {
    conditionId: id,
    tokenId: id,
    eventId: id,
    category: "sports",
    avgPrice: 0.5,
    sharesBought: 100,
    realizedPnl: settled === null ? 0 : pnl,
    unrealizedPnl: settled === null ? pnl : 0,
    closed: settled !== null,
    won: settled === null ? null : pnl > 0,
    firstEntryAt: T - daysBefore * DAY,
    lastActivityAt: settled,
    resolvedAt: settled,
  };
}

describe("snapshotAt (no look-ahead)", () => {
  it("uses only bets opened and settled before the cutoff", () => {
    const known = [bet("a", 10, 50), bet("b", 9, -50), bet("c", 8, 50)];
    const later = [
      bet("settles-after", 5, -50, -3), // opened before T, result came after
      bet("opened-after", -2, 500, -5),
      bet("still-open", 4, -50, null),
    ];
    const snap = snapshotAt([...known, ...later], T, opts);
    // +50, −50, +50 on $50 each → mean return (1 − 1 + 1) / 3.
    expect(snap.copyRoi).toBeCloseTo(1 / 3);
    expect(snap.finishedBets).toBe(3);
    expect(snap.profitableBets).toBe(2);
    // Pace counts every copyable bet opened in the 30 days before T, finished or not.
    expect(snap.copyableBuys30d).toBe(5);
    // Moving T past the later results changes nothing about what was known at T.
    expect(snapshotAt(known, T, opts).copyRoi).toBeCloseTo(1 / 3);
  });

  it("reports not measured below the minimum sample", () => {
    expect(snapshotAt([bet("a", 10, 50)], T, opts).copyRoi).toBeNull();
  });

  it("takes the copy drag off every return", () => {
    const bets = [bet("a", 10, 50), bet("b", 9, -50), bet("c", 8, 50)];
    expect(snapshotAt(bets, T, { ...opts, drag: 0.05 }).copyRoi).toBeCloseTo(1 / 3 - 0.05);
  });
});

describe("outcomeAfter", () => {
  it("scores bets opened in the next 30 days, open ones at their mark", () => {
    const bets = [
      bet("before", 3, 1000),
      bet("in-1", -1, 50, -2),
      bet("in-2", -20, -25, null),
      bet("after", -31, 1000, -32),
    ];
    const out = outcomeAfter(bets, T, 30, filter, 0);
    expect(out.n).toBe(2);
    expect(out.open).toBe(1);
    expect(out.ret).toBeCloseTo((50 - 25) / 100);
  });
});

describe("fitModel", () => {
  it("recovers how much edge lasted and how wide results really were", () => {
    const rand = seededRandom(7);
    const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
    // Truth: half the forecast edge lasts, the spread is twice the formula's.
    const rows = Array.from({ length: 4000 }, () => {
      const expected = 20 + 80 * rand();
      const sd = 30 + 60 * rand();
      return { expected, sd, actual: 0.5 * expected + 2 * sd * gauss() };
    });
    const fit = fitModel(rows);
    expect(fit.edgeKeep).toBeGreaterThan(0.4);
    expect(fit.edgeKeep).toBeLessThan(0.6);
    expect(fit.sdScale).toBeGreaterThan(1.6);
    expect(fit.sdScale).toBeLessThan(2.5);
  });

  it("never claims more edge than was measured", () => {
    expect(fitModel([{ expected: 10, sd: 5, actual: 100 }]).edgeKeep).toBe(1);
  });
});

describe("fitting the ranges", () => {
  it("quantile interpolates between sorted values", () => {
    expect(quantile([5, 1, 3], 0.5)).toBe(3);
    expect(quantile([0, 10], 0.9)).toBeCloseTo(9);
    expect(quantile([], 0.9)).toBe(0);
  });

  it("fitProbit recovers how sure a ratio makes an outcome", () => {
    // P(up) = Φ(2x) at x = ±0.5 → 84% / 16%.
    const rows = [
      ...Array.from({ length: 84 }, () => ({ x: 0.5, up: true })),
      ...Array.from({ length: 16 }, () => ({ x: 0.5, up: false })),
      ...Array.from({ length: 16 }, () => ({ x: -0.5, up: true })),
      ...Array.from({ length: 84 }, () => ({ x: -0.5, up: false })),
    ];
    expect(fitProbit(rows)).toBeCloseTo(1.99, 1);
  });

  it("fitCorrelation finds the ρ that makes misses one spread on average", () => {
    // Two traders with swing 1 each: Var(ρ) = 2 + 2ρ. Misses of √3 need ρ = 0.5.
    const sets = Array.from({ length: 10 }, (_, i) => ({
      miss: (i % 2 ? 1 : -1) * Math.sqrt(3),
      sds: [1, 1],
    }));
    expect(fitCorrelationDetail(sets).rho).toBeCloseTo(0.5, 5);
    // Misses beyond even ρ = 1 (Var 4): ρ stays 1 and the shortfall is reported.
    const wild = sets.map((x) => ({ ...x, miss: x.miss * 2 }));
    const d = fitCorrelationDetail(wild);
    expect(d.rho).toBe(1);
    expect(d.short).toBeCloseTo(Math.sqrt(3));
    // Misses smaller than independent traders' spread: ρ = 0.
    expect(fitCorrelationDetail(sets.map((x) => ({ ...x, miss: 0.1 }))).rho).toBe(0);
  });
});

describe("statistics", () => {
  it("calibration: a perfect forecaster scores well, an overconfident one doesn't", () => {
    const rand = seededRandom(3);
    const truth = Array.from({ length: 3000 }, () => 0.3 + 0.6 * rand());
    const ups = truth.map((p) => rand() < p);
    const honest = calibration(truth.map((p, i) => ({ p, up: ups[i] })));
    const cocky = calibration(truth.map((p, i) => ({ p: Math.min(0.99, p + 0.2), up: ups[i] })));
    expect(honest.pValue).toBeGreaterThan(0.01);
    expect(honest.skill).toBeGreaterThan(0);
    expect(cocky.pValue).toBeLessThan(0.001);
    expect(cocky.brier).toBeGreaterThan(honest.brier);
    for (const b of honest.bins) expect(Math.abs(b.observed - b.predicted)).toBeLessThan(0.06);
  });

  it("spearman and compareMeans", () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40]).rho).toBeCloseTo(1);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1]).rho).toBeCloseTo(-1);
    const c = compareMeans([1, 2, 3], [1, 2, 3]);
    expect(c.diff).toBe(0);
    expect(c.pValue).toBeCloseTo(1);
    expect(normalCdf(0)).toBeCloseTo(0.5);
  });
});
