/**
 * The Recommended tab's forward log (src/lib/forward-log.ts, src/lib/jobs/forward.ts): a
 * forecast is saved once a week and graded 37 days later against what the picked traders'
 * bets really made, from stored positions or, when those are gone or stale, fetched ones.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Db } from "@/lib/db/client";
import {
  follows,
  forecastLog,
  traderPositions,
  traders,
  traderScores,
  type ForecastPick,
} from "@/lib/db/schema";
import {
  GRADE_AFTER_DAYS,
  gradePicks,
  HORIZON_DAYS,
  MIN_FOR_VERDICT,
  nonOverlapping,
  summarize,
  type ForecastLogRow,
} from "@/lib/forward-log";
import { gradeDue, logForecast, runForwardLog } from "@/lib/jobs/forward";
import type { PositionRecord } from "@/lib/scoring/metrics";

import { createTestDb } from "./helpers/db";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());

const DAY = 86_400_000;
const T0 = new Date("2026-06-01T12:00:00Z");
const filter = { minUsd: 25, minPrice: 0.03, maxPrice: 0.92, skipInPlay: true };
const W = (i: number) => `0x${String(i).padStart(40, "0")}`;

/** A finished $50 bet at 50¢ opened `day` days after T0, returning `ret` per $. */
function bet(day: number, ret: number, open = false): PositionRecord {
  return {
    conditionId: `c${day}${ret}`,
    tokenId: `t${day}${ret}${Math.random()}`,
    eventId: null,
    category: null,
    avgPrice: 0.5,
    sharesBought: 100,
    realizedPnl: open ? 0 : 50 * ret,
    unrealizedPnl: open ? 50 * ret : 0,
    closed: !open,
    won: null,
    firstEntryAt: (T0.getTime() + day * DAY) / 1000,
    lastActivityAt: (T0.getTime() + (day + 1) * DAY) / 1000,
  };
}

const pick = (wallet: string, weight = 1): ForecastPick => ({
  wallet,
  weight,
  stakeUsd: 20,
  expectedProfit: 10,
  profitSd: 30,
  chanceUp: 0.6,
});

describe("gradePicks", () => {
  it("prices each pick's next 30 days at its weight and stake, after the copy drag", () => {
    const positions = new Map([
      // Inside the window: +20% and 0%; before it and after it don't count.
      [W(1), { source: "stored" as const, list: [bet(1, 0.2), bet(5, 0), bet(-3, 1), bet(31, 1)] }],
      // Still open: marked at the last price and counted as open.
      [W(2), { source: "fetched" as const, list: [bet(2, -0.5, true)] }],
    ]);
    const { results, actualProfit } = gradePicks(
      [pick(W(1), 2), pick(W(2)), pick(W(3))],
      positions,
      T0,
      filter,
      0.05,
    );
    // W1: 2 bets, (0.2 + 0) / 2 − 0.05 = 0.05 per $; 2 × $20 × 2 bets × 0.05 = $4.
    expect(results[0]).toMatchObject({ bets: 2, open: 0, source: "stored" });
    expect(results[0].profit).toBeCloseTo(4);
    // W2: 1 open bet at −55% after drag: $20 × −0.55.
    expect(results[1]).toMatchObject({ bets: 1, open: 1, source: "fetched" });
    expect(results[1].profit).toBeCloseTo(-11);
    // W3 has no data at all.
    expect(results[2]).toMatchObject({ bets: 0, profit: 0, source: "missing" });
    expect(actualProfit).toBeCloseTo(-7);
  });

  it("skips bets the copy filter wouldn't take", () => {
    const tiny = { ...bet(1, 1), sharesBought: 10 }; // $5 < $25 minimum
    const { results } = gradePicks(
      [pick(W(1))],
      new Map([[W(1), { source: "stored" as const, list: [tiny] }]]),
      T0,
      filter,
      0,
    );
    expect(results[0].bets).toBe(0);
  });
});

/** A graded log row: made `day` days after T0 with forecast e ± sd and actual a. */
function row(day: number, e: number, sd: number, actual: number | null, id = day): ForecastLogRow {
  const madeAt = new Date(T0.getTime() + day * DAY);
  return {
    id,
    madeAt,
    dueAt: new Date(madeAt.getTime() + HORIZON_DAYS * DAY),
    equity: 1000,
    expectedProfit: e,
    profitSd: sd,
    chanceUp: 0.6,
    badMonth: e - sd,
    goodMonth: e + 2 * sd,
    picks: [pick(W(1))],
    model: { copyDrag: 0.038 },
    copyFilter: filter,
    gradedAt: actual == null ? null : new Date(madeAt.getTime() + 37 * DAY),
    actualProfit: actual,
    results: actual == null ? null : [],
  };
}

