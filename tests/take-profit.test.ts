/**
 * Take profit: once equity is the set % above its base, the engine sells everything, then
 * pauses new buys (or keeps copying with a higher target), and Resume re-arms it.
 */
import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDefaultAccount, loadAccountState } from "@/lib/copy/account";
import { DEFAULT_RISK_CONFIG, RiskConfigSchema, type RiskConfig } from "@/lib/copy/config";
import { decideBuy, type LeaderTrade } from "@/lib/copy/engine";
import {
  loadTakeProfit,
  readTakeProfitState,
  resumeAfterTakeProfit,
  takeProfitStatus,
  TakeProfitStateSchema,
  writeTakeProfitState,
} from "@/lib/copy/take-profit";
import { runStreamBatch, runTick } from "@/lib/copy/tick";
import type { Db } from "@/lib/db/client";
import { follows, paperAccounts, paperPositions, signals } from "@/lib/db/schema";
import { codeFromReason, explain } from "@/lib/explain";
import * as clob from "@/lib/polymarket/clob";
import * as gamma from "@/lib/polymarket/gamma";
import { writeSetting } from "@/lib/settings";

import { TakeProfitCard } from "@/components/take-profit-card";
import type { TakeProfitView } from "@/lib/queries";

import { createTestDb } from "./helpers/db";

vi.mock("@/app/actions", () => ({ resumeCopyingAction: vi.fn() }));

vi.mock("@/lib/polymarket/clob", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/polymarket/clob")>()),
  getBook: vi.fn(),
  getMidpoints: vi.fn(),
}));
vi.mock("@/lib/polymarket/gamma", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/polymarket/gamma")>()),
  getMarketsByConditionIds: vi.fn(),
}));

const LEADER = "0xleader";
const COND = "0xcond";
const YES = "111";
const NO = "222";
let t0 = Math.floor(Date.now() / 1000);
let db: Db;
let close: () => Promise<void>;

const market = () =>
  gamma.GammaMarket.parse({
    id: "1",
    question: "Q",
    conditionId: COND,
    slug: "q",
    endDate: new Date((t0 + 7 * 86_400) * 1000).toISOString(),
    closed: false,
    outcomes: '["Yes","No"]',
    outcomePrices: '["0.5","0.5"]',
    clobTokenIds: `["${YES}","${NO}"]`,
  });
const book = (tokenId: string, bid: number) => ({
  tokenId,
  asks: [{ price: Math.min(0.99, bid + 0.01), size: 10_000 }],
  bids: [{ price: bid, size: 10_000 }],
  tickSize: 0.01,
  minOrderSize: 1,
  timestamp: Date.now(),
});

/** Marks the Yes side at `mid` and lets it sell at one cent under. */
function priceAt(mid: number) {
  vi.mocked(clob.getMidpoints).mockResolvedValue(new Map([[YES, mid]]));
  vi.mocked(clob.getBook).mockImplementation(async (id: string) => book(id, mid - 0.01));
}

async function risk(over: Partial<RiskConfig>) {
  await writeSetting(db, "risk", { ...DEFAULT_RISK_CONFIG, ...over });
}

/** $1,000 account: $800 cash + 500 Yes shares bought at 40Â¢ ($200). */
async function seed() {
  const account = await ensureDefaultAccount(db);
  await db.update(paperAccounts).set({ cash: 800 }).where(eq(paperAccounts.id, account.id));
  await db.insert(paperPositions).values({
    accountId: account.id,
    sourceWallet: LEADER,
    conditionId: COND,
    tokenId: YES,
    outcome: "Yes",
    shares: 500,
    avgPrice: 0.4,
    costBasis: 200,
    currentPrice: 0.4,
  });
  return account;
}

const housekeeping = () => runTick(db, Date.now(), { copy: false });
const openCount = async () =>
  (await db.select().from(paperPositions).where(eq(paperPositions.status, "open"))).length;

