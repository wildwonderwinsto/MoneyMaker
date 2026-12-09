/** Who to follow, and how big (src/lib/recommend.ts). */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_MODEL,
  MAX_WEIGHT,
  measuredEdge,
  RAW_MODEL,
  recommend as recommendWith,
  riskParityWeights,
  selectAndWeigh,
  setSd,
  stakePerBet,
  type Candidate,
} from "@/lib/recommend";

const cfg = {
  sizingMode: "proportional" as const,
  stakePct: 0.02,
  proportionalMultiplier: 1,
  fixedUsd: 25,
  minCopyUsd: 5,
  maxTraderExposurePct: 0.3,
};
const Z = 2;

// The formulas themselves, without the backtest's corrections.
const recommend = (cs: Candidate[], equity = 1000, s = cfg) =>
  recommendWith(cs, equity, s, Z, RAW_MODEL);

/** A trader with a year-long record: `mean` per $ with standard error `se` over `nEff` bets. */
function trader(
  wallet: string,
  mean: number,
  opts: { se?: number; nEff?: number; bets?: number; days?: number } = {},
): Candidate {
  const { se = 0.02, nEff = 100, bets = 30, days = 2 } = opts;
  return {
    wallet,
    metrics: {
      longEdge: mean,
      longEdgeSe: se,
      longEdgeNEff: nEff,
      longBets: nEff,
      copyableBuys30d: bets,
      medianDaysToResolve: days,
    },
  };
}

describe("stakePerBet", () => {
  it("follows the sizing settings", () => {
    expect(stakePerBet(1000, cfg)).toBe(20);
    expect(stakePerBet(100, cfg)).toBe(5); // minCopyUsd floor
    expect(stakePerBet(1000, { ...cfg, sizingMode: "fixed" })).toBe(25);
  });
});

describe("measuredEdge", () => {
  it("uses the year's record less the copy drag", () => {
    const e = measuredEdge(trader("a", 0.1).metrics, Z, DEFAULT_MODEL)!;
    expect(e.source).toBe("year");
    expect(e.mean).toBeCloseTo(0.1 - DEFAULT_MODEL.copyDrag);
    expect(e.sdBet).toBeCloseTo(0.02 * 10);
  });

  it("charges a trader whose copies lose more than usual their own gap", () => {
    const m = { ...trader("a", 0.1).metrics, roi: 0.2, copyRoi: 0.05 };
    expect(measuredEdge(m, Z, DEFAULT_MODEL)!.mean).toBeCloseTo(0.1 - 0.15);
  });

  it("falls back to the copy replay, and to nothing", () => {
    const m = { copyRoi: 0.05, copyRoiUpper: 0.09, copyEffectiveN: 25 };
    const e = measuredEdge(m, Z, DEFAULT_MODEL)!;
    expect(e).toMatchObject({ source: "replay", mean: 0.05 });
    expect(e.se).toBeCloseTo(0.02);
    expect(measuredEdge(null, Z, DEFAULT_MODEL)).toBeNull();
    expect(measuredEdge({ copyableBuys30d: 4 }, Z, DEFAULT_MODEL)).toBeNull();
  });
});

describe("riskParityWeights", () => {
  const item = (sd: number, capital = 10, maxWeight = MAX_WEIGHT) => ({
    variance: sd * sd,
    capital,
    maxWeight,
  });

  it("gives each eligible trader 1 ÷ their swing, averaging 1×", () => {
    const w = riskParityWeights([item(10), item(20), item(5)], [true, true, false], 1e6);
    // 1/10 : 1/20 → 4/3 and 2/3; the ineligible one gets 0.
    expect(w[0]).toBeCloseTo(4 / 3);
    expect(w[1]).toBeCloseTo(2 / 3);
    expect(w[2]).toBe(0);
  });

  it("respects each trader's maximum and the money available", () => {
    expect(riskParityWeights([item(1, 10, 0.5), item(100)], [true, true], 1e6)[0]).toBe(0.5);
    const w = riskParityWeights([item(10, 100), item(10, 100)], [true, true], 100);
    expect(w[0] * 100 + w[1] * 100).toBeCloseTo(100);
  });

  it("returns zeros when nobody is eligible", () => {
    expect(riskParityWeights([item(10)], [false], 1000)).toEqual([0]);
  });
});