describe("nonOverlapping", () => {
  it("keeps forecasts whose 30 days don't share any time, earliest first", () => {
    const rows = [0, 7, 14, 30, 37, 61].map((d) => row(d, 0, 1, 0));
    expect(nonOverlapping(rows).map((r) => r.id)).toEqual([0, 30, 61]);
  });
});

describe("summarize", () => {
  it("waits before anything is graded, and says when the first grade comes", () => {
    const s = summarize([row(0, 10, 30, null)]);
    expect(s.verdict).toBe("waiting");
    expect(s.nextGradeAt).toEqual(new Date(T0.getTime() + (HORIZON_DAYS + GRADE_AFTER_DAYS) * DAY));
  });

  it("calls it too early with fewer than six separate months", () => {
    const rows = Array.from({ length: MIN_FOR_VERDICT - 1 }, (_, i) => row(i * 30, 10, 30, 40));
    expect(summarize(rows).verdict).toBe("too_early");
  });

  // Forecast +10 at 60% up, range −20 … +70.
  const months = (actuals: number[]) => actuals.map((a, i) => row(i * 30, 10, 30, a));

  it("is on track when months are up about as often as forecast, inside the range", () => {
    // 6 of 10 up (6 expected), 1 below and 1 above the range.
    const s = summarize(months([5, 40, -10, 30, -5, 60, -15, 20, -30, 80]));
    expect(s.verdict).toBe("on_track");
    expect(s).toMatchObject({ independent: 10, up: 6, below: 1, above: 1 });
    expect(s.expectedUp).toBeCloseTo(6);
    expect(s.upZ).toBeCloseTo(0);
  });

  it("flags forecasts that are up less, or more, often than promised", () => {
    // 1 of 10 up when 6 were expected: z = (1 − 6) / √2.4 ≈ −3.2.
    const low = summarize(months([5, -1, -2, -3, -4, -5, -6, -7, -8, -9]));
    expect(low.upZ).toBeLessThan(-3);
    expect(low.verdict).toBe("too_optimistic");
    const high = summarize(months(Array(12).fill(30)));
    expect(high.verdict).toBe("too_cautious");
  });

  it("flags a range that real months keep breaking", () => {
    // Up 6 of 10 as promised, but 6 of 10 outside −20 … +70 (2 expected).
    const s = summarize(months([100, 100, 100, -50, -50, -50, 30, 30, 30, -5]));
    expect(s.upZ).toBeCloseTo(0);
    expect(s.verdict).toBe("too_narrow");
  });

  it("counts only separate months as evidence, but every graded forecast in the totals", () => {
    // Weekly forecasts: 8 graded, but only 2 whose months don't overlap.
    const rows = Array.from({ length: 8 }, (_, i) => row(i * 7, 50, 30, 20));
    const s = summarize(rows);
    expect(s.graded).toBe(8);
    expect(s.independent).toBe(2);
    expect(s.verdict).toBe("too_early");
    expect(s.actualTotal).toBe(160);
    expect(s.forecastTotal).toBe(400);
  });
});

/** A trader in Discover whose year-long record has a clear edge. */
async function addTrader(wallet: string, edge = 0.15) {
  await db.insert(traders).values({ wallet, surfacedAt: new Date() });
  await db.insert(traderScores).values({
    wallet,
    score: 50,
    metrics: {
      longEdge: edge,
      longEdgeSe: 0.03,
      longEdgeNEff: 100,
      longBets: 100,
      copyableBuys30d: 30,
      medianDaysToResolve: 2,
    },
  });
}

