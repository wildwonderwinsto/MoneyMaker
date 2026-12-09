/** Pooling edges and Kelly sizing (src/lib/allocate.ts). */
import { describe, expect, it } from "vitest";

import {
  FALLBACK_PRIOR,
  groupPrior,
  growth,
  kellyWeights,
  shrinkEdges,
  type KellyItem,
} from "@/lib/allocate";

describe("groupPrior", () => {
  it("uses the fallback for a small group", () => {
    expect(groupPrior([{ mean: 0.5, se: 0.1 }])).toEqual(FALLBACK_PRIOR);
  });

  it("finds the spread of true edges beyond the noise", () => {
    // True edges ±0.1 around 0.02, each measured with se 0.05 (no extra noise drawn):
    // the observed spread is the true one, so τ² = (Σ(x − μ)² − Σse²) / (n − 1).
    const xs = Array.from({ length: 40 }, (_, i) => ({
      mean: 0.02 + (i % 2 ? 0.1 : -0.1),
      se: 0.05,
    }));
    const { mu, tau2 } = groupPrior(xs);
    expect(mu).toBeCloseTo(0.02);
    expect(tau2).toBeCloseTo((40 * 0.01 - 40 * 0.0025) / 39, 6);
  });

  it("finds no spread when the differences are all noise", () => {
    const xs = Array.from({ length: 20 }, (_, i) => ({ mean: i % 2 ? 0.01 : -0.01, se: 0.1 }));
    expect(groupPrior(xs).tau2).toBe(0);
  });
});

describe("shrinkEdges", () => {
  const prior = { mu: 0, tau2: 0.05 ** 2 };

  it("pulls a noisy record to the group, keeps a precise one", () => {
    const [precise, noisy] = shrinkEdges(
      [
        { mean: 0.1, se: 0.005 },
        { mean: 0.1, se: 0.2 },
      ],
      prior,
    );
    expect(precise.trust).toBeGreaterThan(0.98);
    expect(precise.mean).toBeCloseTo(0.1, 2);
    expect(noisy.trust).toBeCloseTo(0.0025 / (0.0025 + 0.04));
    expect(noisy.mean).toBeLessThan(0.01);
    // The doubt left is never more than the prior's or the measurement's.
    expect(noisy.sd).toBeLessThanOrEqual(0.05);
    expect(precise.sd).toBeLessThanOrEqual(0.005);
  });

  it("gives everyone the group mean when true edges don't differ", () => {
    const [a] = shrinkEdges([{ mean: 0.3, se: 0.1 }], { mu: 0.01, tau2: 0 });
    expect(a).toEqual({ mean: 0.01, sd: 0, trust: 0 });
  });
});

describe("kellyWeights", () => {
  const it1: KellyItem = { expected: 10, variance: 1000, capital: 10, maxWeight: 5 };

  it("bets c·W·E/V when money is plentiful", () => {
    // 0.5 · 100 · 10 / 1000 = 0.5
    expect(kellyWeights([it1], 100, 0.5)[0]).toBeCloseTo(0.5);
  });

  it("puts nothing on a trader expected to lose, and caps at the maximum", () => {
    const loser = { ...it1, expected: -5 };
    const capped = { ...it1, maxWeight: 0.2 };
    expect(kellyWeights([loser, capped], 100)).toEqual([0, 0.2]);
  });

  it("raises the price of money until the weights fit", () => {
    // Unconstrained both would take 5× of $500 = $5,000; only $1,000 is there.
    const items = [
      { ...it1, capital: 500 },
      { ...it1, capital: 500, expected: 20 },
    ];
    const w = kellyWeights(items, 1000, 1);
    const used = w.reduce((a, wi, i) => a + wi * items[i].capital, 0);
    expect(used).toBeLessThanOrEqual(1000 + 1e-6);
    expect(used).toBeGreaterThan(999);
    expect(w[1]).toBeGreaterThan(w[0]);
  });

  it("maximises growth: nudging the weight lowers it", () => {
    const [w] = kellyWeights([it1], 100, 1);
    const g = growth([it1], [w], 100);
    expect(growth([it1], [w * 1.1], 100)).toBeLessThan(g);
    expect(growth([it1], [w * 0.9], 100)).toBeLessThan(g);
  });
});
