/**
 * The 0–100 ranking score (owner, 2026-12-04): win rate (sample-adjusted) 50, copy return
 * 15, weekly consistency 12, pace 8, edge 7, recovery 5, diversification 3. It only ranks;
 * it never gates.
 */
import { describe, expect, it } from "vitest";

import { DEFAULT_SCORING_CONFIG as cfg } from "@/lib/scoring/config";
import { computeMetrics, type TraderMetrics } from "@/lib/scoring/metrics";
import {
  compositeScore,
  recencyFactor,
  recoveryPart,
  scoreParts,
  shrunkConsistency,
  winRatePart,
} from "@/lib/scoring/score";
import { wilsonLowerBound } from "@/lib/scoring/stats";

import { steadyGrinder } from "./fixtures/traders";

const base = computeMetrics(steadyGrinder(), cfg);
const withM = (over: Partial<TraderMetrics>): TraderMetrics => ({ ...base, ...over });

describe("compositeScore", () => {
  it("approaches 100 for a trader at the top of every part", () => {
    const top = withM({
      winRateLow: 0.9,
      copyRoiShrunk: 0.3,
      profitableBets: 60,
      finishedBets: 60,
      copyableBuys30d: 60,
      daysSinceTrade: 0.5,
      zSkill: 5,
      recoveryWindow: 20,
      top3Share: 0,
    });
    expect(compositeScore(top)).toBeGreaterThan(95);
  });

  it("weights win rate 50, copy 15, consistency 12, pace 8, edge 7, recovery 5, diversification 3", () => {
    const maxed = scoreParts(
      withM({
        winRateLow: 1,
        copyRoiShrunk: 1,
        profitableBets: 1000,
        finishedBets: 1000,
        copyableBuys30d: 1000,
        daysSinceTrade: 0,
        zSkill: 100,
        recoveryWindow: 1000,
        top3Share: 0,
      }),
    );
    expect(maxed.winRate).toBeCloseTo(50);
    expect(maxed.copy).toBeCloseTo(15);
    expect(maxed.consistency).toBeCloseTo(12, 0);
    expect(maxed.pace).toBeCloseTo(8);
    expect(maxed.edge).toBeCloseTo(7);
    expect(maxed.recovery).toBeCloseTo(5);
    expect(maxed.diversification).toBeCloseTo(3);
  });

  it("an unmeasured copy return scores 0, below a measured one", () => {
    expect(scoreParts(withM({ copyRoiShrunk: null })).copy).toBe(0);
    expect(scoreParts(withM({ copyRoiShrunk: 0.05 })).copy).toBeCloseTo(5);
  });

  it("ranks the higher win rate first, even against a better copy return", () => {
    const winner = withM({ winRateLow: wilsonLowerBound(160, 200), copyRoiShrunk: 0.02 });
    const coinFlip = withM({ winRateLow: wilsonLowerBound(110, 200), copyRoiShrunk: 0.15 });
    expect(compositeScore(winner)).toBeGreaterThan(compositeScore(coinFlip));
  });

  it("a few lucky bets don't outrank a long record", () => {
    const lucky = winRatePart({ winRate: 1, winRateLow: wilsonLowerBound(8, 8), nResolved: 8 });
    const steady = winRatePart({
      winRate: 0.75,
      winRateLow: wilsonLowerBound(300, 400),
      nResolved: 400,
    });
    expect(steady).toBeGreaterThan(lucky);
  });

  it("falls back to the raw win rate for metrics stored before winRateLow", () => {
    const old = { winRate: 0.75, winRateLow: undefined as unknown as null, nResolved: 400 };
    expect(winRatePart(old)).toBeCloseTo(
      winRatePart({ winRate: 0.75, winRateLow: wilsonLowerBound(300, 400), nResolved: 400 }),
    );
  });

  it("puts the more active of two otherwise equal traders first", () => {
    const busy = withM({ copyableBuys30d: 25, daysSinceTrade: 1 });
    const slow = withM({ copyableBuys30d: 8, daysSinceTrade: 4 });
    expect(compositeScore(busy)).toBeGreaterThan(compositeScore(slow));
  });

  it("spreads qualified-looking traders out instead of bunching them", () => {
    const scores = [0.01, 0.05, 0.1].map((c) =>
      compositeScore(withM({ copyRoiShrunk: c, profitableBets: 35, finishedBets: 50 })),
    );
    expect(scores[2] - scores[0]).toBeGreaterThan(8);
  });
});

describe("parts", () => {
  it("consistency is profitable bets, shrunk: 80 of 100 beats 4 of 4", () => {
    expect(shrunkConsistency({ profitableBets: 80, finishedBets: 100 })).toBeGreaterThan(
      shrunkConsistency({ profitableBets: 4, finishedBets: 4 }),
    );
  });

  it("consistency falls back to profitable weeks for metrics stored before bets were counted", () => {
    expect(shrunkConsistency({ profitableWeeks12: 10, activeWeeks12: 12 })).toBeCloseTo(12 / 16);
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
