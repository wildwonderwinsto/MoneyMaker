/**
 * The screening funnel end to end (owner rework, 2026-12-03), with the Polymarket APIs
 * stubbed: who reaches Discover, who is discarded into cooldown, what a kept trader keeps.
 */
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Db } from "@/lib/db/client";
import { follows, traderPnlDaily, traderPositions, traders, traderScores } from "@/lib/db/schema";
import * as activityHistory from "@/lib/jobs/activityHistory";
import * as backfill from "@/lib/jobs/backfill";
import { DEFAULT_SCORE, funnelLine, screenWallets } from "@/lib/jobs/score";
import * as clob from "@/lib/polymarket/clob";
import * as data from "@/lib/polymarket/data";
import * as gamma from "@/lib/polymarket/gamma";
import { DEFAULT_SCORING_CONFIG as cfg } from "@/lib/scoring/config";
import type { MetricsInput } from "@/lib/scoring/metrics";

import { NOW, pointsFromPositions, steadyGrinder, wentQuiet } from "./fixtures/traders";
import { createTestDb } from "./helpers/db";

vi.mock("@/lib/polymarket/data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/polymarket/data")>()),
  getUserPnl: vi.fn(),
  getActivity: vi.fn(),
}));
vi.mock("@/lib/polymarket/clob", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/polymarket/clob")>()),
  getPriceHistory: vi.fn(),
  getMidpoints: vi.fn(),
}));
vi.mock("@/lib/polymarket/gamma", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/polymarket/gamma")>()),
  getMarketsByConditionIds: vi.fn(),
}));
vi.mock("@/lib/jobs/backfill", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jobs/backfill")>()),
  backfillTrader: vi.fn(),
  resolveMarkets: vi.fn(),
}));
vi.mock("@/lib/jobs/activityHistory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jobs/activityHistory")>()),
  recentProfile: vi.fn(),
}));

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());

const DAY = 86_400;
const GOOD = "0x00000000000000000000000000000000000000a1";
const QUIET = "0x00000000000000000000000000000000000000a2";
const DOWN = "0x00000000000000000000000000000000000000a3";

/** Each wallet's synthetic history, as the stubbed APIs serve it. */
const histories = new Map<string, MetricsInput>();
/** Wallets whose replayed copies win (else every copy loses). */
const copyWins = new Set<string>();

const apiPoints = (input: MetricsInput) =>
  pointsFromPositions(input.positions, NOW - 200 * DAY).map((p) => ({
    timestamp: p.ts,
    realized_pnl: p.pnl,
    unrealized_pnl: 0,
    position_pnl: p.pnl,
    trade_count: p.tradeCount,
  }));

/** 30 copyable buys in the last 50 days: wallet-tagged ids so the outcome is known. */
const trades = (wallet: string) =>
  Array.from({ length: 30 }, (_, i) => ({
    proxy_wallet: wallet,
    timestamp: NOW - (5 + i * 1.5) * DAY,
    condition_id: `${wallet}-gc${i}`,
    type: "TRADE",
    size: 200,
    usdc_size: 100,
    transaction_hash: `0x${wallet}${i}`,
    price: 0.5,
    token_id: `${wallet}-gt${i}`,
    side: "BUY",
    outcome_index: 0,
    title: null,
    slug: null,
  }));

async function storePositions(wallet: string) {
  const input = histories.get(wallet)!;
  await db
    .insert(traderPositions)
    .values(
      input.positions.map((p) => ({
        wallet,
        conditionId: p.conditionId,
        tokenId: p.tokenId,
        eventId: p.eventId,
        category: p.category,
        status: "CLOSED",
        avgPrice: p.avgPrice,
        size: 0,
        sharesBought: p.sharesBought,
        totalCost: p.sharesBought * p.avgPrice,
        realizedPnl: p.realizedPnl,
        unrealizedPnl: 0,
        won: p.won,
        firstEntryAt: new Date(p.firstEntryAt! * 1000),
        lastActivityAt: new Date(p.lastActivityAt! * 1000),
      })),
    )
    .onConflictDoNothing();
  await db.update(traders).set({ lastBackfillAt: new Date() }).where(eq(traders.wallet, wallet));
}

const profile = (wallet: string) => ({
  wallet,
  tradeCount: 480,
  marketsTraded: 160,
  joinedAt: new Date((NOW - 400 * DAY) * 1000),
});
const run = (keep: string[], fresh: string[], opts = DEFAULT_SCORE) =>
  screenWallets(db, cfg, opts, () => {}, {
    keep,
    fresh,
    profiles: new Map([...keep, ...fresh].map((w) => [w, profile(w)])),
  });

