/**
 * Database egress and churn guards (Supabase usage, 2026-11-29): the daily run loads each
 * trader's history once, and re-fetched positions/PnL are only rewritten when they changed.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Db } from "@/lib/db/client";
import { traderPnlDaily, traderPositions, traders } from "@/lib/db/schema";
import { upsertPositions } from "@/lib/jobs/backfill";
import { forgetInputs, withInputsCache } from "@/lib/jobs/inputsCache";
import { loadInputs } from "@/lib/jobs/score";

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

describe("loadInputs inside the daily run", () => {
  it("reuses a trader's history until it is forgotten", async () => {
    await db.insert(traderPnlDaily).values({ wallet: W, day: "2026-11-01", pnl: 5 });
    await withInputsCache(async () => {
      const first = (await loadInputs(db, [W], NOW)).inputs.get(W)!;
      expect(first.positions).toHaveLength(2);
      expect(first.pnlSeries).toHaveLength(1);

      // A write that skipped forgetInputs is not seen: the history came from the cache.
      await db.insert(traderPnlDaily).values({ wallet: W, day: "2026-11-02", pnl: 6 });
      first.positions.length = 0; // callers get copies; this must not empty the cache
      const cached = (await loadInputs(db, [W], NOW)).inputs.get(W)!;
      expect(cached.positions).toHaveLength(2);
      expect(cached.pnlSeries).toHaveLength(1);

      forgetInputs([W]);
      const fresh = (await loadInputs(db, [W], NOW)).inputs.get(W)!;
      expect(fresh.pnlSeries).toHaveLength(2);
    });
  });

  it("reads the database every time outside the daily run", async () => {
    await db.insert(traderPnlDaily).values({ wallet: W, day: "2026-11-03", pnl: 7 });
    const { inputs } = await loadInputs(db, [W], NOW);
    expect(inputs.get(W)!.pnlSeries).toHaveLength(3);
  });

  it("skips positions of unknown cost", async () => {
    await upsertPositions(db, [{ ...position("t3", 1), sharesBought: null }]);
    const { inputs } = await loadInputs(db, [W], NOW);
    expect(
      inputs
        .get(W)!
        .positions.map((p) => p.tokenId)
        .sort(),
    ).toEqual(["t1", "t2"]);
  });
});
