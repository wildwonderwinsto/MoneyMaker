/**
 * Screening (owner rework, 2026-12-03): Stage 1 pace and weekly consistency, Stage 2
 * position metrics over the window, Stage 3 copy return, and the hard/soft verdict.
 */
import { describe, expect, it } from "vitest";

import { DEFAULT_SCORING_CONFIG as cfg } from "@/lib/scoring/config";
import {
  computeMetrics,
  concentration,
  copyRoiStats,
  isCopyablePosition,
  paceMetrics,
  skillZ,
  type PnlPointRecord,
  type PositionRecord,
} from "@/lib/scoring/metrics";
import { scoreTrader, verdict } from "@/lib/scoring/score";
import { mean, normalCdf, wilsonLowerBound } from "@/lib/scoring/stats";

import {
  coinFlipper,
  COPY_FILTER,
  favoriteBuyer,
  hftBot,
  NOW,
  oneHitWonder,
  steadyGrinder,
  wentQuiet,
} from "./fixtures/traders";

const DAY = 86_400;
const failed = (r: ReturnType<typeof scoreTrader>) =>
  r.checks.filter((c) => !c.ok).map((c) => c.code);

describe("stats", () => {
  it("normalCdf matches known values", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3);
  });
  it("wilson lower bound is below the raw rate", () => {
    expect(wilsonLowerBound(7, 10)).toBeLessThan(0.7);
  });
});

describe("Stage 1: paceMetrics", () => {
  /** One point a day for `days` days; `trades(d)` fills on day d (0 = oldest). */
  function series(days: number, trades: (d: number) => number, pnl: (d: number) => number) {
    const out: PnlPointRecord[] = [];
    let count = 0;
    for (let d = 0; d <= days; d++) {
      count += trades(d);
      out.push({ ts: NOW - (days - d) * DAY, pnl: pnl(d), tradeCount: count });
    }
    return out;
  }

  it("counts active days, active weeks and the last trade from the trade count", () => {
    // Trades every other day for 100 days, then nothing for the last 3.
    const pts = series(
      100,
      (d) => (d % 2 === 0 && d <= 97 ? 2 : 0),
      (d) => d * 10,
    );
    const p = paceMetrics(pts, NOW, 90);
    expect(p.daysSinceTrade).toBeCloseTo(4, 0);
    expect(p.activeWeeks4).toBe(4);
    expect(p.activeDays30).toBeGreaterThanOrEqual(13);
    expect(p.activeDays30).toBeLessThanOrEqual(15);
    expect(p.trades30d).toBe(p.activeDays30 * 2);
    expect(p.tradesPerWeek).toBeCloseTo((p.trades30d / 30) * 7, 6);
  });

  it("a trader who goes dark for weeks shows few active weeks and an old last trade", () => {
    const pts = series(
      100,
      (d) => (d < 70 ? 3 : 0),
      (d) => Math.min(d, 70) * 10,
    );
    const p = paceMetrics(pts, NOW, 90);
    expect(p.daysSinceTrade).toBeGreaterThan(29);
    expect(p.activeWeeks4).toBe(0);
    expect(p.activeDays30).toBe(0);
  });

  it("weekly results: profitable share of active weeks, and the window's P&L", () => {
    // Up 100 a day, but the 3rd-newest week loses 1,400.
    const pts = series(
      120,
      () => 1,
      (d) => d * 100 - (d >= 106 ? 2100 : 0),
    );
    const p = paceMetrics(pts, NOW, 90);
    expect(p.activeWeeks12).toBe(12);
    expect(p.profitableWeeks12).toBe(11);
    expect(p.profitableWeeksPct).toBeCloseTo(11 / 12, 6);
    expect(p.pnl30d).toBe(3000 - 2100);
    expect(p.pnlWindow).toBe(9000 - 2100);
    expect(p.maxDrawdownWindow).toBe(2100 - 100);
    expect(p.recoveryWindow).toBeCloseTo(6900 / 2000, 6);
  });

  it("no trade count = no trades seen (null last trade), not a crash", () => {
    const p = paceMetrics(
      [
        { ts: NOW - 2 * DAY, pnl: 0, tradeCount: null },
        { ts: NOW - DAY, pnl: 5, tradeCount: null },
      ],
      NOW,
      90,
    );
    expect(p.lastTradeAt).toBeNull();
    expect(p.daysSinceTrade).toBeNull();
    expect(p.pnl30d).toBe(5);
  });

  it("an empty series has no P&L (null), so the profit checks fail", () => {
    const p = paceMetrics([], NOW, 90);
    expect(p.pnl30d).toBeNull();
    expect(p.pnlWindow).toBeNull();
    expect(p.profitableWeeksPct).toBeNull();
  });
});

