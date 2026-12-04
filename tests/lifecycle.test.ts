/**
 * Trader lifecycle (src/lib/jobs/lifecycle.ts, owner rework 2026-12-03): not followed within
 * `discoverDays` → removed with all data and never fetched again; paused for
 * `unfollowedDays` → the same, once no copy is open. Paper history is never touched.
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { ensureDefaultAccount } from "@/lib/copy/account";
import type { Db } from "@/lib/db/client";
import {
  blockedWallets,
  cursors,
  follows,
  paperFills,
  paperPositions,
  traderPnlDaily,
  traderPositions,
  traders,
  traderScores,
} from "@/lib/db/schema";
import {
  blockedSet,
  discardFailed,
  dueForPurge,
  purgeWallets,
  runPurge,
} from "@/lib/jobs/lifecycle";
import { DEFAULT_SCORING_CONFIG } from "@/lib/scoring/config";

import { createTestDb } from "./helpers/db";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());
afterEach(async () => {
  for (const t of [
    paperFills,
    paperPositions,
    cursors,
    follows,
    traderScores,
    traderPositions,
    traderPnlDaily,
    traders,
    blockedWallets,
  ]) {
    await db.delete(t);
  }
});

const NOW = new Date("2026-12-03T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const cfg = (purgeMode: "off" | "report" | "on") => ({ ...DEFAULT_SCORING_CONFIG, purgeMode });

/** A wallet with research data: profile, a position, a P&L day and a score. */
async function researched(wallet: string, over: Partial<typeof traders.$inferInsert> = {}) {
  await db.insert(traders).values({ wallet, ...over });
  await db
    .insert(traderPositions)
    .values({ wallet, conditionId: `c-${wallet}`, tokenId: `t-${wallet}`, status: "OPEN" });
  await db.insert(traderPnlDaily).values({ wallet, day: "2026-11-01", pnl: 1 });
  await db.insert(traderScores).values({ wallet, score: 50, qualified: true });
}
async function openCopy(wallet: string) {
  const acct = await ensureDefaultAccount(db);
  const [pos] = await db
    .insert(paperPositions)
    .values({
      accountId: acct.id,
      sourceWallet: wallet,
      conditionId: `c-${wallet}`,
      tokenId: `t-${wallet}`,
      shares: 10,
      avgPrice: 0.5,
      costBasis: 5,
    })
    .returning();
  await db.insert(paperFills).values({
    accountId: acct.id,
    positionId: pos.id,
    kind: "trade",
    side: "BUY",
    shares: 10,
    avgPrice: 0.5,
    notional: 5,
  });
}
const rows = async (
  table: typeof traders | typeof traderPositions | typeof traderScores,
  w: string,
) => (await db.select().from(table).where(eq(table.wallet, w))).length;

describe("dueForPurge", () => {
  it("expires Discover traders not followed within discoverDays", async () => {
    await researched("0xexpired", { surfacedAt: daysAgo(8) });
    await researched("0xfresh", { surfacedAt: daysAgo(6) });
    await researched("0xfollowed", { surfacedAt: daysAgo(30) });
    await db.insert(follows).values({ wallet: "0xfollowed" });
    expect(await dueForPurge(db, DEFAULT_SCORING_CONFIG, NOW)).toEqual([
      { wallet: "0xexpired", reason: "expired" },
    ]);
  });

  it("removes a paused follow after unfollowedDays, but not while a copy is still open", async () => {
    for (const w of ["0xlong", "0xheld", "0xrecent"]) await researched(w);
    await db.insert(follows).values([
      { wallet: "0xlong", enabled: false, unfollowedAt: daysAgo(8) },
      { wallet: "0xheld", enabled: false, unfollowedAt: daysAgo(8) },
      { wallet: "0xrecent", enabled: false, unfollowedAt: daysAgo(2) },
    ]);
    await openCopy("0xheld");
    expect(await dueForPurge(db, DEFAULT_SCORING_CONFIG, NOW)).toEqual([
      { wallet: "0xlong", reason: "unfollowed" },
    ]);
  });
});

