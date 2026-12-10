"use server";

import { eq } from "drizzle-orm";
import { refresh } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";

import { checkPasswordAndSetCookie, clearAdminCookie, requireAdmin } from "@/lib/admin";
import { ensureDefaultAccount, loadAccountState, resetAccount } from "@/lib/copy/account";
import { RiskConfigSchema } from "@/lib/copy/config";
import { notifyEngine } from "@/lib/copy/runner";
import { resumeAfterTakeProfit } from "@/lib/copy/take-profit";
import {
  executeHedge,
  exitAll,
  exitTrader,
  withEngineLease,
  type ExitResult,
} from "@/lib/copy/tick";
import { getDb } from "@/lib/db/client";
import { blockedWallets, cursors, follows } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { usd } from "@/lib/format";
import { allowAttempt, clearAttempts, limiterKey } from "@/lib/rate-limit";
import { ScoringConfigSchema } from "@/lib/scoring/config";
import { purgeWallets } from "@/lib/jobs/lifecycle";
import { getRecommendation } from "@/lib/queries";
import { getRiskConfig, SCORING_KEY, writeSettingIfUnchanged } from "@/lib/settings";
import { startOver } from "@/lib/start-over";

export interface ActionResult {
  ok: boolean;
  message: string;
}

const Wallet = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^0x[0-9a-f]{40}$/, "Not a valid wallet address");

/**
 * Every state-changing action runs through here: admin check first (the UI hiding a
 * control is not a security boundary), then the change, then a UI refresh.
 */
async function adminOnly(fn: () => Promise<string>): Promise<ActionResult> {
  try {
    await requireAdmin();
    const message = await fn();
    refresh();
    return { ok: true, message };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Something went wrong" };
  }
}

async function clientIp(): Promise<string> {
  return limiterKey(await headers());
}

export async function unlockAction(_prev: ActionResult | null, form: FormData) {
  if (!env().ADMIN_PASSWORD) {
    return {
      ok: false,
      message: "Changes are locked: ADMIN_PASSWORD isn't set on the server.",
    } satisfies ActionResult;
  }
  const ip = await clientIp();
  if (!allowAttempt(`unlock:${ip}`)) {
    return {
      ok: false,
      message: "Too many wrong passwords. Try again in 15 minutes.",
    } satisfies ActionResult;
  }
  const ok = await checkPasswordAndSetCookie(String(form.get("password") ?? ""));
  if (ok) {
    clearAttempts(`unlock:${ip}`);
    refresh();
  }
  return { ok, message: ok ? "Unlocked" : "Wrong password" } satisfies ActionResult;
}

export async function lockAction() {
  await clearAdminCookie();
  refresh();
}

export async function setFollowAction(wallet: string, enabled: boolean): Promise<ActionResult> {
  return adminOnly(async () => {
    const w = Wallet.parse(wallet);
    // One transaction: the engine must never see the re-follow with the old cursor (it
    // would replay every trade made while unfollowed).
    await getDb().transaction(async (tx) => {
      if (enabled) {
        // Re-following starts fresh from now instead of replaying missed trades.
        await tx.delete(cursors).where(eq(cursors.wallet, w));
        // Following a blocked wallet (pasted in) is the owner's explicit override.
        await tx.delete(blockedWallets).where(eq(blockedWallets.wallet, w));
      }
      // Pausing starts the unfollow clock (purged and blocked after `unfollowedDays`).
      const unfollowedAt = enabled ? null : new Date();
      await tx
        .insert(follows)
        .values({ wallet: w, enabled, unfollowedAt })
        .onConflictDoUpdate({ target: follows.wallet, set: { enabled, unfollowedAt } });
    });
    await notifyEngine();
    return enabled
      ? "Following — new trades will be paper-copied"
      : "Paused — no new copies. Open copies still close when this trader sells. Removed for good after the unfollow period unless you resume.";
  });
}

/** Drop a paused trader for good: data deleted, blocked. Open copies still close on their sells. */
export async function removeFollowAction(wallet: string): Promise<ActionResult> {
  return adminOnly(async () => {
    const w = Wallet.parse(wallet);
    const db = getDb();
    const [row] = await db.select().from(follows).where(eq(follows.wallet, w));
    if (!row) throw new Error("Not on your list");
    if (row.enabled) throw new Error("Pause copying before removing a trader");
    await purgeWallets(db, [{ wallet: w, reason: "unfollowed" }]);
    await notifyEngine();
    return "Removed for good — they won't be suggested again";
  });
}

