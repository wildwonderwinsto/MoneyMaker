/** Who to follow (src/lib/recommend.ts). */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_MODEL,
  planTrader as planWith,
  RAW_MODEL,
  recommend as recommendWith,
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

// The formula itself, without the backtest's corrections, and the old 80% bar.
const planTrader = (c: Candidate, equity: number, s: typeof cfg, z: number) =>
  planWith(c, equity, s, z, RAW_MODEL);
const recommend = (cs: Candidate[], equity: number, s: typeof cfg, z: number, bar = 0.8) =>
  recommendWith(cs, equity, s, z, bar, RAW_MODEL);

/** A trader whose replay averaged `mean` with standard error `se` over `nEff` bets. */
function trader(
  wallet: string,
  mean: number,
  opts: { se?: number; nEff?: number; bets?: number; days?: number } = {},
): Candidate {
  const { se = 0.02, nEff = 40, bets = 30, days = 2 } = opts;
  return {
    wallet,
    metrics: {
      copyRoi: mean,
      copyEffectiveN: nEff,
      copyRoiShrunk: (mean * nEff) / (nEff + 10),
      copyRoiUpper: mean + Z * se,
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

describe("planTrader", () => {
  it("expects shrunk return × stake × bets", () => {
    const { plan, reason } = planTrader(trader("a", 0.1), 1000, cfg, Z);
    expect(reason).toBeNull();
    // r = 0.1 · 40/50 = 0.08; 30 bets × $20 = $600 copied → $48.
    expect(plan!.expectedReturn).toBeCloseTo(0.08);
    expect(plan!.expectedProfit).toBeCloseTo(48);
    // 1 bet/day × 2 days open × $20 = $40 tied up; 0.08 × 30/2 per dollar.
    expect(plan!.capitalUsd).toBeCloseTo(40);
    expect(plan!.returnOnCapital).toBeCloseTo(1.2);
    // mean/se = 5 → almost surely a real edge.
    expect(plan!.chanceProfitable).toBeGreaterThan(0.99);
  });

  it("scales down when the per-trader limit can't hold the open bets", () => {
    // 300 bets/30d × 10 days open × $20 = $2,000 wanted; limit is $300.
    const { plan } = planTrader(trader("a", 0.1, { bets: 300, days: 10 }), 1000, cfg, Z);
    expect(plan!.capitalUsd).toBeCloseTo(300);
    expect(plan!.expectedProfit).toBeCloseTo(0.08 * 20 * 300 * 0.15);
  });

  it("explains why a trader can't be planned", () => {
    expect(planTrader({ wallet: "x", metrics: null }, 1000, cfg, Z).reason).toBe("not_replayed");
    expect(planTrader(trader("x", -0.05), 1000, cfg, Z).reason).toBe("no_edge");
    expect(planTrader(trader("x", 0.1, { bets: 0 }), 1000, cfg, Z).reason).toBe("inactive");
  });
});

describe("recommend", () => {
  it("fills the budget best return-per-dollar first and stops when money runs out", () => {
    const rec = recommend(
      [
        trader("slow", 0.2, { days: 20 }), // 0.16 · 30/20 = 0.24 per $
        trader("fast", 0.1, { days: 1 }), // 0.08 · 30 = 2.4 per $
        trader("loser", -0.1),
        trader("big", 0.1, { bets: 300, days: 10 }), // 0.24 per $, ties up $300
      ],
      100,
      { ...cfg, maxTraderExposurePct: 1 },
      Z,
    );
    expect(rec.picks.map((p) => p.wallet)[0]).toBe("fast");
    expect(rec.capitalUsd).toBeLessThanOrEqual(100 + 1e-9);
    expect(rec.skipped.find((s) => s.wallet === "loser")?.reason).toBe("no_edge");
    expect(rec.skipped.some((s) => s.reason === "no_money")).toBe(true);
    expect(rec.expectedProfit).toBeGreaterThan(0);
  });

  it("is more sure of a set of strong traders than of one shaky one", () => {
    const strong = recommend([trader("a", 0.1), trader("b", 0.1)], 1000, cfg, Z);
    const shaky = recommend([trader("c", 0.03, { se: 0.05, nEff: 20 })], 1000, cfg, Z, 0);
    expect(strong.chanceUp).toBeGreaterThan(shaky.chanceUp);
    expect(shaky.chanceUp).toBeGreaterThan(0.5);
    expect(recommend([], 1000, cfg, Z).chanceUp).toBe(0);
  });

  it("leaves out a coin-flipper whose average is good but who is often down after a month", () => {
    // ~45¢ bets swing about ±110% each: 40 replays at +10% average → SE ≈ 1.1 / √40.
    const flipper = trader("flipper", 0.1, { se: 1.1 / Math.sqrt(40), nEff: 40, bets: 40 });
    // ~85¢ favourites swing about ±30%: a smaller average, far steadier.
    const steady = trader("steady", 0.05, { se: 0.3 / Math.sqrt(100), nEff: 100, bets: 60 });

    const { plan } = planTrader(flipper, 1000, cfg, Z);
    expect(plan!.expectedProfit).toBeGreaterThan(0);
    expect(plan!.chanceUp).toBeLessThan(0.7);
    expect(plan!.badMonth).toBeLessThan(0);

    const rec = recommend([flipper, steady], 1000, cfg, Z);
    expect(rec.picks.map((p) => p.wallet)).toEqual(["steady"]);
    expect(rec.skipped).toContainEqual(
      expect.objectContaining({ wallet: "flipper", reason: "too_risky" }),
    );
    expect(rec.chanceUp).toBeGreaterThanOrEqual(0.8);

    // A lower bar lets the flipper back in.
    expect(recommend([flipper, steady], 1000, cfg, Z, 0.5).picks).toHaveLength(2);
  });

  it("applies the backtest's corrections by default: less edge, wider spread", () => {
    const c = trader("a", 0.1);
    const raw = planWith(c, 1000, cfg, Z, RAW_MODEL).plan!;
    const fitted = planWith(c, 1000, cfg, Z).plan!;
    expect(fitted.expectedProfit).toBeCloseTo(raw.expectedProfit * DEFAULT_MODEL.edgeKeep);
    expect(fitted.profitSd).toBeCloseTo(raw.profitSd * DEFAULT_MODEL.sdScale);
    expect(fitted.chanceUp).toBeLessThan(raw.chanceUp);
  });
});
