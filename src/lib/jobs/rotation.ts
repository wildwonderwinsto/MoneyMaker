/**
 * Which wallets the daily run screens (owner rework, 2026-12-03).
 *
 *   keep   followed traders (copying, up to `followedCap` a day, oldest check first) and
 *          every trader in Discover (at most `discoverDays` old, so the set stays small)
 *   fresh  the best-ranked wallets from today's discovery, up to `freshCap`
 *
 * Blocked wallets are never picked. Discovery already skipped wallets in cooldown.
 */
import { and, eq, isNotNull, notExists } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import { follows, traders } from "@/lib/db/schema";

import { blockedSet } from "./lifecycle";

export interface RotationOptions {
  followedCap: number;
  freshCap: number;
}

export const DEFAULT_ROTATION: RotationOptions = { followedCap: 40, freshCap: 400 };

export async function pickDailyWallets(
  db: Db,
  ranked: string[],
  opts: RotationOptions,
): Promise<{ keep: string[]; fresh: string[]; followed: number; discover: number }> {
  const blocked = await blockedSet(db);
  const followRows = await db
    .select({ w: follows.wallet, enabled: follows.enabled, checked: traders.lastCheckedAt })
    .from(follows)
    .leftJoin(traders, eq(traders.wallet, follows.wallet));
  // Never checked first, then oldest check first, so every follow is re-checked in turn.
  // Paused follows aren't re-checked (they're on their way out).
  const followed = followRows
    .filter((r) => r.enabled && !blocked.has(r.w))
    .sort((a, b) => (a.checked?.getTime() ?? 0) - (b.checked?.getTime() ?? 0))
    .slice(0, opts.followedCap)
    .map((r) => r.w);
  const discover = (
    await db
      .select({ w: traders.wallet })
      .from(traders)
      .where(
        and(
          isNotNull(traders.surfacedAt),
          notExists(db.select().from(follows).where(eq(follows.wallet, traders.wallet))),
        ),
      )
  )
    .map((r) => r.w)
    .filter((w) => !blocked.has(w));
  const keep = [...new Set([...followed, ...discover])];
  // Any followed wallet, paused too, is never "new": a fresh wallet that fails is discarded.
  const known = new Set([...keep, ...followRows.map((r) => r.w)]);
  const fresh = ranked.filter((w) => !blocked.has(w) && !known.has(w)).slice(0, opts.freshCap);
  return { keep, fresh, followed: followed.length, discover: discover.length };
}