function dismissMessage(r: ExitResult): string {
  if (r.skipped) {
    return "Removed for good. The engine was busy, so open copies weren't sold; they'll close when this trader sells.";
  }
  const parts = ["Removed for good"];
  if (r.sold > 0) {
    parts.push(
      `sold ${r.sold} open position${r.sold === 1 ? "" : "s"} for ${usd(r.proceeds)} (${usd(r.pnl, { sign: true })})`,
    );
  }
  if (r.left > 0) {
    parts.push(
      `${r.left} couldn't be sold now and will close when this trader sells or the market resolves`,
    );
  }
  return parts.join(" · ");
}

export async function setWeightAction(wallet: string, weight: number): Promise<ActionResult> {
  return adminOnly(async () => {
    const w = Wallet.parse(wallet);
    const value = z.number().min(0).max(5).parse(weight);
    await getDb().update(follows).set({ weight: value }).where(eq(follows.wallet, w));
    return `Weight set to ${value}×`;
  });
}

/**
 * Follow the Recommended tab's set at its suggested weights. Worked out again here from the
 * database (the page's numbers are never trusted). Traders already followed only get their
 * weight changed; nobody is paused or removed.
 */
export async function applyRecommendationAction(): Promise<ActionResult> {
  return adminOnly(async () => {
    const { rec, rows } = await getRecommendation();
    if (rec.picks.length === 0) throw new Error("Nobody to recommend right now");
    let added = 0;
    await getDb().transaction(async (tx) => {
      for (const p of rec.picks) {
        if (rows.get(p.wallet)?.following === true) {
          await tx.update(follows).set({ weight: p.weight }).where(eq(follows.wallet, p.wallet));
          continue;
        }
        // Same as Follow: start fresh from now, lift any block, stop the unfollow clock.
        await tx.delete(cursors).where(eq(cursors.wallet, p.wallet));
        await tx.delete(blockedWallets).where(eq(blockedWallets.wallet, p.wallet));
        await tx
          .insert(follows)
          .values({ wallet: p.wallet, enabled: true, unfollowedAt: null, weight: p.weight })
          .onConflictDoUpdate({
            target: follows.wallet,
            set: { enabled: true, unfollowedAt: null, weight: p.weight },
          });
        added++;
      }
    });
    await notifyEngine();
    const n = rec.picks.length;
    return `Weights set for ${n} trader${n === 1 ? "" : "s"}${added ? `, ${added} newly followed` : ""}`;
  });
}

export async function addFollowAction(_prev: ActionResult | null, form: FormData) {
  return setFollowAction(String(form.get("wallet") ?? ""), true);
}

/**
 * Say "no" to a trader (owner rework, 2026-12-03): stop copying, sell whatever was copied
 * from them (and its hedges) right away, delete their research data and block the wallet so
 * it is never suggested again.
 */
export async function dismissTraderAction(wallet: string): Promise<ActionResult> {
  return adminOnly(async () => {
    const w = Wallet.parse(wallet);
    const db = getDb();
    await db.transaction(async (tx) => {
      await tx
        .insert(blockedWallets)
        .values({ wallet: w, reason: "dismissed" })
        .onConflictDoNothing();
      await tx.delete(follows).where(eq(follows.wallet, w));
    });
    const exit = await exitTrader(db, w);
    await purgeWallets(db, [{ wallet: w, reason: "dismissed" }]);
    await notifyEngine();
    return dismissMessage(exit);
  });
}

/** What Sell all did, in one line. */
function sellAllMessage(r: ExitResult): string {
  if (r.skipped) return "The engine was busy, so nothing was sold. Try again in a moment.";
  const kept = r.kept ?? 0;
  if (r.sold === 0 && r.left === 0 && kept === 0) return "No open positions to sell";
  const parts: string[] = [];
  if (r.sold > 0) {
    parts.push(
      `Sold ${r.sold} position${r.sold === 1 ? "" : "s"} for ${usd(r.proceeds)} (${usd(r.pnl, { sign: true })})`,
    );
  }
  if (r.left > 0) {
    parts.push(
      `${r.left} couldn't be sold now (no buyers, market closed, or below your sell floor) and stay open`,
    );
  }
  if (kept > 0) {
    parts.push(
      r.sold > 0
        ? `${kept} wouldn't sell at a profit and stay open`
        : `None of your ${kept} sellable position${kept === 1 ? "" : "s"} would sell at a profit right now, so nothing was sold`,
    );
  }
  return parts.join(" · ");
}

