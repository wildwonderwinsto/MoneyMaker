/**
 * Pooling traders' edges, and growth-optimal (Kelly) sizing. Pure (tested). The app sizes by
 * risk parity (src/lib/recommend.ts); Kelly is kept for `npm run backtest` to compare with.
 *
 * 1. Empirical Bayes (James–Stein): a trader's measured edge x̂ᵢ (standard error sᵢ) is a
 *    noisy look at their true edge. Across traders, true edges spread around μ with variance
 *    τ²; both are estimated from the whole group (method of moments). Each trader's best
 *    estimate is then μ + Bᵢ(x̂ᵢ − μ) with Bᵢ = τ² / (τ² + sᵢ²): a long, steady record keeps
 *    most of its edge, a short or wild one is pulled to the group average.
 *
 * 2. Growth-optimal sizing (Kelly, 1956; Breiman, 1961): with wealth W, the log-wealth growth
 *    of a month with profit P is about E[P]/W − Var[P]/(2W²). Following trader i at weight wᵢ
 *    (a multiple of the normal stake) earns wᵢ·Eᵢ with variance wᵢ²·Vᵢ and ties up wᵢ·Cᵢ.
 *    Maximising Σ wᵢEᵢ − Σ wᵢ²Vᵢ / (2cW) subject to Σ wᵢCᵢ ≤ W and 0 ≤ wᵢ ≤ uᵢ gives
 *    (KKT) wᵢ = clamp(cW(Eᵢ − λCᵢ)/Vᵢ, 0, uᵢ), λ ≥ 0 the price of money, found by bisection.
 *    c is the Kelly fraction: ½ is the usual choice when the edges are estimates, because it
 *    keeps ~75% of the growth with half the swings. Steady traders (small Vᵢ) get more;
 *    coin-flippers with the same average get less.
 */

export interface EdgeInput {
  /** Measured return per dollar. */
  mean: number;
  /** Its standard error. */
  se: number;
}

export interface EdgeEstimate {
  /** Posterior mean return per dollar. */
  mean: number;
  /** Posterior standard deviation (the doubt left about it). */
  sd: number;
  /** Weight on the trader's own record (0–1). */
  trust: number;
}

/**
 * With too few traders to measure the group, assume edges centre on 0 with a 5% spread
 * (about what the backtest's groups showed).
 */
export const SMALL_GROUP = 5;
export const FALLBACK_PRIOR = { mu: 0, tau2: 0.05 ** 2 };

/** Group mean μ and spread τ² of true edges, from measured edges and their errors. */
export function groupPrior(xs: EdgeInput[]): { mu: number; tau2: number } {
  if (xs.length < SMALL_GROUP) return FALLBACK_PRIOR;
  // Precision-weighted mean, then the moment estimate of τ² (excess spread over noise).
  let mu = xs.reduce((a, x) => a + x.mean, 0) / xs.length;
  let tau2 = 0;
  for (let i = 0; i < 50; i++) {
    const w = xs.map((x) => 1 / (tau2 + x.se ** 2));
    const sw = w.reduce((a, b) => a + b, 0);
    mu = xs.reduce((a, x, j) => a + w[j] * x.mean, 0) / sw;
    const next = Math.max(
      0,
      xs.reduce((a, x) => a + (x.mean - mu) ** 2 - x.se ** 2, 0) / Math.max(1, xs.length - 1),
    );
    if (Math.abs(next - tau2) < 1e-12) break;
    tau2 = next;
  }
  return { mu, tau2 };
}

/** Each trader's edge after pooling with the group. */
export function shrinkEdges(xs: EdgeInput[], prior = groupPrior(xs)): EdgeEstimate[] {
  return xs.map((x) => {
    const trust = prior.tau2 > 0 ? prior.tau2 / (prior.tau2 + x.se ** 2) : 0;
    return {
      mean: prior.mu + trust * (x.mean - prior.mu),
      sd: Math.sqrt(trust * x.se ** 2),
      trust,
    };
  });
}

export interface KellyItem {
  /** Expected 30-day profit at weight 1. */
  expected: number;
  /** Its variance at weight 1. */
  variance: number;
  /** Money tied up at weight 1. */
  capital: number;
  /** Most weight allowed (per-trader limit, the app's 5× maximum). */
  maxWeight: number;
}

/** Growth-optimal weights for wealth `wealth` at Kelly fraction `fraction` (see top). */
export function kellyWeights(items: KellyItem[], wealth: number, fraction = 0.5): number[] {
  const at = (lambda: number) =>
    items.map((it) =>
      it.variance > 0 && it.expected > lambda * it.capital
        ? Math.min(
            it.maxWeight,
            (fraction * wealth * (it.expected - lambda * it.capital)) / it.variance,
          )
        : 0,
    );
  const used = (w: number[]) => w.reduce((a, wi, i) => a + wi * items[i].capital, 0);
  let w = at(0);
  if (used(w) <= wealth) return w;
  // Money is short: raise its price until the weights fit.
  let lo = 0;
  let hi = Math.max(...items.map((it) => (it.capital > 0 ? it.expected / it.capital : 0)));
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (used(at(mid)) > wealth) lo = mid;
    else hi = mid;
  }
  w = at(hi);
  return w;
}

/** Expected log-growth of wealth for given weights (the objective, for reporting). */
export function growth(items: KellyItem[], weights: number[], wealth: number): number {
  const e = items.reduce((a, it, i) => a + weights[i] * it.expected, 0);
  const v = items.reduce((a, it, i) => a + weights[i] ** 2 * it.variance, 0);
  return e / wealth - v / (2 * wealth * wealth);
}
