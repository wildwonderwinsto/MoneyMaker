/**
 * The Recommended tab end to end: the page's own query (src/lib/queries.ts getRecommendation)
 * on a real database, rendered with the tab's components, including the forward log.
 */
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Db } from "@/lib/db/client";
import { follows, forecastLog, traders, traderScores } from "@/lib/db/schema";

import { createTestDb } from "./helpers/db";

let db: Db;
let close: () => Promise<void>;
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/app/actions", () => ({
  applyRecommendationAction: vi.fn(),
  setFollowAction: vi.fn(),
}));

const { getRecommendation } = await import("@/lib/queries");
const { RecommendedList } = await import("@/components/recommended-list");
const { logForecast } = await import("@/lib/jobs/forward");

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());

const W = (i: number) => `0x${String(i).padStart(40, "b")}`;
const TRADERS = [
  { name: "SteadyFavs", edge: 0.12, se: 0.02, n: 200, bets: 60 },
  { name: "CoinFlipper", edge: 0.18, se: 0.12, n: 40, bets: 40 },
  { name: "NBAgrinder", edge: 0.09, se: 0.03, n: 150, bets: 90 },
  { name: "PollWatcher", edge: 0.07, se: 0.04, n: 80, bets: 20 },
  { name: "LosingGuy", edge: -0.1, se: 0.03, n: 120, bets: 30 },
  { name: "QuietOne", edge: 0.1, se: 0.03, n: 100, bets: 0 },
];

async function seed() {
  for (const [i, t] of TRADERS.entries()) {
    await db.insert(traders).values({ wallet: W(i), name: t.name, surfacedAt: new Date() });
    await db.insert(traderScores).values({
      wallet: W(i),
      score: 60 - i,
      qualified: true,
      metrics: {
        longEdge: t.edge,
        longEdgeSe: t.se,
        longEdgeNEff: t.n,
        longBets: t.n,
        copyableBuys30d: t.bets,
        medianDaysToResolve: 2,
      },
    });
  }
  // Following the losing trader: the tab must say why they're not in the set.
  await db.insert(follows).values({ wallet: W(4), weight: 2 });
}

describe("Recommended tab", () => {
  it("recommends from the database and renders weights, reasons and the track record", async () => {
    await seed();
    await logForecast(db, new Date(Date.now() - 40 * 86_400_000));
    // Pretend the first forecast was graded.
    await db.update(forecastLog).set({ gradedAt: new Date(), actualProfit: 42, results: [] });
    await logForecast(db, new Date());

    const { rec, rows, forward } = await getRecommendation();
    const picked = rec.picks.map((p) => rows.get(p.wallet)?.name);
    expect(picked.sort()).toEqual(["CoinFlipper", "NBAgrinder", "PollWatcher", "SteadyFavs"]);
    const weight = (name: string) =>
      rec.picks.find((p) => rows.get(p.wallet)?.name === name)!.weight;
    // The steady record gets a bigger stake than the coin-flipper.
    expect(weight("SteadyFavs")).toBeGreaterThan(weight("CoinFlipper"));
    expect(rec.capitalUsd).toBeLessThanOrEqual(rec.equity);
    expect(forward.summary).toMatchObject({ logged: 2, graded: 1, verdict: "too_early" });

    const html = renderToString(
      createElement(RecommendedList, { rec, rows, forward, admin: true }),
    );
    for (const name of picked) expect(html).toContain(name);
    expect(html).toContain(`${weight("SteadyFavs").toFixed(1)}×`);
    expect(html).toContain("Follow all 4 at these weights");
    expect(html).toContain("You follow, but not in the best set");
    expect(html).toContain("LosingGuy");
    expect(html).toContain("expected to make money");
    expect(html).toContain("Track record");
    expect(html).toContain("Likely range (8 in 10)");
    expect(html).toContain("+$42.00");
    expect(html).toContain("1 separate month graded so far");
  });
});
