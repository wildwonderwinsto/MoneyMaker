/** Which wallets the daily run screens (src/lib/jobs/rotation.ts, owner rework 2026-12-03). */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { Db } from "@/lib/db/client";
import { blockedWallets, follows, traders } from "@/lib/db/schema";
import { DEFAULT_ROTATION, pickDailyWallets } from "@/lib/jobs/rotation";

import { createTestDb } from "./helpers/db";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());
afterEach(async () => {
  await db.delete(follows);
  await db.delete(blockedWallets);
  await db.delete(traders);
});

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);

describe("pickDailyWallets", () => {
  it("re-checks every Discover trader and the followed ones; fills the rest with new wallets", async () => {
    await db.insert(traders).values([
      { wallet: "0xd1", surfacedAt: daysAgo(1) },
      { wallet: "0xd2", surfacedAt: daysAgo(6) },
      { wallet: "0xf1" },
      { wallet: "0xfailed", lastCheckedAt: daysAgo(2) }, // in cooldown, not shown
    ]);
    await db.insert(follows).values({ wallet: "0xf1" });
    const r = await pickDailyWallets(db, ["0xn1", "0xd1", "0xf1", "0xn2"], DEFAULT_ROTATION);
    expect(r.keep.sort()).toEqual(["0xd1", "0xd2", "0xf1"]);
    // Already kept wallets aren't "new" again.
    expect(r.fresh).toEqual(["0xn1", "0xn2"]);
    expect(r).toMatchObject({ followed: 1, discover: 2 });
  });

  it("never picks a blocked wallet, from any source", async () => {
    await db
      .insert(traders)
      .values([{ wallet: "0xb1", surfacedAt: daysAgo(1) }, { wallet: "0xb2" }]);
    await db.insert(follows).values({ wallet: "0xb2" });
    await db.insert(blockedWallets).values([
      { wallet: "0xb1", reason: "dismissed" },
      { wallet: "0xb2", reason: "unfollowed" },
      { wallet: "0xb3", reason: "expired" },
    ]);
    const r = await pickDailyWallets(db, ["0xb3", "0xn1"], DEFAULT_ROTATION);
    expect(r.keep).toEqual([]);
    expect(r.fresh).toEqual(["0xn1"]);
  });

  it("caps followed re-checks a day, never-checked first, then oldest check first", async () => {
    await db
      .insert(traders)
      .values([
        { wallet: "0xold", lastCheckedAt: daysAgo(5) },
        { wallet: "0xnew", lastCheckedAt: daysAgo(1) },
        { wallet: "0xnever" },
      ]);
    await db
      .insert(follows)
      .values([{ wallet: "0xold" }, { wallet: "0xnew" }, { wallet: "0xnever" }]);
    const r = await pickDailyWallets(db, [], { ...DEFAULT_ROTATION, followedCap: 2 });
    expect(r.keep).toEqual(["0xnever", "0xold"]);
  });

  it("doesn't re-check a paused follow, and doesn't treat it as new either", async () => {
    await db.insert(traders).values({ wallet: "0xpaused" });
    await db
      .insert(follows)
      .values({ wallet: "0xpaused", enabled: false, unfollowedAt: daysAgo(1) });
    const r = await pickDailyWallets(db, ["0xpaused"], DEFAULT_ROTATION);
    expect(r.keep).toEqual([]);
    expect(r.fresh).toEqual([]);
  });

  it("takes the best-ranked new wallets up to the cap", async () => {
    const ranked = Array.from({ length: 10 }, (_, i) => `0xn${i}`);
    const r = await pickDailyWallets(db, ranked, { ...DEFAULT_ROTATION, freshCap: 3 });
    expect(r.fresh).toEqual(["0xn0", "0xn1", "0xn2"]);
  });
});
