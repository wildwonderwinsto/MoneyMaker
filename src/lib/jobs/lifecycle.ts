/**
 * Trader lifecycle (owner rework, 2026-12-03).
 *
 *   new wallet ── fails screening ──► cooldown: research data deleted, re-screened after
 *                                     `failCooldownDays` (not blocked: never shown)
 *       └─ qualifies ──► Discover (surfaced_at = now)
 *              ├─ Follow ──► Following
 *              ├─ "No" ────► purge + block("dismissed")             (immediately)
 *              └─ `discoverDays` pass without a follow ──► purge + block("expired")
 *   Following ── pause ──► unfollowed_at = now
 *              └─ `unfollowedDays` pass, no open copy left ──► purge + block("unfollowed")
 *
 * Purging deletes the wallet's research data (traders, positions, P&L, trades, score,
 * follow). Paper positions, fills and signals are never touched, so the paper account's
 * history and balance stay intact. Blocked wallets are never screened, stored or shown again
 * unless pasted into "Follow any wallet".
 */
import { and, eq, inArray, isNotNull, isNull, lt, notExists, sql } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import {
  blockedWallets,
  type BlockReason,
  cursors,
  follows,
  paperPositions,
  traderPnlDaily,
  traderPositions,
  traders,
  traderScores,
  traderTrades,
} from "@/lib/db/schema";
import type { ScoringConfig } from "@/lib/scoring/config";

import { chunk } from "./util";

const DAY_MS = 86_400_000;

/** Every blocked wallet. */
export async function blockedSet(db: Db): Promise<Set<string>> {
  const rows = await db.select({ w: blockedWallets.wallet }).from(blockedWallets);
  return new Set(rows.map((r) => r.w));
}

/** Wallets with a paper copy still open (the engine is still winding them down). */
async function withOpenCopies(db: Db, wallets: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const part of chunk(wallets, 500)) {
    const rows = await db
      .selectDistinct({ w: paperPositions.sourceWallet })
      .from(paperPositions)
      .where(and(eq(paperPositions.status, "open"), inArray(paperPositions.sourceWallet, part)));
    for (const r of rows) out.add(r.w);
  }
  return out;
}

/** Delete a wallet's research data (not its paper history). */
async function deleteResearch(db: Db, part: string[]) {
  await db.delete(traderPositions).where(inArray(traderPositions.wallet, part));
  await db.delete(traderPnlDaily).where(inArray(traderPnlDaily.wallet, part));
  await db.delete(traderTrades).where(inArray(traderTrades.wallet, part));
  await db.delete(traderScores).where(inArray(traderScores.wallet, part));
}

/**
 * Purge and block. A wallet with a copy still open keeps its engine cursor, so its sells
 * keep being mirrored (the engine also recreates a missing cursor, missing sells meanwhile).
 */
export async function purgeWallets(
  db: Db,
  items: Array<{ wallet: string; reason: BlockReason }>,
): Promise<number> {
  if (items.length === 0) return 0;
  const open = await withOpenCopies(
    db,
    items.map((i) => i.wallet),
  );
  for (const part of chunk(items, 500)) {
    const wallets = part.map((i) => i.wallet);
    await db.transaction(async (tx) => {
      await deleteResearch(tx as unknown as Db, wallets);
      await tx.delete(follows).where(inArray(follows.wallet, wallets));
      await tx.delete(traders).where(inArray(traders.wallet, wallets));
      const noCopies = wallets.filter((w) => !open.has(w));
      if (noCopies.length) await tx.delete(cursors).where(inArray(cursors.wallet, noCopies));
      await tx
        .insert(blockedWallets)
        .values(part.map((i) => ({ wallet: i.wallet, reason: i.reason })))
        .onConflictDoNothing();
    });
  }
  return items.length;
}

/**
 * A wallet that failed screening: delete its research data and keep a slim row stamped
 * with the check, so discovery skips it for `failCooldownDays`. Not blocked.
 */
export async function discardFailed(db: Db, wallets: string[], now: Date): Promise<void> {
  for (const part of chunk(wallets, 500)) {
    await deleteResearch(db, part);
    await db
      .update(traders)
      .set({
        lastCheckedAt: now,
        marketsAtCheck: sql`${traders.marketsTraded}`,
        lastBackfillAt: null,
        surfacedAt: null,
      })
      .where(inArray(traders.wallet, part));
  }
}

/** Who the purge pass would remove now, and why. */
export async function dueForPurge(
  db: Db,
  cfg: Pick<ScoringConfig, "discoverDays" | "unfollowedDays">,
  now = new Date(),
): Promise<Array<{ wallet: string; reason: BlockReason }>> {
  // Shown in Discover for discoverDays and never followed.
  const expired = await db
    .select({ w: traders.wallet })
    .from(traders)
    .where(
      and(
        isNotNull(traders.surfacedAt),
        lt(traders.surfacedAt, new Date(now.getTime() - cfg.discoverDays * DAY_MS)),
        notExists(db.select().from(follows).where(eq(follows.wallet, traders.wallet))),
      ),
    );
  // Paused for unfollowedDays (a follow paused before unfollowedAt existed counts from now).
  const paused = await db
    .select({ w: follows.wallet })
    .from(follows)
    .where(
      and(
        eq(follows.enabled, false),
        lt(follows.unfollowedAt, new Date(now.getTime() - cfg.unfollowedDays * DAY_MS)),
      ),
    );
  const open = await withOpenCopies(
    db,
    paused.map((p) => p.w),
  );
  return [
    ...expired.map((r) => ({ wallet: r.w, reason: "expired" as const })),
    ...paused
      .filter((p) => !open.has(p.w))
      .map((p) => ({ wallet: p.w, reason: "unfollowed" as const })),
  ];
}

/** Paused follows with no unfollow time (older versions): their clock starts now. */
async function stampLegacyPauses(db: Db, now: Date) {
  await db
    .update(follows)
    .set({ unfollowedAt: now })
    .where(and(eq(follows.enabled, false), isNull(follows.unfollowedAt)));
}

/** The daily purge pass, as `purgeMode` says: off, report only, or on. */
export async function runPurge(
  db: Db,
  cfg: Pick<ScoringConfig, "discoverDays" | "unfollowedDays" | "purgeMode">,
  log: (m: string) => void,
  now = new Date(),
): Promise<{ mode: string; expired: number; unfollowed: number; purged: number }> {
  await stampLegacyPauses(db, now);
  if (cfg.purgeMode === "off") return { mode: "off", expired: 0, unfollowed: 0, purged: 0 };
  const due = await dueForPurge(db, cfg, now);
  const expired = due.filter((d) => d.reason === "expired").length;
  const unfollowed = due.length - expired;
  if (cfg.purgeMode === "report") {
    log(
      `purge (report only): would remove ${expired} expired and ${unfollowed} unfollowed traders: ${due
        .slice(0, 20)
        .map((d) => d.wallet)
        .join(", ")}${due.length > 20 ? ", …" : ""}`,
    );
    return { mode: "report", expired, unfollowed, purged: 0 };
  }
  const purged = await purgeWallets(db, due);
  log(`purged and blocked ${expired} expired and ${unfollowed} unfollowed traders`);
  return { mode: "on", expired, unfollowed, purged };
}