describe("runPurge", () => {
  it("report mode only logs who would go", async () => {
    await researched("0xexpired", { surfacedAt: daysAgo(8) });
    const logs: string[] = [];
    const r = await runPurge(db, cfg("report"), (m) => logs.push(m), NOW);
    expect(r).toEqual({ mode: "report", expired: 1, unfollowed: 0, purged: 0 });
    expect(logs.join("\n")).toMatch(/would remove 1 expired.*0xexpired/);
    expect(await rows(traders, "0xexpired")).toBe(1);
    expect(await blockedSet(db)).toEqual(new Set());
  });

  it("off mode does nothing", async () => {
    await researched("0xexpired", { surfacedAt: daysAgo(8) });
    expect(await runPurge(db, cfg("off"), () => {}, NOW)).toMatchObject({ purged: 0 });
    expect(await rows(traders, "0xexpired")).toBe(1);
  });

  it("on mode deletes all their data and blocks them for good", async () => {
    await researched("0xexpired", { surfacedAt: daysAgo(8) });
    await researched("0xstays", { surfacedAt: daysAgo(1) });
    const r = await runPurge(db, cfg("on"), () => {}, NOW);
    expect(r).toEqual({ mode: "on", expired: 1, unfollowed: 0, purged: 1 });
    for (const t of [traders, traderPositions, traderScores]) {
      expect(await rows(t, "0xexpired")).toBe(0);
      expect(await rows(t, "0xstays")).toBe(1);
    }
    const [block] = await db.select().from(blockedWallets);
    expect(block).toMatchObject({ wallet: "0xexpired", reason: "expired" });
  });

  it("starts the clock for follows paused before unfollow times existed", async () => {
    await researched("0xlegacy");
    await db.insert(follows).values({ wallet: "0xlegacy", enabled: false });
    await runPurge(db, cfg("on"), () => {}, NOW);
    const [f] = await db.select().from(follows);
    expect(f.unfollowedAt).toEqual(NOW);
    expect(await rows(traders, "0xlegacy")).toBe(1);
  });
});

describe("purgeWallets", () => {
  it("never touches paper positions or fills, and keeps the cursor while a copy is open", async () => {
    await researched("0xheld");
    await researched("0xgone");
    await openCopy("0xheld");
    await db.insert(cursors).values([
      { wallet: "0xheld", lastTs: 1 },
      { wallet: "0xgone", lastTs: 1 },
    ]);
    await db.insert(follows).values({ wallet: "0xheld", enabled: false });
    await purgeWallets(db, [
      { wallet: "0xheld", reason: "unfollowed" },
      { wallet: "0xgone", reason: "dismissed" },
    ]);
    expect(await db.select().from(paperPositions)).toHaveLength(1);
    expect(await db.select().from(paperFills)).toHaveLength(1);
    expect((await db.select().from(cursors)).map((c) => c.wallet)).toEqual(["0xheld"]);
    expect(await db.select().from(follows)).toHaveLength(0);
    expect(await blockedSet(db)).toEqual(new Set(["0xheld", "0xgone"]));
  });

  it("a wallet blocked twice keeps its first reason", async () => {
    await purgeWallets(db, [{ wallet: "0xw", reason: "dismissed" }]);
    await purgeWallets(db, [{ wallet: "0xw", reason: "expired" }]);
    const [b] = await db.select().from(blockedWallets);
    expect(b.reason).toBe("dismissed");
  });
});

describe("discardFailed", () => {
  it("deletes research data and keeps a slim cooldown row, not blocked", async () => {
    await researched("0xfail", {
      marketsTraded: 120,
      surfacedAt: daysAgo(1),
      lastBackfillAt: daysAgo(1),
    });
    await discardFailed(db, ["0xfail"], NOW);
    expect(await rows(traderPositions, "0xfail")).toBe(0);
    expect(await rows(traderScores, "0xfail")).toBe(0);
    const [t] = await db.select().from(traders);
    expect(t).toMatchObject({
      lastCheckedAt: NOW,
      marketsAtCheck: 120,
      surfacedAt: null,
      lastBackfillAt: null,
    });
    expect(await blockedSet(db)).toEqual(new Set());
  });
});
