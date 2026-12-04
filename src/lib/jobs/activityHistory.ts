/**
 * A wallet's own activity (/v2/activity, every type), fetched fresh: the recent-activity
 * profile for the bot check (trades a day, and the share of redeems / merges / conversions).
 *
 * Verified live (2026-11-09): with no `type` the API returns TRADE, REDEEM, MERGE, SPLIT,
 * CONVERSION (+ rebates, yield, reward, migration rows); `start`/`end` are honoured.
 */
import { collect, getActivity, paginate, type Activity } from "@/lib/polymarket/data";

/** Rows fetched per profile (newest first); older rows are "not covered". */
export const ACTIVITY_ROW_CAP = 6000;
/** Recent window for the bot profile. */
export const PROFILE_DAYS = 30;

const DAY = 86_400;
const POSITION_TYPES = new Set(["TRADE", "REDEEM", "MERGE", "SPLIT", "CONVERSION"]);

export interface ActivityWindow {
  rows: Activity[];
  /** Earliest moment covered: `from`, or later when the row cap cut the window. */
  coverageStart: number;
  partial: boolean;
}

/** Every activity row in [from, to), newest first, at most `cap` rows. */
export async function fetchActivityWindow(
  wallet: string,
  from: number,
  to: number,
  cap = ACTIVITY_ROW_CAP,
): Promise<ActivityWindow> {
  const rows = await collect(
    paginate(
      (cursor) =>
        getActivity({ user: wallet, start: from, end: to - 1, sortDirection: "DESC", cursor }),
      { maxItems: cap },
    ),
  );
  const capped = rows.length >= cap;
  const coverageStart = capped ? Math.min(...rows.map((r) => r.timestamp)) : from;
  return { rows, coverageStart, partial: coverageStart > from };
}

export interface ActivityProfile {
  tradesPerDay: number;
  /** Share of position rows that are redeems / merges / conversions. */
  redeemMergeShare: number;
  rows: number;
}

/** Recent behaviour from the last PROFILE_DAYS (or as far back as the row cap reaches). */
export function activityProfile(rows: Activity[], from: number, to: number): ActivityProfile {
  const position = rows.filter((r) => POSITION_TYPES.has(r.type));
  const capped = rows.length >= ACTIVITY_ROW_CAP;
  const start = capped && rows.length ? Math.min(...rows.map((r) => r.timestamp)) : from;
  const days = Math.max(1 / 24, (to - start) / DAY);
  const rmc = position.filter(
    (r) => r.type === "REDEEM" || r.type === "MERGE" || r.type === "CONVERSION",
  ).length;
  return {
    tradesPerDay: rows.filter((r) => r.type === "TRADE").length / days,
    redeemMergeShare: position.length ? rmc / position.length : 0,
    rows: rows.length,
  };
}

export async function recentProfile(wallet: string, now: number): Promise<ActivityProfile> {
  const from = now - PROFILE_DAYS * DAY;
  const w = await fetchActivityWindow(wallet, from, now);
  return activityProfile(w.rows, from, now);
}