describe("Stage 2 building blocks", () => {
  const pos = (over: Partial<PositionRecord>): PositionRecord => ({
    conditionId: "c",
    tokenId: "t",
    eventId: null,
    category: null,
    avgPrice: 0.5,
    sharesBought: 100,
    realizedPnl: 0,
    unrealizedPnl: 0,
    closed: true,
    won: null,
    firstEntryAt: NOW - DAY,
    lastActivityAt: NOW,
    ...over,
  });

  it("skillZ is ~0 when outcomes match prices and positive with real edge", () => {
    const fair = coinFlipper(3).positions;
    expect(Math.abs(skillZ(fair, cfg).z!)).toBeLessThan(2.5);
    expect(skillZ(steadyGrinder().positions, cfg).z!).toBeGreaterThan(3);
  });

  it("concentration measures share of gross profit per market", () => {
    const c = concentration([
      pos({ conditionId: "a", realizedPnl: 60 }),
      pos({ conditionId: "b", realizedPnl: 30 }),
      pos({ conditionId: "c", realizedPnl: 10 }),
      pos({ conditionId: "d", realizedPnl: -50 }),
    ]);
    expect(c.topMarketShare).toBeCloseTo(0.6);
    expect(c.top3Share).toBeCloseTo(1);
    expect(c.worstMarketLoss).toBe(-50);
  });

  it("a copyable bet is big enough, inside the engine's price band, not a combo or in play", () => {
    expect(isCopyablePosition(pos({}), COPY_FILTER)).toBe(true);
    expect(isCopyablePosition(pos({ sharesBought: 10 }), COPY_FILTER)).toBe(false); // $5
    expect(isCopyablePosition(pos({ avgPrice: 0.95 }), COPY_FILTER)).toBe(false);
    expect(isCopyablePosition(pos({ conditionId: `0xabc${"0".repeat(24)}` }), COPY_FILTER)).toBe(
      false,
    );
    expect(
      isCopyablePosition(pos({ gameStartAt: NOW - 2 * DAY, firstEntryAt: NOW - DAY }), COPY_FILTER),
    ).toBe(false);
  });

  it("only the window counts: a great year ago doesn't rescue a bad quarter", () => {
    const old = pos({
      conditionId: "old",
      won: true,
      realizedPnl: 5000,
      firstEntryAt: NOW - 300 * DAY,
      lastActivityAt: NOW - 299 * DAY,
    });
    const recent = pos({ conditionId: "new", won: false, realizedPnl: -50 });
    const g = steadyGrinder();
    const m = computeMetrics({ ...g, positions: [old, recent] }, cfg);
    expect(m.nResolved).toBe(1);
    expect(m.totalPnl).toBe(-50);
  });

  it("copy return is stake-weighted with a standard error", () => {
    const s = copyRoiStats([
      { delayedPrice: 0.5, exitValue: 1, weight: 1 },
      { delayedPrice: 0.5, exitValue: 0, weight: 3 },
    ])!;
    expect(s.mean).toBeCloseTo((1 * 1 + 3 * -1) / 4);
    expect(s.se).toBeGreaterThan(0);
    expect(s.nEff).toBeCloseTo(16 / 10);
  });
});