beforeEach(async () => {
  t0 = Math.floor(Date.now() / 1000);
  ({ db, close } = await createTestDb());
  await db.insert(follows).values({ wallet: LEADER });
  vi.mocked(gamma.getMarketsByConditionIds).mockResolvedValue([market()]);
  priceAt(0.4);
});
afterEach(async () => {
  await close();
  vi.clearAllMocks();
});

describe("take-profit status", () => {
  const account = { startingBalance: 1000, resetAt: null };
  const empty = TakeProfitStateSchema.parse({});

  it("is off at 0 and the default; the target is measured from the starting balance", () => {
    expect(DEFAULT_RISK_CONFIG.takeProfitPct).toBe(0);
    expect(DEFAULT_RISK_CONFIG.takeProfitThen).toBe("continue");
    expect(takeProfitStatus({ takeProfitPct: 0 }, account, empty)).toMatchObject({
      on: false,
      target: null,
      paused: false,
    });
    const on = takeProfitStatus({ takeProfitPct: 0.2 }, account, empty);
    expect(on.base).toBe(1000);
    expect(on.target).toBeCloseTo(1200, 9);
  });

  it("ignores state written before the account was last reset", () => {
    const state = TakeProfitStateSchema.parse({
      base: 1500,
      at: "2026-01-01T00:00:00.000Z",
      pausedAt: "2026-01-01T00:00:00.000Z",
    });
    const before = takeProfitStatus({ takeProfitPct: 0.2 }, account, state);
    expect(before).toMatchObject({ base: 1500, paused: true });
    const reset = { startingBalance: 2000, resetAt: new Date("2026-02-01T00:00:00Z") };
    const after = takeProfitStatus({ takeProfitPct: 0.2 }, reset, state);
    expect(after).toMatchObject({ base: 2000, paused: false });
    expect(after.target).toBeCloseTo(2400, 9);
  });

  it("rejects nonsense percentages", () => {
    expect(RiskConfigSchema.safeParse({ takeProfitPct: -0.1 }).success).toBe(false);
    expect(RiskConfigSchema.safeParse({ takeProfitPct: 11 }).success).toBe(false);
  });
});

