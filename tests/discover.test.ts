import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Db } from "@/lib/db/client";
import { blockedWallets, traders } from "@/lib/db/schema";
import { DEFAULT_DISCOVER, discoverCandidates, discoveryScore } from "@/lib/jobs/discover";
import * as data from "@/lib/polymarket/data";
import * as gamma from "@/lib/polymarket/gamma";
import { DEFAULT_SCORING_CONFIG as cfg } from "@/lib/scoring/config";

import { createTestDb } from "./helpers/db";

vi.mock("@/lib/polymarket/data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/polymarket/data")>()),
  getLeaderboard: vi.fn(),
  getUserStats: vi.fn(),
  getHolders: vi.fn(),
}));
vi.mock("@/lib/polymarket/gamma", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/polymarket/gamma")>()),
  getTopMarkets: vi.fn(),
}));

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());

describe("discoveryScore", () => {
  it("prefers a consistent, efficient trader over a one-window whale", () => {
    const steady = discoveryScore({ periods: 3, categories: 1, efficiency: 0.12 });
    const whale = discoveryScore({ periods: 1, categories: 0, efficiency: 0.01 });
    expect(steady).toBeGreaterThan(whale);
  });

  it("caps each component so no single factor dominates", () => {
    expect(discoveryScore({ periods: 9, categories: 9, efficiency: 5 })).toBe(2 + 1 + 3);
    expect(discoveryScore({ periods: 0, categories: 0, efficiency: -1 })).toBe(0);
  });
});

describe("discoverCandidates", () => {
  const W = (n: number) => `0x${String(n).padStart(40, "0")}`;
  const WHALE = W(1);
  const STEADY = W(2);
  const LOSER = W(3);
  const HOLDER = W(4);

  const entry = (wallet: string, rank: number, pnl: number) => ({
    rank,
    user_id: wallet,
    pnl,
    volume: 1,
    user_name: null,
    profile_image: null,
    x_username: null,
    verified: false,
  });

  const stats = (wallet: string, realized: number, volume: number) => ({
    proxy_wallet: wallet,
    trades: 500,
    biggest_win: null,
    join_date: Date.now() / 1000 - 400 * 86_400,
    all_time_pnl: {
      realized_pnl: realized,
      economic_pnl: realized,
      volume_usdc: volume,
      trade_count: 2000,
    },
  });

  it("ranks by quality, adds market holders and drops lifetime losers", async () => {
    vi.mocked(data.getLeaderboard).mockImplementation(async ({ timePeriod }) => ({
      // The whale tops only the weekly board; the steady trader is mid-table everywhere.
      data:
        timePeriod === "week"
          ? [entry(WHALE, 1, 2_000_000), entry(STEADY, 250, 40_000), entry(LOSER, 260, 10)]
          : [entry(STEADY, 240, 90_000)],
      pagination: { has_more: false, next_cursor: null },
    }));
    vi.mocked(gamma.getTopMarkets).mockResolvedValue([
      gamma.GammaMarket.parse({ id: "1", question: "Q?", conditionId: "0xc" }),
    ]);
    vi.mocked(data.getHolders).mockResolvedValue([
      {
        proxy_wallet: HOLDER,
        amount: 5000,
        outcome_index: 0,
        name: "quiet",
        pseudonym: null,
        profile_image: null,
        verified: false,
      },
    ]);
    vi.mocked(data.getUserStats).mockImplementation(async (wallet) => {
      if (wallet === WHALE) return stats(wallet, 2_000_000, 100_000_000); // 2% per $
      if (wallet === STEADY) return stats(wallet, 120_000, 800_000); // 15% per $
      if (wallet === LOSER) return stats(wallet, -5_000, 50_000);
      return stats(wallet, 30_000, 150_000); // holder: 20% per $
    });

    const res = await discoverCandidates(
      db,
      cfg,
      { ...DEFAULT_DISCOVER, categories: ["overall"], timePeriods: ["week", "month"] },
      () => {},
    );

    expect(res.fromHolders).toBe(1);
    expect(res.ranked).not.toContain(LOSER);
    expect(res.ranked).toContain(HOLDER);
    // Steady (2 windows, 15%) ahead of the whale (1 window, 2%) despite rank 250 vs 1.
    expect(res.ranked.indexOf(STEADY)).toBeLessThan(res.ranked.indexOf(WHALE));
    // Profiles come back for screening to store; discovery itself writes no trader rows.
    expect(res.profiles.get(STEADY)?.marketsTraded).toBe(500);
    expect(await db.select().from(traders)).toHaveLength(0);
  });

  it("fails instead of finding 0 candidates when every user-stats lookup fails", async () => {
    // Regression (J4): a user-stats outage turned every candidate into "no stats", so the
    // run kept 0 wallets and was still recorded as a success; backups then skipped.
    vi.mocked(data.getLeaderboard).mockResolvedValue({
      data: [entry(WHALE, 1, 2_000_000), entry(STEADY, 2, 40_000)],
      pagination: { has_more: false, next_cursor: null },
    });
    vi.mocked(gamma.getTopMarkets).mockResolvedValue([]);
    vi.mocked(data.getUserStats).mockRejectedValue(new Error("HTTP 503"));
    await expect(
      discoverCandidates(
        db,
        cfg,
        { ...DEFAULT_DISCOVER, categories: ["overall"], timePeriods: ["week"] },
        () => {},
      ),
    ).rejects.toThrow(/user-stats/);
  });

  const twoWallets = () => {
    vi.mocked(data.getLeaderboard).mockResolvedValue({
      data: [entry(WHALE, 1, 2_000_000), entry(STEADY, 2, 40_000)],
      pagination: { has_more: false, next_cursor: null },
    });
    vi.mocked(gamma.getTopMarkets).mockResolvedValue([]);
    vi.mocked(data.getUserStats).mockReset();
    vi.mocked(data.getUserStats).mockImplementation(async (wallet) =>
      wallet === WHALE ? stats(wallet, 9_000_000, 10_000_000) : stats(wallet, 120_000, 800_000),
    );
  };
  const run = () =>
    discoverCandidates(
      db,
      cfg,
      { ...DEFAULT_DISCOVER, categories: ["overall"], timePeriods: ["week"] },
      () => {},
    );
  const statsCalls = () => vi.mocked(data.getUserStats).mock.calls.map((c) => c[0]);

  it("never brings back a removed trader, and spends no API call on one", async () => {
    // Owner rework (2026-12-03): removed traders are never fetched again.
    await db.insert(blockedWallets).values({ wallet: WHALE, reason: "expired" });
    twoWallets();
    const res = await run();
    expect(res.ranked).toEqual([STEADY]);
    expect(res.skipped).toBe(1);
    expect(statsCalls()).not.toContain(WHALE);
    await db.delete(blockedWallets);
  });

  it("skips a wallet that failed screening until its cooldown ends", async () => {
    const day = 86_400_000;
    await db
      .insert(traders)
      .values({ wallet: WHALE, lastCheckedAt: new Date(Date.now() - 3 * day) });
    twoWallets();
    expect((await run()).ranked).toEqual([STEADY]);

    // Past the cooldown it is a candidate again.
    await db
      .update(traders)
      .set({ lastCheckedAt: new Date(Date.now() - (cfg.failCooldownDays + 1) * day) });
    twoWallets();
    expect((await run()).ranked).toContain(WHALE);
    await db.delete(traders);
  });
});
