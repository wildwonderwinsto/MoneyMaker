/**
 * The 0–100 ranking score (owner rework, 2026-12-03): copy return 30, weekly consistency
 * 25, pace 15, edge 15, recovery 10, diversification 5. It only ranks; it never gates.
 */
import { describe, expect, it } from "vitest";

import { DEFAULT_SCORING_CONFIG as cfg } from "@/lib/scoring/config";
import { computeMetrics, type TraderMetrics } from "@/lib/scoring/metrics";
import {
  compositeScore,
  recencyFactor,
  recoveryPart,
  scoreParts,
  shrunkProfitableWeeks,
} from "@/lib/scoring/score";

import { steadyGrinder } from "./fixtures/traders";

const base = computeMetrics(steadyGrinder(), cfg);
const withM = (over: Partial<TraderMetrics>): TraderMetrics => ({ ...base, ...over });

describe("compositeScore", () => {
  it("approaches 100 for a trader at the top of every part", () => {
    const top = withM({
      copyRoiShrunk: 0.3,
      profitableWeeks12: 12,
      activeWeeks12: 12,
      copyableBuys30d: 60,
      daysSinceTrade: 0.5,
      zSkill: 5,
      recoveryWindow: 20,
      top3Share: 0,
    });
    expect(compositeScore(top)).toBeGreaterThan(95);
  });

  it("weights copy 30, consistency 25, pace 15, edge 15, recovery 10, diversification 5", () => {
    const maxed = scoreParts(
      withM({
        copyRoiShrunk: 1,
        profitableWeeks12: 1000,
        activeWeeks12: 1000,
        copyableBuys30d: 1000,
        daysSinceTrade: 0,
        zSkill: 100,
        recoveryWindow: 1000,
        top3Share: 0,
      }),
    );
    expect(maxed.copy).toBeCloseTo(30);
    expect(maxed.consistency).toBeCloseTo(25, 0);
    expect(maxed.pace).toBeCloseTo(15);
    expect(maxed.edge).toBeCloseTo(15);
    expect(maxed.recovery).toBeCloseTo(10);
    expect(maxed.diversification).toBeCloseTo(5);
  });

  it("an unmeasured copy return scores 0, below a measured one", () => {
    expect(scoreParts(withM({ copyRoiShrunk: null })).copy).toBe(0);
    expect(scoreParts(withM({ copyRoiShrunk: 0.05 })).copy).toBeCloseTo(10);
  });

  it("puts the more active of two otherwise equal traders first", () => {
    const busy = withM({ copyableBuys30d: 25, daysSinceTrade: 1 });
    const slow = withM({ copyableBuys30d: 8, daysSinceTrade: 4 });
    expect(compositeScore(busy)).toBeGreaterThan(compositeScore(slow));
  });

  it("spreads qualified-looking traders out instead of bunching them", () => {
    const scores = [0.01, 0.05, 0.1].map((c) =>
      compositeScore(withM({ copyRoiShrunk: c, profitableWeeks12: 7, activeWeeks12: 10 })),
    );
    expect(scores[2] - scores[0]).toBeGreaterThan(15);
  });
});

describe("parts", () => {
  it("profitable weeks are shrunk: 10 of 12 beats 3 of 3", () => {
    expect(shrunkProfitableWeeks({ profitableWeeks12: 10, activeWeeks12: 12 })).toBeGreaterThan(
      shrunkProfitableWeeks({ profitableWeeks12: 3, activeWeeks12: 3 }),
    );
  });

  it("recency: full at ≤ 2 days, half at 5, none at 7 or never", () => {
    expect(recencyFactor(1)).toBe(1);
    expect(recencyFactor(5)).toBeCloseTo(0.5);
    expect(recencyFactor(7)).toBeCloseTo(0);
    expect(recencyFactor(null)).toBe(0);
  });

  it("recovery separates 2×, 5× and 10× and caps there", () => {
    expect(recoveryPart(2)).toBeLessThan(recoveryPart(5));
    expect(recoveryPart(5)).toBeLessThan(recoveryPart(10));
    expect(recoveryPart(50)).toBe(1);
    expect(recoveryPart(-1)).toBe(0);
  });
});