describe("take profit in the engine", () => {
  it("does nothing below the target, and nothing when off", async () => {
    await seed();
    await risk({ takeProfitPct: 0.2 });
    priceAt(0.79); // equity 800 + 395 = 1,195 < 1,200
    expect((await housekeeping()).tookProfit).toBeUndefined();
    expect(await openCount()).toBe(1);

    await risk({ takeProfitPct: 0 });
    priceAt(0.95); // equity 1,275, but it's off
    expect((await housekeeping()).tookProfit).toBeUndefined();
    expect(await openCount()).toBe(1);
  });

  it("sells everything at the target (equity 1,000 â†’ 1,200) and pauses copying", async () => {
    const account = await seed();
    await risk({ takeProfitPct: 0.2, takeProfitThen: "pause" });
    priceAt(0.81); // equity 800 + 405 = 1,205
    const stats = await housekeeping();
    expect(stats.tookProfit).toMatchObject({ sold: 1, left: 0, target: 1200 });
    // What selling fetched (at the 80¢ bid), not the 1,205 equity at midpoints.
    expect(stats.tookProfit!.equity).toBeCloseTo(1200, 6);
    expect(await openCount()).toBe(0);
    // Sold at the 80Â¢ bid: 800 + 500 Ã— 0.80 = 1,200 in cash.
    const state = await loadAccountState(db, account.id);
    expect(state.cash).toBeCloseTo(1200, 6);
    expect(stats.tookProfit!.equityAfter).toBeCloseTo(1200, 6);

    const tp = await loadTakeProfit(db, { takeProfitPct: 0.2 }, account);
    expect(tp.paused).toBe(true);
    // Doesn't fire again while paused.
    expect((await housekeeping()).tookProfit).toBeUndefined();
  });

  it("waits while selling would fetch less than the target, even if equity is past it", async () => {
    const account = await seed();
    await risk({ takeProfitPct: 0.2 });
    priceAt(0.81); // equity 1,205 at the midpoint...
    vi.mocked(clob.getBook).mockImplementation(async (id: string) => book(id, 0.7)); // ...bid 70¢
    expect((await housekeeping()).tookProfit).toBeUndefined();
    expect(await openCount()).toBe(1);
    // Selling would fetch 800 + 500 × 0.70 = 1,150: shown on the card while it waits.
    const tp = await loadTakeProfit(db, { takeProfitPct: 0.2 }, account);
    expect(tp.waiting?.sellValue).toBeCloseTo(1150, 6);
    expect(tp.waiting?.equity).toBeCloseTo(1205, 6);

    // Buyers come back at 80¢: 800 + 400 = 1,200 reaches it, and it sells.
    priceAt(0.81);
    const stats = await housekeeping();
    expect(stats.tookProfit?.sold).toBe(1);
    expect(stats.tookProfit!.equity).toBeCloseTo(1200, 6);
    expect(await openCount()).toBe(0);
    expect((await loadTakeProfit(db, { takeProfitPct: 0.2 }, account)).waiting).toBeNull();
  });

  it("waits when nothing can sell, and clears waiting below the target", async () => {
    const account = await seed();
    await risk({ takeProfitPct: 0.2 });
    priceAt(0.81);
    vi.mocked(clob.getBook).mockImplementation(async (id: string) => ({
      ...book(id, 0.8),
      bids: [], // no buyers: it stays open, worth its mark
    }));
    // 800 cash + 500 × 0.81 marked = 1,205 ≥ 1,200, but nothing can sell: it waits.
    expect((await housekeeping()).tookProfit).toBeUndefined();
    expect(await openCount()).toBe(1);
    expect((await loadTakeProfit(db, { takeProfitPct: 0.2 }, account)).waiting).not.toBeNull();

    priceAt(0.5); // equity 1,050, under the target
    await housekeeping();
    expect((await loadTakeProfit(db, { takeProfitPct: 0.2 }, account)).waiting).toBeNull();
  });

  it("while paused, new buys are skipped as take_profit (with an explanation)", async () => {
    await seed();
    await risk({ takeProfitPct: 0.2, takeProfitThen: "pause" });
    priceAt(0.81);
    await housekeeping();

    const trade: LeaderTrade = {
      id: "0xbuy:111:BUY:1",
      wallet: LEADER,
      ts: Math.floor(Date.now() / 1000),
      conditionId: COND,
      tokenId: YES,
      side: "BUY",
      price: 0.5,
      size: 200,
      usdc: 100,
      outcome: "Yes",
      title: "Q",
      slug: "q",
      icon: null,
    };
    await runStreamBatch(db, [trade]);
    const [signal] = await db.select().from(signals);
    expect(signal).toMatchObject({ decision: "skipped", reasonCode: "take_profit" });
    expect(codeFromReason(signal.reason)).toBe("take_profit");
    expect(explain({ reason: signal.reason, code: "take_profit" }).setting).toBe("Take profit at");
    expect(await openCount()).toBe(0);
  });

  it("decideBuy skips first when paused", () => {
    const d = decideBuy({
      now: t0,
      trade: {
        id: "x",
        wallet: LEADER,
        ts: t0,
        conditionId: COND,
        tokenId: YES,
        side: "BUY",
        price: 0.5,
        size: 200,
        usdc: 100,
      } as LeaderTrade,
      market: null,
      book: null,
      equity: 1000,
      cash: 0,
      leaderTypicalUsd: null,
      weight: 1,
      marketExposure: 0,
      traderExposure: 0,
      dailyLossPct: 0,
      takeProfitPaused: true,
      cfg: DEFAULT_RISK_CONFIG,
    });
    expect(d).toMatchObject({ action: "skip", code: "take_profit" });
  });

  it("Resume re-arms from equity then: the next target is 20% above it", async () => {
    const account = await seed();
    await risk({ takeProfitPct: 0.2, takeProfitThen: "pause" });
    priceAt(0.81);
    await housekeeping();
    const { equity } = await loadAccountState(db, account.id);
    await resumeAfterTakeProfit(db, account, equity);
    const tp = await loadTakeProfit(db, { takeProfitPct: 0.2 }, account);
    expect(tp.paused).toBe(false);
    expect(tp.base).toBeCloseTo(1200, 6);
    expect(tp.target).toBeCloseTo(1440, 6);
    expect(tp.last?.sold).toBe(1);
  });

  it("'keep copying' doesn't pause and moves the target up from the new equity", async () => {
    const account = await seed();
    await risk({ takeProfitPct: 0.2, takeProfitThen: "continue" });
    priceAt(0.81);
    expect((await housekeeping()).tookProfit?.sold).toBe(1);
    const tp = await loadTakeProfit(db, { takeProfitPct: 0.2 }, account);
    expect(tp.paused).toBe(false);
    expect(tp.base).toBeCloseTo(1200, 6);
    expect(tp.target).toBeCloseTo(1440, 6);
  });

  it("turning it off while paused resumes copying from equity then", async () => {
    const account = await seed();
    await risk({ takeProfitPct: 0.2, takeProfitThen: "pause" });
    priceAt(0.81);
    await housekeeping();
    await risk({ takeProfitPct: 0 });
    await housekeeping();
    const state = await readTakeProfitState(db);
    expect(state.pausedAt).toBeNull();
    expect(state.base).toBeCloseTo(1200, 6);
    // Back on later: not paused, measured from 1,200.
    const tp = await loadTakeProfit(db, { takeProfitPct: 0.2 }, account);
    expect(tp).toMatchObject({ paused: false });
    expect(tp.target).toBeCloseTo(1440, 6);
  });

  it("an account reset starts again from the new balance", async () => {
    const account = await seed();
    await writeTakeProfitState(
      db,
      { base: 1200, pausedAt: new Date().toISOString(), last: null },
      new Date(Date.now() - 60_000),
    );
    await db
      .update(paperAccounts)
      .set({ startingBalance: 500, resetAt: new Date() })
      .where(eq(paperAccounts.id, account.id));
    const [fresh] = await db.select().from(paperAccounts);
    const tp = await loadTakeProfit(db, { takeProfitPct: 0.2 }, fresh);
    expect(tp).toMatchObject({ base: 500, paused: false });
  });
});