describe("the job", () => {
  beforeEach(async () => {
    await db.delete(forecastLog);
    await db.delete(traderPositions);
    await db.delete(traderScores);
    await db.delete(follows);
    await db.delete(traders);
  });

  it("saves the tab's forecast once a week", async () => {
    await addTrader(W(1));
    await addTrader(W(2), 0.1);
    await addTrader(W(3), -0.2); // no edge: not picked

    expect(await logForecast(db, T0)).toEqual({ logged: true, picks: 2 });
    const [saved] = await db.select().from(forecastLog);
    expect(saved.picks.map((p) => p.wallet).sort()).toEqual([W(1), W(2)]);
    expect(saved.dueAt).toEqual(new Date(T0.getTime() + HORIZON_DAYS * DAY));
    expect(saved.expectedProfit).toBeGreaterThan(0);
    expect(saved.picks.every((p) => p.stakeUsd === 20 && p.weight > 0)).toBe(true);
    expect(saved.copyFilter).toEqual(filter);
    expect(saved.badMonth).toBeLessThan(saved.expectedProfit);
    expect(saved.goodMonth).toBeGreaterThan(saved.expectedProfit);

    // Six days later: not yet. Seven: the next one.
    expect((await logForecast(db, new Date(T0.getTime() + 6 * DAY))).logged).toBe(false);
    expect((await logForecast(db, new Date(T0.getTime() + 7 * DAY))).logged).toBe(true);
    expect(await db.select().from(forecastLog)).toHaveLength(2);
  });

  it("saves nothing when nobody is recommended", async () => {
    await addTrader(W(1), -0.2);
    expect(await logForecast(db, T0)).toEqual({ logged: false, picks: 0 });
  });

  async function saveOne() {
    await addTrader(W(1));
    await addTrader(W(2));
    await logForecast(db, T0);
    const [saved] = await db.select().from(forecastLog);
    return saved;
  }
  const gradeDay = new Date(T0.getTime() + (HORIZON_DAYS + GRADE_AFTER_DAYS) * DAY);

  it("grades only after the 30 days plus a week, from fresh stored or fetched positions", async () => {
    const saved = await saveOne();
    // W1 was re-checked after the 30 days: its stored bets are used.
    await db
      .update(traders)
      .set({ lastBackfillAt: new Date(T0.getTime() + 35 * DAY) })
      .where(eq(traders.wallet, W(1)));
    await db.insert(traderPositions).values({
      wallet: W(1),
      conditionId: "c1",
      tokenId: "t1",
      status: "CLOSED",
      avgPrice: 0.5,
      size: 0,
      sharesBought: 100,
      realizedPnl: 25, // +50%
      unrealizedPnl: 0,
      won: true,
      firstEntryAt: new Date(T0.getTime() + 3 * DAY),
      lastActivityAt: new Date(T0.getTime() + 4 * DAY),
    });
    // W2 wasn't: its bets are fetched.
    const fetch = vi.fn(async () => [bet(2, -0.2)]);

    const early = await gradeDue(db, new Date(gradeDay.getTime() - DAY), () => {}, fetch);
    expect(early).toEqual({ graded: 0, waiting: 0 });

    expect(await gradeDue(db, gradeDay, () => {}, fetch)).toEqual({ graded: 1, waiting: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(W(2), T0.getTime() / 1000);

    const [graded] = await db.select().from(forecastLog);
    const byWallet = Object.fromEntries(graded.results!.map((r) => [r.wallet, r]));
    expect(byWallet[W(1)]).toMatchObject({ source: "stored", bets: 1 });
    expect(byWallet[W(2)]).toMatchObject({ source: "fetched", bets: 1 });
    const w = (x: string) => saved.picks.find((p) => p.wallet === x)!.weight;
    const drag = 0.038;
    expect(byWallet[W(1)].profit).toBeCloseTo(w(W(1)) * 20 * (0.5 - drag));
    expect(byWallet[W(2)].profit).toBeCloseTo(w(W(2)) * 20 * (-0.2 - drag));
    expect(graded.actualProfit).toBeCloseTo(byWallet[W(1)].profit + byWallet[W(2)].profit);

    // Graded once only.
    expect(await gradeDue(db, new Date(gradeDay.getTime() + DAY), () => {}, fetch)).toEqual({
      graded: 0,
      waiting: 0,
    });
  });

  it("waits for a failed fetch, then grades without that trader after a month", async () => {
    await saveOne();
    const fetch = vi.fn(async () => {
      throw new Error("429");
    });
    expect(await gradeDue(db, gradeDay, () => {}, fetch)).toEqual({ graded: 0, waiting: 1 });
    const later = new Date(gradeDay.getTime() + 31 * DAY);
    expect(await gradeDue(db, later, () => {}, fetch)).toEqual({ graded: 1, waiting: 0 });
    const [graded] = await db.select().from(forecastLog);
    expect(graded.results!.every((r) => r.source === "missing")).toBe(true);
    expect(graded.actualProfit).toBe(0);
  });

  it("never fails the daily run", async () => {
    const logs: string[] = [];
    // A database that throws on every query.
    const broken = new Proxy(db, {
      get: () => {
        throw new Error("db down");
      },
    });
    expect(await runForwardLog(broken, T0, (m) => logs.push(m))).toEqual({ error: "db down" });
    expect(logs.at(-1)).toContain("forward log failed");
  });
});
