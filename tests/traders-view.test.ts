/** The Traders page's sorting, pace filter and countdowns (src/lib/traders-view.ts). */
import { describe, expect, it } from "vitest";

import type { ScoreCheck } from "@/lib/db/schema";
import {
  daysLeft,
  failing,
  matchesPace,
  parsePace,
  parseSort,
  sortRows,
  unfollowDaysLeft,
} from "@/lib/traders-view";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 3, 12);

describe("countdowns", () => {
  it("counts whole days left on the Discover clock, 0 when due", () => {
    expect(daysLeft(new Date(NOW), 7, NOW)).toBe(7);
    expect(daysLeft(new Date(NOW - 6.5 * DAY), 7, NOW)).toBe(1);
    expect(daysLeft(new Date(NOW - 9 * DAY), 7, NOW)).toBe(0);
    expect(daysLeft(null, 7, NOW)).toBeNull();
  });

  it("uses the same rule for a paused follow", () => {
    expect(unfollowDaysLeft(new Date(NOW - 2 * DAY), 7, NOW)).toBe(5);
    expect(unfollowDaysLeft(null, 7, NOW)).toBeNull();
  });
});

describe("URL parsing", () => {
  it("falls back to the defaults on anything unknown", () => {
    expect(parseSort("copy")).toBe("copy");
    expect(parseSort("bogus")).toBe("score");
    expect(parseSort(undefined)).toBe("score");
    expect(parsePace("daily")).toBe("daily");
    expect(parsePace(["daily"])).toBe("any");
  });
});

describe("matchesPace", () => {
  it("several a week needs 3+ trades a week on 3 of the last 4 weeks; daily needs 20 of 30 days", () => {
    const m = { tradesPerWeek: 5, activeWeeks4: 3, activeDays30: 12 };
    expect(matchesPace(m, "any")).toBe(true);
    expect(matchesPace(m, "weekly")).toBe(true);
    expect(matchesPace(m, "daily")).toBe(false);
    expect(matchesPace({ ...m, activeWeeks4: 2 }, "weekly")).toBe(false);
    expect(matchesPace({ ...m, activeDays30: 22 }, "daily")).toBe(true);
    expect(matchesPace(null, "weekly")).toBe(false);
  });
});

describe("sortRows", () => {
  const row = (id: string, score: number, daysAgo: number, metrics = {}) => ({
    id,
    score,
    surfacedAt: new Date(NOW - daysAgo * DAY),
    metrics,
  });
  const rows = [
    row("a", 80, 1, {
      copyRoiShrunk: 0.02,
      copyableBuys30d: 10,
      profitableWeeks12: 6,
      activeWeeks12: 12,
    }),
    row("b", 60, 5, {
      copyRoiShrunk: 0.1,
      copyableBuys30d: 40,
      profitableWeeks12: 11,
      activeWeeks12: 12,
    }),
    row("c", 70, 3, {
      copyRoiShrunk: null,
      copyableBuys30d: 20,
      profitableWeeks12: 3,
      activeWeeks12: 3,
    }),
  ];
  const ids = (sort: Parameters<typeof sortRows>[1]) => sortRows(rows, sort).map((r) => r.id);

  it("orders by each sort, best first", () => {
    expect(ids("score")).toEqual(["a", "c", "b"]);
    expect(ids("copy")).toEqual(["b", "a", "c"]);
    expect(ids("active")).toEqual(["b", "c", "a"]);
    expect(ids("consistent")).toEqual(["b", "c", "a"]);
    expect(ids("expiring")).toEqual(["b", "c", "a"]);
    expect(ids("newest")).toEqual(["a", "c", "b"]);
  });

  it("doesn't reorder the input", () => {
    sortRows(rows, "copy");
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });
});

describe("failing", () => {
  it("lists failed checks, hard ones first", () => {
    const c = (code: string, ok: boolean, hard: boolean): ScoreCheck =>
      ({ code, ok, hard, label: code }) as ScoreCheck;
    expect(
      failing([c("soft", false, false), c("pass", true, true), c("hard", false, true)]).map(
        (x) => x.code,
      ),
    ).toEqual(["hard", "soft"]);
  });
});
