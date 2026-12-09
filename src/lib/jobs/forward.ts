/**
 * The daily run's forward-log step (src/lib/forward-log.ts): save this week's Recommended
 * forecast, and grade every forecast whose 30 days (plus a week) are over.
 */
import { and, desc, inArray, isNull, lte } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import { forecastLog, traders, type ForecastPickResult } from "@/lib/db/schema";
import {
  currentRecommendation,
  GRADE_AFTER_DAYS,
  gradePicks,
  HORIZON_DAYS,
  LOG_EVERY_DAYS,
} from "@/lib/forward-log";
import { getPositions, paginate } from "@/lib/polymarket/data";
import { DEFAULT_MODEL } from "@/lib/recommend";
import type { PositionRecord } from "@/lib/scoring/metrics";

import { positionRow } from "./backfill";
import { loadPositions, toPositionRecord } from "./score";

const DAY_MS = 86_400_000;
/** Most positions fetched per list when grading a trader whose data is gone. */
const MAX_FETCHED = 5_000;
/** After this many days past due, a forecast whose bets can't be fetched is graded without them. */
const GIVE_UP_DAYS = 30;

/** Save the Recommended tab's forecast unless one was saved in the last week. */
export async function logForecast(db: Db, now: Date): Promise<{ logged: boolean; picks: number }> {
  const [last] = await db
    .select({ madeAt: forecastLog.madeAt })
    .from(forecastLog)
    .orderBy(desc(forecastLog.madeAt))
    .limit(1);
  // Half a day of slack, so a run a little earlier than last week's still logs.
  if (last && now.getTime() - last.madeAt.getTime() < (LOG_EVERY_DAYS - 0.5) * DAY_MS) {
    return { logged: false, picks: 0 };
  }
  const { rec, copyFilter } = await currentRecommendation(db);
  if (rec.picks.length === 0) return { logged: false, picks: 0 };
  await db.insert(forecastLog).values({
    madeAt: now,
    dueAt: new Date(now.getTime() + HORIZON_DAYS * DAY_MS),
    equity: rec.equity,
    expectedProfit: rec.expectedProfit,
    profitSd: rec.profitSd,
    chanceUp: rec.chanceUp,
    badMonth: rec.badMonth,
    goodMonth: rec.goodMonth,
    picks: rec.picks.map((p) => ({
      wallet: p.wallet,
      weight: p.weight,
      stakeUsd: p.stakeUsd,
      expectedProfit: p.expectedProfit,
      profitSd: p.profitSd,
      chanceUp: p.chanceUp,
    })),
    model: { ...DEFAULT_MODEL },
    copyFilter,
  });
  return { logged: true, picks: rec.picks.length };
}

/**
 * A wallet's positions with any activity since `since` (epoch seconds), straight from
 * Polymarket, for a trader whose stored history is gone or stale. Game start times aren't
 * known here, so in-play bets can't be told apart (a small difference from stored data).
 */
export async function fetchPositionsSince(
  wallet: string,
  since: number,
): Promise<PositionRecord[]> {
  const byToken = new Map<string, PositionRecord>();
  for (const status of ["CLOSED", "OPEN"] as const) {
    const pages = paginate(
      (cursor) => getPositions({ user: wallet, status, cursor, sortBy: "TIMESTAMP" }),
      { maxItems: MAX_FETCHED },
    );
    // Newest activity first: stop at the first position last touched before `since`.
    for await (const p of pages) {
      if (p.last_event_at != null && p.last_event_at < since) break;
      const row = positionRow(p);
      if (row.sharesBought == null) continue;
      const won = p.status === "REDEEMABLE" ? true : p.status === "REDEEMABLE_LOST" ? false : null;
      byToken.set(
        p.token_id,
        toPositionRecord({
          conditionId: row.conditionId,
          tokenId: row.tokenId,
          eventId: row.eventId ?? null,
          category: null,
          status: row.status ?? null,
          avgPrice: row.avgPrice ?? null,
          size: row.size ?? null,
          sharesBought: row.sharesBought,
          realizedPnl: row.realizedPnl ?? null,
          unrealizedPnl: row.unrealizedPnl ?? null,
          won,
          firstEntryAt: row.firstEntryAt ?? null,
          lastActivityAt: row.lastActivityAt ?? null,
          endDate: row.endDate ?? null,
        }),
      );
    }
  }
  return [...byToken.values()];
}