describe("Paper page card", () => {
  const view = (over: Partial<TakeProfitView>): TakeProfitView => ({
    on: true,
    base: 1000,
    target: 1200,
    paused: false,
    pausedAt: null,
    last: null,
    waiting: null,
    then: "pause",
    equity: 1102,
    ...over,
  });
  const html = (tp: TakeProfitView, admin = true) =>
    renderToString(createElement(TakeProfitCard, { tp, admin })).replace(/<!-- -->/g, "");

  it("shows nothing when off", () => {
    expect(html(view({ on: false, target: null }))).toBe("");
  });

  it("shows the target and what's left to go", () => {
    const out = html(view({}));
    expect(out).toContain("sells everything at $1,200");
    expect(out).toContain("$98.00 to go");
    expect(out).toContain('aria-valuenow="51"');
  });

  it("when paused, shows the sale and a Resume button (admin only)", () => {
    const last = {
      at: "2026-12-09T12:00:00.000Z",
      equity: 1205,
      target: 1200,
      sold: 3,
      left: 1,
      proceeds: 640,
      pnl: 190,
      equityAfter: 1199,
    };
    const tp = view({ paused: true, pausedAt: new Date(last.at), last, equity: 1199 });
    const out = html(tp);
    expect(out).toContain("Took profit");
    expect(out).toContain("Sold 3 positions for $640.00");
    expect(out).toContain("1 couldn&#x27;t be sold");
    expect(out).toContain("Resume copying");
    expect(html(tp, false)).not.toContain("Resume copying");
  });
});