beforeEach(() => {
  // Dates only: the funnel measures against "now"; timers stay real for PGlite.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  histories.set(GOOD, steadyGrinder());
  histories.set(QUIET, wentQuiet(20));
  copyWins.clear();
  copyWins.add(GOOD);

  vi.mocked(data.getUserPnl).mockImplementation(async ({ user }) => {
    if (user === DOWN) throw new Error("HTTP 503");
    return apiPoints(histories.get(user)!);
  });
  vi.mocked(backfill.backfillTrader).mockImplementation(async (_db, wallet) => {
    await storePositions(wallet);
    return { positions: histories.get(wallet)!.positions.length, pnlPoints: 0 };
  });
  vi.mocked(backfill.resolveMarkets).mockResolvedValue({ fetched: 0, resolved: 0 });
  vi.mocked(activityHistory.recentProfile).mockResolvedValue({
    tradesPerDay: 2,
    redeemMergeShare: 0,
    rows: 60,
  });
  vi.mocked(data.getActivity).mockImplementation(async ({ user }) => ({
    data: trades(user!),
    pagination: { has_more: false, next_cursor: null },
  }));
  vi.mocked(gamma.getMarketsByConditionIds).mockImplementation(async (ids) =>
    ids.map((id) =>
      gamma.GammaMarket.parse({
        id,
        question: "Q?",
        conditionId: id,
        closed: true,
        // Copies of GOOD win 7 in 10; anyone else's lose.
        outcomePrices: JSON.stringify(
          copyWins.has(id.split("-")[0]) && Number(id.split("gc")[1]) % 10 < 7
            ? ["1", "0"]
            : ["0", "1"],
        ),
      }),
    ),
  );
  vi.mocked(clob.getMidpoints).mockResolvedValue(new Map());
  vi.mocked(clob.getPriceHistory).mockImplementation(async (_t, o) => [
    { t: o.startTs! + cfg.copyDelaySeconds + 10, p: 0.5 },
  ]);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.clearAllMocks();
  await db.delete(follows);
  await db.delete(traderScores);
  await db.delete(traderPositions);
  await db.delete(traderPnlDaily);
  await db.delete(traders);
});

const traderRow = async (w: string) =>
  (await db.select().from(traders).where(eq(traders.wallet, w)))[0];

describe("screenWallets", () => {
  it("puts a steady, copyable trader in Discover and discards the rest into cooldown", async () => {
    const r = await run([], [GOOD, QUIET]);
    expect(r.qualified).toEqual([GOOD]);
    expect(r.failed).toEqual([QUIET]);
    expect(r.funnel).toMatchObject({
      screened: 2,
      stage1: { entered: 2, passed: 1 },
      stage2: { entered: 1, passed: 1 },
      stage3: { entered: 1, passed: 1 },
      qualified: 1,
    });
    // The quiet one stopped at Stage 1: one P&L call, no history download.
    expect(r.funnel.stage1.fails.last_trade_hard).toBe(1);
    expect(vi.mocked(backfill.backfillTrader).mock.calls.map((c) => c[1])).toEqual([GOOD]);
    expect(funnelLine(r.funnel)).toBe("2 screened → 1 active & consistent → 1 clean → 1 copyable");

    const good = await traderRow(GOOD);
    expect(good.surfacedAt).not.toBeNull();
    const [score] = await db.select().from(traderScores).where(eq(traderScores.wallet, GOOD));
    expect(score.qualified).toBe(true);
    expect(score.score).toBeGreaterThan(0);
    expect(score.metrics.copyDelaySeconds).toBe(cfg.copyDelaySeconds);

    // Failed: a slim row stamped with the check, no research data, not shown.
    const quiet = await traderRow(QUIET);
    expect(quiet.lastCheckedAt).not.toBeNull();
    expect(quiet.surfacedAt).toBeNull();
    const rows = await db
      .select()
      .from(traderScores)
      .where(inArray(traderScores.wallet, [QUIET]));
    expect(rows).toHaveLength(0);
  });

  it("fails a trader whose copies lose money at Stage 3, and deletes their downloaded history", async () => {
    copyWins.clear();
    const r = await run([], [GOOD]);
    expect(r.qualified).toEqual([]);
    expect(r.funnel.stage3.fails.copy_return).toBe(1);
    expect(
      await db.select().from(traderPositions).where(eq(traderPositions.wallet, GOOD)),
    ).toHaveLength(0);
    expect((await traderRow(GOOD)).surfacedAt).toBeNull();
  });

  it("leaves Stage 2 survivors over the replay budget for tomorrow, without a cooldown", async () => {
    const r = await run([], [GOOD], { ...DEFAULT_SCORE, replayBudget: 0 });
    expect(r.funnel.pending).toBe(1);
    expect(r.failed).toEqual([]);
    const row = await traderRow(GOOD);
    expect(row.lastCheckedAt).toBeNull();
    expect(row.surfacedAt).toBeNull();
  });

  it("counts a failed fetch as an error, not a verdict", async () => {
    const r = await run([], [GOOD, DOWN]);
    expect(r.errors).toBe(1);
    expect(r.funnel.errors).toBe(1);
    expect(r.failed).not.toContain(DOWN);
    expect(r.qualified).toEqual([GOOD]);
  });

  it("a followed trader who now fails keeps everything, with the failed checks marked", async () => {
    // Owner decision C (2026-12-03): followed traders who go bad get warnings only.
    await db.insert(traders).values({ wallet: QUIET });
    await db.insert(follows).values({ wallet: QUIET });
    const r = await run([QUIET], []);
    expect(r.failed).toEqual([]);
    expect(r.funnel.screened).toBe(0);
    expect(r.funnel.rechecked).toBe(1);
    const [score] = await db.select().from(traderScores).where(eq(traderScores.wallet, QUIET));
    expect(score.qualified).toBe(false);
    expect(score.checks.find((c) => c.code === "last_trade_hard")?.ok).toBe(false);
    expect(
      await db.select().from(traderPositions).where(eq(traderPositions.wallet, QUIET)),
    ).not.toHaveLength(0);
  });

  it("reuses a kept trader's recent copy replay instead of spending budget on it", async () => {
    await run([], [GOOD]);
    vi.mocked(data.getActivity).mockClear();
    vi.setSystemTime((NOW + DAY) * 1000);
    const r = await run([GOOD], []);
    expect(data.getActivity).not.toHaveBeenCalled();
    const [score] = await db.select().from(traderScores).where(eq(traderScores.wallet, GOOD));
    expect(score.metrics.nCopyReplays).toBe(30);
    expect(r.funnel.rechecked).toBe(1);
  });
});
