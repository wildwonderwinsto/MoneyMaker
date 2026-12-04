/**
 * Database egress and churn guards (Supabase usage, 2026-11-29): re-fetched positions are
 * only rewritten when they changed, and scoring reads only the columns it needs.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Db } from "@/lib/db/client";
import { traderPositions, traders } from "@/lib/db/schema";
import { upsertPositions } from "@/lib/jobs/backfill";
import { loadPositions } from "@/lib/jobs/score";

import { createTestDb } from "./helpers/db";

let db: Db;
let close: () => Promise<void>;
const W = "0x00000000000000000000000000000000000000e1";
const NOW = 1_795_000_000;

const position = (tokenId: string, realizedPnl: number) => ({
  wallet: W,
  conditionId: `c-${tokenId}`,
  tokenId,
  status: "CLOSED",
  avgPrice: 0.5,
  size: 0,
  sharesBought: 10,
  totalCost: 5,
  realizedPnl,
  unrealizedPnl: 0,
  currentValue: 0,
  title: "A long market title that scoring never reads",
  firstEntryAt: new Date((NOW - 86_400) * 1000),
  lastActivityAt: new Date((NOW - 3_600) * 1000),
});

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await db.insert(traders).values({ wallet: W });
});
afterAll(() => close());

const realized = async (tokenId: string) =>
  (
    await db
      .select({ pnl: traderPositions.realizedPnl, at: traderPositions.updatedAt })
      .from(traderPositions)
      .where(and(eq(traderPositions.wallet, W), eq(traderPositions.tokenId, tokenId)))
  )[0];

describe("upsertPositions", () => {
  it("leaves an unchanged row untouched and updates a changed one", async () => {
    await upsertPositions(db, [position("t1", 1), position("t2", 2)]);
    const before = await realized("t1");
    await new Promise((r) => setTimeout(r, 20));
    await upsertPositions(db, [position("t1", 1), position("t2", 3)]);
    expect((await realized("t1")).at.getTime()).toBe(before.at.getTime());
    expect((await realized("t2")).pnl).toBe(3);
  });

  it("keeps a position's won flag when it is fetched again", async () => {
    await db
      .update(traderPositions)
      .set({ won: true })
      .where(and(eq(traderPositions.wallet, W), eq(traderPositions.tokenId, "t1")));
    await upsertPositions(db, [position("t1", 4)]);
    const [row] = await db
      .select({ won: traderPositions.won, pnl: traderPositions.realizedPnl })
      .from(traderPositions)
      .where(and(eq(traderPositions.wallet, W), eq(traderPositions.tokenId, "t1")));
    expect(row).toEqual({ won: true, pnl: 4 });
  });
});

describe("loadPositions", () => {
  it("skips positions of unknown cost", async () => {
    await upsertPositions(db, [{ ...position("t3", 1), sharesBought: null }]);
    const got = (await loadPositions(db, [W])).get(W)!;
    expect(got.map((p) => p.tokenId).sort()).toEqual(["t1", "t2"]);
  });

  it("returns an empty list for a wallet with no rows", async () => {
    expect((await loadPositions(db, ["0xnone"])).get("0xnone")).toEqual([]);
  });
});