describe("verdicts on the fixture traders", () => {
  it("QUALIFIES the steady grinder on every check", () => {
    const r = scoreTrader(computeMetrics(steadyGrinder(), cfg), cfg);
    expect(failed(r)).toEqual([]);
    expect(r.qualified).toBe(true);
    expect(r.score).toBeGreaterThan(50);
  });

  it("FAILS the one-hit wonder on the hard biggest-win check", () => {
    const r = scoreTrader(computeMetrics(oneHitWonder(), cfg), cfg);
    expect(failed(r)).toContain("top_market");
    expect(r.qualified).toBe(false);
  });

  it("FAILS the 95¢ favourite buyer: no edge, and the engine can't copy those prices", () => {
    const r = scoreTrader(computeMetrics(favoriteBuyer(), cfg), cfg);
    expect(failed(r)).toEqual(expect.arrayContaining(["edge", "copyable_count", "copyable_share"]));
    expect(r.qualified).toBe(false);
  });

  it("FAILS the high-frequency bot (bot and hold time are hard)", () => {
    const r = scoreTrader(computeMetrics(hftBot(), cfg), cfg);
    expect(failed(r)).toEqual(expect.arrayContaining(["bot_activity", "hold_time"]));
    expect(r.qualified).toBe(false);
  });

  it("does not qualify most lucky coin flippers", () => {
    const passes = [19, 23, 29, 31, 37, 41, 43, 47].filter(
      (s) => scoreTrader(computeMetrics(coinFlipper(s), cfg), cfg).qualified,
    );
    expect(passes.length).toBeLessThanOrEqual(1);
  });

  it("FAILS a trader who stopped trading 10 days ago (hard), however good before", () => {
    const r = scoreTrader(computeMetrics(wentQuiet(10), cfg), cfg);
    expect(failed(r)).toContain("last_trade_hard");
    expect(r.qualified).toBe(false);
  });

  it("is deterministic run to run", () => {
    const a = scoreTrader(computeMetrics(steadyGrinder(), cfg), cfg);
    const b = scoreTrader(computeMetrics(steadyGrinder(), cfg), cfg);
    expect(a).toEqual(b);
  });
});

describe("the verdict: hard checks and the soft-miss leeway", () => {
  const base = scoreTrader(computeMetrics(steadyGrinder(), cfg), cfg).checks;
  const breakSoft = (codes: string[]) =>
    base.map((c) => (codes.includes(c.code) ? { ...c, ok: false } : c));

  it("one soft miss still qualifies (owner: 'some leeway'); two don't", () => {
    expect(verdict(breakSoft(["active_days"]), cfg).qualified).toBe(true);
    expect(verdict(breakSoft(["active_days", "top3_markets"]), cfg).qualified).toBe(false);
    expect(
      verdict(breakSoft(["active_days", "top3_markets"]), { ...cfg, maxSoftMisses: 2 }).qualified,
    ).toBe(true);
  });

  it("any hard failure disqualifies", () => {
    for (const code of [
      "last_trade_hard",
      "pnl_30d",
      "sample",
      "win_rate",
      "top_market",
      "copy_return",
      "copy_loss",
    ])
      expect(verdict(breakSoft([code]), cfg).qualified).toBe(false);
  });

  it("a stage's verdict only looks at that stage and earlier ones", () => {
    const noCopy = breakSoft(["copy_return"]);
    expect(verdict(noCopy, cfg, 2).qualified).toBe(true);
    expect(verdict(noCopy, cfg, 3).qualified).toBe(false);
  });

  it("every check says which stage it belongs to and whether it is hard", () => {
    for (const c of base) {
      expect([1, 2, 3]).toContain(c.stage);
      expect(typeof c.hard).toBe("boolean");
    }
    expect(new Set(base.map((c) => c.code)).size).toBe(base.length);
  });

  it("no replay yet: the copy check fails (not measured), so nobody qualifies unreplayed", () => {
    const g = steadyGrinder();
    const r = scoreTrader(computeMetrics({ ...g, copyReplays: null }, cfg), cfg);
    expect(failed(r)).toEqual(["copy_return"]);
    expect(r.qualified).toBe(false);
  });

  it("a replay that clearly loses fails both copy checks", () => {
    const g = steadyGrinder();
    const losing = g.positions.map(() => ({ delayedPrice: 0.5, exitValue: 0.3, weight: 100 }));
    const r = scoreTrader(computeMetrics({ ...g, copyReplays: losing }, cfg), cfg);
    expect(failed(r)).toEqual(expect.arrayContaining(["copy_return", "copy_loss"]));
  });

  it("fewer replays than the minimum = not measured", () => {
    const g = steadyGrinder();
    const m = computeMetrics({ ...g, copyReplays: g.copyReplays!.slice(0, 5) }, cfg);
    expect(m.copyRoi).toBeNull();
    expect(m.nCopyReplays).toBe(5);
  });
});

describe("helpers", () => {
  it("mean of an empty list is 0", () => {
    expect(mean([])).toBe(0);
  });
});