describe("recommend", () => {
  it("follows everyone with an edge, steady traders bigger than swingy ones", () => {
    // ~85¢ favourites swing about ±30% a bet; ~45¢ coin flips about ±110%.
    const steady = trader("steady", 0.05, { se: 0.3 / 10, nEff: 100, bets: 60 });
    const flipper = trader("flipper", 0.1, { se: 1.1 / Math.sqrt(40), nEff: 40, bets: 40 });
    const loser = trader("loser", -0.1);
    const idle = trader("idle", 0.1, { bets: 0 });
    const rec = recommend([steady, flipper, loser, idle, { wallet: "new", metrics: null }]);

    const w = Object.fromEntries(rec.picks.map((p) => [p.wallet, p.weight]));
    expect(Object.keys(w).sort()).toEqual(["flipper", "steady"]);
    expect(w.steady).toBeGreaterThan(w.flipper);
    // Weights come in steps of 0.1.
    for (const p of rec.picks) expect(Math.round(p.weight * 10)).toBeCloseTo(p.weight * 10);

    const reasons = Object.fromEntries(rec.skipped.map((s) => [s.wallet, s.reason]));
    expect(reasons).toEqual({ loser: "no_edge", idle: "inactive", new: "not_measured" });
  });

  it("works out each pick's profit at its weight", () => {
    const rec = recommend([trader("a", 0.1, { bets: 30, days: 2 })]);
    const p = rec.picks[0];
    // A single trader gets the average weight, 1×.
    expect(p.weight).toBe(1);
    // $20 stake × 30 bets = $600 copied; the edge is pooled toward the fallback prior.
    expect(p.expectedProfit).toBeCloseTo(p.edge * 600);
    expect(p.edge).toBeGreaterThan(0);
    expect(p.edge).toBeLessThan(0.1);
    // 1 bet a day × 2 days open × $20.
    expect(p.capitalUsd).toBeCloseTo(40);
    expect(rec.expectedProfit).toBeCloseTo(p.expectedProfit);
    expect(rec.badMonth).toBeLessThan(rec.expectedProfit);
  });

  it("keeps the money tied up within equity", () => {
    // Each ties up $20 × 1 bet a day × 10 days = $200 at 1×: ten want $2,000 of $1,000.
    const many = Array.from({ length: 10 }, (_, i) => trader(`t${i}`, 0.1, { days: 10 }));
    const rec = recommend(many, 1000, { ...cfg, maxTraderExposurePct: 1 });
    expect(rec.capitalUsd).toBeLessThanOrEqual(1000 + 1e-6);
    expect(rec.picks.map((p) => p.weight)).toEqual(Array(10).fill(0.5));
  });

  it("when money is short, keeps the best earners per dollar rather than spreading too thin", () => {
    // Each ties up $2,000 at 1× (limit $300 → 0.15× most). Eight would get 0.06× each, below
    // the 0.1× step; five fit at 0.1× each ($1,000).
    const big = Array.from({ length: 8 }, (_, i) =>
      // Same money tied up, rising edge: b7 makes the most per dollar, b0 the least.
      trader(`b${i}`, 0.05 + i * 0.01, { bets: 300, days: 10 }),
    );
    const rec = recommend(big);
    expect(rec.picks.map((p) => p.wallet).sort()).toEqual(["b3", "b4", "b5", "b6", "b7"]);
    expect(rec.picks.every((p) => p.weight === 0.1)).toBe(true);
    expect(rec.capitalUsd).toBeLessThanOrEqual(1000 + 1e-6);
    expect(rec.skipped.map((s) => [s.wallet, s.reason])).toEqual([
      ["b0", "no_room"],
      ["b1", "no_room"],
      ["b2", "no_room"],
    ]);
  });

  it("leaves out a trader who ties up a lot of money for little, to fit more traders", () => {
    // Regression (live data, 2026-12-09): a high-volume trader with the best edge for their
    // swing, but many slow bets, crowded out everyone else when money was short.
    const hog = { expected: 30, variance: 100, capital: 1000, maxWeight: MAX_WEIGHT };
    const other = { expected: 10, variance: 100, capital: 100, maxWeight: MAX_WEIGHT };
    const items = [hog, ...Array.from({ length: 10 }, () => other)];
    // All eleven at the same risk would get 0.075× each on $150: below the 0.1× step.
    const { weights, chosen } = selectAndWeigh(items, Array(11).fill(true), 150);
    // Per dollar tied up the hog makes 0.03, the others 0.1: it goes, and all ten fit.
    expect(chosen).toEqual([false, ...Array(10).fill(true)]);
    expect(weights.slice(1).every((w) => w >= 0.1 && w <= 0.15 + 1e-9)).toBe(true);
    expect(weights.reduce((a, w, i) => a + w * items[i].capital, 0)).toBeCloseTo(150);
  });

  it("keeps everyone who fits at 0.1× or more", () => {
    const rec = recommend(
      [
        trader("hog", 0.1, { se: 0.005, bets: 300, days: 10 }),
        trader("a", 0.08),
        trader("b", 0.08),
      ],
      1000,
      { ...cfg, maxTraderExposurePct: 1 },
    );
    expect(rec.picks).toHaveLength(3);
  });

  it("leaves out a trader whose bets don't fit the per-trader limit even at 0.1×", () => {
    // $2,000 at 1× with a $100 limit: 0.05× most.
    const rec = recommend([trader("huge", 0.1, { bets: 300, days: 10 }), trader("ok", 0.1)], 1000, {
      ...cfg,
      maxTraderExposurePct: 0.1,
    });
    expect(rec.picks.map((p) => p.wallet)).toEqual(["ok"]);
    expect(rec.skipped).toContainEqual(
      expect.objectContaining({ wallet: "huge", reason: "too_big" }),
    );
  });

  it("puts most of the money to work with a hundred traders", () => {
    // Regression (live data, 2026-12-09): 121 traders with an edge on $1,100 left 114 at
    // 0× and only $55 of $1,100 in use.
    const many = Array.from({ length: 120 }, (_, i) =>
      trader(`m${i}`, 0.02 + (i % 10) * 0.01, {
        se: 0.02 + (i % 7) * 0.01,
        bets: 20 + (i % 5) * 10,
      }),
    );
    const rec = recommend(many, 1100);
    expect(rec.picks.length).toBeGreaterThan(10);
    expect(rec.capitalUsd).toBeGreaterThan(0.8 * 1100);
    expect(rec.capitalUsd).toBeLessThanOrEqual(1100 + 1e-6);
    expect(rec.picks.every((p) => p.weight >= 0.1)).toBe(true);
  });

  it("recommends nobody when no one has an edge", () => {
    const rec = recommend([trader("a", -0.05), trader("b", -0.02)]);
    expect(rec.picks).toEqual([]);
    expect(rec.chanceUp).toBe(0);
    expect(recommend([]).picks).toEqual([]);
  });

  it("applies the backtest's corrections by default", () => {
    const cs = [trader("a", 0.1), trader("b", 0.08)];
    const raw = recommend(cs);
    const fitted = recommendWith(cs, 1000, cfg, Z, { ...DEFAULT_MODEL, copyDrag: 0 });
    // Only part of the edge lasts.
    expect(fitted.expectedProfit).toBeCloseTo(raw.expectedProfit * DEFAULT_MODEL.edgeKeep);
    // Traders moving together: the set's spread is its parts' spreads added up (ρ = 1).
    expect(fitted.profitSd).toBeCloseTo(fitted.picks.reduce((a, p) => a + p.profitSd, 0));
    // Ranges fitted to real months: a short bad side, a long good side.
    expect(fitted.badMonth).toBeCloseTo(
      fitted.expectedProfit - DEFAULT_MODEL.setBadZ * fitted.profitSd,
    );
    expect(fitted.goodMonth).toBeCloseTo(
      fitted.expectedProfit + DEFAULT_MODEL.setGoodZ * fitted.profitSd,
    );
    const p = fitted.picks[0];
    expect(p.badMonth).toBeCloseTo(p.expectedProfit - DEFAULT_MODEL.traderBadZ * p.profitSd);
  });

  it("never shows the set surer than 9 in 10 of being up", () => {
    const sure = Array.from({ length: 20 }, (_, i) => trader(`s${i}`, 0.3, { se: 0.01 }));
    expect(recommendWith(sure, 1000, cfg, Z).chanceUp).toBe(0.9);
  });
});

describe("setSd", () => {
  it("runs from independent (ρ = 0) to moving as one (ρ = 1)", () => {
    expect(setSd([3, 4], 0)).toBeCloseTo(5);
    expect(setSd([3, 4], 1)).toBeCloseTo(7);
    expect(setSd([3, 4], 0.5)).toBeCloseTo(Math.sqrt(0.5 * 25 + 0.5 * 49));
    expect(setSd([], 0.5)).toBe(0);
  });
});