/**
 * Sell every open paper position at the best bids right now (copies and hedges), or with
 * `profitOnly` just the ones that would sell at a profit. Following is untouched: new trades
 * are still copied.
 */
export async function sellAllAction(profitOnly = false): Promise<ActionResult> {
  try {
    await requireAdmin();
    // Arguments come from the browser: anything but a real `true` means sell all.
    const r = await exitAll(getDb(), Date.now(), { profitOnly: profitOnly === true });
    refresh();
    return { ok: !r.skipped, message: sellAllMessage(r) };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Something went wrong" };
  }
}

/**
 * Resume copying after the take-profit target paused it. The next target is measured from
 * equity now, so it doesn't sell everything again straight away.
 */
export async function resumeCopyingAction(): Promise<ActionResult> {
  return adminOnly(async () => {
    const db = getDb();
    const account = await ensureDefaultAccount(db);
    const equity = await withEngineLease(db, async (locked) => {
      const state = await loadAccountState(locked, account.id);
      await resumeAfterTakeProfit(locked, account, state.equity);
      return state.equity;
    });
    await notifyEngine();
    return `Copying resumed. The next target is measured from ${usd(equity)}.`;
  });
}

export async function resetPaperAction(_prev: ActionResult | null, form: FormData) {
  return adminOnly(async () => {
    const balance = z.coerce.number().min(10).max(10_000_000).parse(form.get("balance"));
    const db = getDb();
    const account = await ensureDefaultAccount(db);
    await withEngineLease(db, (locked) => resetAccount(locked, account.id, balance));
    return `Paper account reset to $${balance.toLocaleString()}`;
  });
}

/**
 * Save a settings group. Takes a plain object (not FormData): the client form keeps its
 * own state, so React's automatic form reset can never revert a field after saving.
 * `base` is what the page loaded; the save is refused if the stored settings have changed
 * since (a stale tab must not undo newer changes).
 */
export async function saveSettingsAction(
  kind: "risk" | "scoring",
  values: unknown,
  base: unknown,
): Promise<ActionResult> {
  return adminOnly(async () => {
    const schema = kind === "risk" ? RiskConfigSchema : ScoringConfigSchema;
    const parsed = schema.safeParse(values);
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
    const key = kind === "risk" ? "risk" : SCORING_KEY;
    await writeSettingIfUnchanged(getDb(), key, schema, base, parsed.data);
    if (kind === "risk") await notifyEngine();
    return kind === "risk"
      ? "Saved — the copy engine uses these from its next trade"
      : "Saved — applies from the next daily screening run";
  });
}

/**
 * Settings → Storage → Start over: delete all data, keep settings (owner, 2026-11-10).
 * The typed confirmation is checked again on the server.
 */
export async function startOverAction(confirm: string): Promise<ActionResult> {
  try {
    await requireAdmin();
    const r = await startOver(getDb(), z.string().max(100).parse(confirm));
    if (r.ok) {
      await notifyEngine(); // the follow list is empty now
      refresh();
    }
    return r;
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Something went wrong" };
  }
}

/** Buy the other side of a copied position to limit its loss (paper). */
export async function hedgeAction(
  positionId: number,
  mode: "lock" | "breakeven",
): Promise<ActionResult> {
  try {
    await requireAdmin();
    const id = z.number().int().positive().parse(positionId);
    const m = z.enum(["lock", "breakeven"]).parse(mode);
    const db = getDb();
    const [account, cfg] = await Promise.all([ensureDefaultAccount(db), getRiskConfig(db)]);
    // A manual hedge may use any available cash; the admin sees the cost first.
    const res = await withEngineLease(db, (locked) =>
      executeHedge(locked, account.id, id, m, cfg, { maxCost: Number.POSITIVE_INFINITY }),
    );
    if (res.ok) refresh();
    return { ok: res.ok, message: res.message };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Something went wrong" };
  }
}
