/** Deterministic synthetic traders for screening tests. */
import {
  paceMetrics,
  type CopyFilter,
  type MetricsInput,
  type PnlPointRecord,
  type PositionRecord,
} from "@/lib/scoring/metrics";
import { seededRandom } from "@/lib/scoring/stats";

export const NOW = Date.UTC(2026, 10, 1) / 1000; // 2026-11-01
const DAY = 86_400;

/** The copy engine's default filters. */
export const COPY_FILTER: CopyFilter = {
  minUsd: 25,
  minPrice: 0.03,
  maxPrice: 0.92,
  skipInPlay: true,
};

interface GenOpts {
  wallet: string;
  n: number;
  /** Entry price for each bet. */
  price: (i: number, rand: () => number) => number;
  /** Probability the bet actually wins (true edge). */
  winProb: (price: number) => number;
  shares: (i: number) => number;
  days: number;
  /** Days before NOW the last bet is placed (stopped trading). */
  quietDays?: number;
  holdHours?: number;
  seed: number;
  tradeCount?: number;
}

/**
 * Daily points from positions: P&L counted when a position settles, one fill counted on
 * the day each position is opened.
 */
export function pointsFromPositions(positions: PositionRecord[], start: number): PnlPointRecord[] {
  const points: PnlPointRecord[] = [];
  for (let t = start; t <= NOW; t += DAY) {
    let pnl = 0;
    let fills = 0;
    for (const p of positions) {
      if ((p.lastActivityAt ?? Infinity) <= t) pnl += p.realizedPnl;
      if ((p.firstEntryAt ?? Infinity) <= t) fills++;
    }
    points.push({ ts: t, pnl, tradeCount: fills });
  }
  return points;
}

/** Build positions spread evenly over `days`, plus the matching daily series. */
export function generateTrader(o: GenOpts): MetricsInput {
  const rand = seededRandom(o.seed);
  const positions: PositionRecord[] = [];
  const start = NOW - o.days * DAY;
  const span = o.days - 2 - (o.quietDays ?? 0);
  for (let i = 0; i < o.n; i++) {
    const price = o.price(i, rand);
    const won = rand() < o.winProb(price);
    const shares = o.shares(i);
    const entry = start + Math.floor(((i + 0.5) / o.n) * span * DAY);
    positions.push({
      conditionId: `${o.wallet}-c${i}`,
      tokenId: `${o.wallet}-t${i}`,
      eventId: `${o.wallet}-e${i}`,
      category: i % 3 === 0 ? "politics" : "sports",
      avgPrice: price,
      sharesBought: shares,
      realizedPnl: shares * ((won ? 1 : 0) - price),
      unrealizedPnl: 0,
      closed: true,
      won,
      firstEntryAt: entry,
      lastActivityAt: Math.min(NOW, entry + (o.holdHours ?? 48) * 3600),
    });
  }
  return withPace({
    wallet: o.wallet,
    pace: paceMetrics([], NOW, 90),
    positions,
    activity: { tradeCount: o.tradeCount ?? o.n * 3, joinDate: start },
    copyFilter: COPY_FILTER,
    copyReplays: null,
    now: NOW,
  });
}

/** Recompute the input's Stage 1 numbers from its positions (after editing them). */
export function withPace(input: MetricsInput, windowDays = 90): MetricsInput {
  const first = Math.min(...input.positions.map((p) => p.firstEntryAt ?? NOW));
  const start = Math.min(first, NOW - 120 * DAY) - DAY;
  return {
    ...input,
    pace: paceMetrics(pointsFromPositions(input.positions, start), NOW, windowDays),
  };
}

/** Copies replayed from the trader's own bets (1¢ worse entry, held to resolution). */
export function replaysFrom(input: MetricsInput) {
  return input.positions.map((p) => ({
    delayedPrice: p.avgPrice + 0.01,
    exitValue: p.won ? 1 : 0,
    weight: p.sharesBought * p.avgPrice,
  }));
}

/** Bets near 50/50, wins 68% of the time, every few days, small even sizes. */
export const steadyGrinder = (seed = 1) => {
  const t = generateTrader({
    wallet: "0xgrinder",
    n: 160,
    price: (_i, r) => 0.4 + r() * 0.2,
    winProb: () => 0.68,
    shares: () => 200,
    days: 240,
    seed,
  });
  return { ...t, copyReplays: replaysFrom(t) };
};

/** The grinder, but stopped trading `quietDays` ago. */
export const wentQuiet = (quietDays: number) => {
  const t = generateTrader({
    wallet: "0xquiet",
    n: 160,
    price: (_i, r) => 0.4 + r() * 0.2,
    winProb: () => 0.68,
    shares: () => 200,
    days: 240,
    quietDays,
    seed: 1,
  });
  return { ...t, copyReplays: replaysFrom(t) };
};

/** Loses steadily, then one enormous long-shot win makes them look like a top trader. */
export const oneHitWonder = () => {
  const t = generateTrader({
    wallet: "0xonehit",
    n: 80,
    price: () => 0.5,
    winProb: () => 0.45,
    shares: () => 100,
    days: 200,
    seed: 11,
  });
  const big = t.positions[70];
  Object.assign(big, {
    avgPrice: 0.05,
    sharesBought: 400_000,
    won: true,
    realizedPnl: 400_000 * 0.95,
  });
  return { ...withPace(t), copyReplays: replaysFrom(t) };
};

/** Buys 95¢ favorites: 95% win rate that is exactly what prices implied — no edge. */
export const favoriteBuyer = () => {
  const t = generateTrader({
    wallet: "0xfav",
    n: 300,
    price: () => 0.95,
    winProb: (p) => p,
    shares: () => 1000,
    days: 240,
    seed: 3,
  });
  return { ...t, copyReplays: replaysFrom(t) };
};

/** Profitable high-frequency bot: thousands of trades a day, holds for minutes. */
export const hftBot = () => {
  const t = generateTrader({
    wallet: "0xbot",
    n: 400,
    price: (_i, r) => 0.3 + r() * 0.4,
    winProb: (p) => p + 0.08,
    shares: () => 500,
    days: 200,
    holdHours: 0.05,
    seed: 5,
    tradeCount: 900_000,
  });
  return { ...t, copyReplays: replaysFrom(t) };
};

/** Pure luck: outcomes drawn from the prices it paid. */
export const coinFlipper = (seed = 19) => {
  const t = generateTrader({
    wallet: `0xflip${seed}`,
    n: 150,
    price: (_i, r) => 0.2 + r() * 0.6,
    winProb: (p) => p,
    shares: () => 300,
    days: 240,
    seed,
  });
  return { ...t, copyReplays: replaysFrom(t) };
};