/**
 * Grade every forecast due (30 days + GRADE_AFTER_DAYS old). A trader's stored positions are
 * used when they were fetched after the 30 days ended; otherwise (purged, or not re-checked
 * lately) they're fetched. If a fetch fails the forecast waits for tomorrow's run, up to
 * GIVE_UP_DAYS, then is graded with that trader counted as 0 and marked missing.
 */
export async function gradeDue(
  db: Db,
  now: Date,
  log: (m: string) => void,
  fetch: typeof fetchPositionsSince = fetchPositionsSince,
): Promise<{ graded: number; waiting: number }> {
  const due = await db
    .select()
    .from(forecastLog)
    .where(
      and(
        isNull(forecastLog.gradedAt),
        lte(forecastLog.dueAt, new Date(now.getTime() - GRADE_AFTER_DAYS * DAY_MS)),
      ),
    )
    .orderBy(forecastLog.madeAt);
  let graded = 0;
  let waiting = 0;
  for (const row of due) {
    const wallets = row.picks.map((p) => p.wallet);
    const [stored, checked] = await Promise.all([
      loadPositions(db, wallets),
      db
        .select({ wallet: traders.wallet, at: traders.lastBackfillAt })
        .from(traders)
        .where(inArray(traders.wallet, wallets)),
    ]);
    const fresh = new Set(
      checked.filter((c) => c.at && c.at.getTime() >= row.dueAt.getTime()).map((c) => c.wallet),
    );
    const giveUp = now.getTime() - row.dueAt.getTime() > (GRADE_AFTER_DAYS + GIVE_UP_DAYS) * DAY_MS;
    const positions = new Map<
      string,
      { source: ForecastPickResult["source"]; list: PositionRecord[] }
    >();
    let failed = false;
    for (const w of wallets) {
      if (fresh.has(w)) {
        positions.set(w, { source: "stored", list: stored.get(w) ?? [] });
        continue;
      }
      try {
        positions.set(w, { source: "fetched", list: await fetch(w, row.madeAt.getTime() / 1000) });
      } catch (err) {
        log(`forward log: couldn't fetch ${w}: ${err instanceof Error ? err.message : err}`);
        if (!giveUp) {
          failed = true;
          break;
        }
        positions.set(w, { source: "missing", list: [] });
      }
    }
    if (failed) {
      waiting++;
      continue;
    }
    const drag = row.model.copyDrag ?? DEFAULT_MODEL.copyDrag;
    const { results, actualProfit } = gradePicks(
      row.picks,
      positions,
      row.madeAt,
      row.copyFilter,
      drag,
    );
    await db
      .update(forecastLog)
      .set({ gradedAt: now, actualProfit, results })
      .where(and(isNull(forecastLog.gradedAt), inArray(forecastLog.id, [row.id])));
    log(
      `forward log: forecast of ${row.madeAt.toISOString().slice(0, 10)} graded: ${actualProfit.toFixed(2)} actual vs ${row.expectedProfit.toFixed(2)} ± ${row.profitSd.toFixed(2)} forecast`,
    );
    graded++;
  }
  return { graded, waiting };
}

/**
 * The daily run's step. A failure here is logged and reported in the run's stats but doesn't
 * fail the run: screening already did the day's real work.
 */
export async function runForwardLog(db: Db, now: Date, log: (m: string) => void) {
  try {
    const grading = await gradeDue(db, now, log);
    const saved = await logForecast(db, now);
    log(
      `forward log: ${saved.logged ? `saved this week's forecast (${saved.picks} traders)` : "no forecast saved today"}, ${grading.graded} graded, ${grading.waiting} waiting on a fetch`,
    );
    return { ...saved, ...grading };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log(`forward log failed: ${error}`);
    return { error };
  }
}
