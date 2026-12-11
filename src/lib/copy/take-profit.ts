/**
 * Take profit: once selling every open position would bring paper money `takeProfitPct`
 * above its base (cash plus what buyers pay right now, not equity at midpoints), the engine
 * sells them. The base is the starting balance until the target is first hit; after
 * that it is the equity when copying resumed (pause) or right after the sale (continue).
 *
 * State lives in app_settings ("take_profit"). State written before the account's last
 * reset (or Start over) is ignored, so a fresh account starts from its new balance.
 */
import { z } from "zod";

import type { Db } from "@/lib/db/client";
import { readSetting, writeSetting } from "@/lib/settings";

import type { Account } from "./account";
import type { RiskConfig } from "./config";

export const TAKE_PROFIT_KEY = "take_profit";

const LastHitSchema = z.object({
  /** When the target was hit (ISO). */
  at: z.string(),
  /**
   * What selling everything would fetch when it went off (cash + the sale at the bids,
   * plus anything that couldn't sell at its mark), and the target it reached. Before
   * 2026-12-11 this was equity at midpoints.
   */
  equity: z.number(),
  target: z.number(),
  /** What selling everything did. */
  sold: z.number(),
  left: z.number(),
  proceeds: z.number(),
  pnl: z.number(),
  /** Equity right after the sale. */
  equityAfter: z.number(),
});
export type TakeProfitHit = z.infer<typeof LastHitSchema>;

export const TakeProfitStateSchema = z.object({
  /** Equity the target is measured from; null = the account's starting balance. */
  base: z.number().positive().nullable().default(null),
  /** When this state was written (ISO, wall clock). Older than the last reset = ignored. */
  at: z.string().nullable().default(null),
  /** Set while copying is paused after taking profit ("pause" mode). */
  pausedAt: z.string().nullable().default(null),
  last: LastHitSchema.nullable().default(null),
  /**
   * Last check where equity at midpoints was past the target but selling would fetch less,
   * so it waited. Cleared once equity drops back under the target or it sells.
   */
  waiting: z
    .object({ at: z.string(), equity: z.number(), sellValue: z.number() })
    .nullable()
    .default(null),
});
export type TakeProfitState = z.infer<typeof TakeProfitStateSchema>;

export interface TakeProfitStatus {
  on: boolean;
  /** Equity the target is measured from. */
  base: number;
  /** Equity that sets it off; null when off. */
  target: number | null;
  /** Copying paused after taking profit (only while the setting is on). */
  paused: boolean;
  pausedAt: Date | null;
  last: TakeProfitHit | null;
  /** Past the target at midpoints, but selling would fetch less (see the state). */
  waiting: TakeProfitState["waiting"];
}

/** State written before the account was last reset belongs to the old account. */
export function currentTakeProfitState(
  state: TakeProfitState,
  account: Pick<Account, "resetAt">,
): TakeProfitState {
  const stale =
    state.at === null ||
    (account.resetAt !== null && new Date(state.at).getTime() < account.resetAt.getTime());
  return stale ? TakeProfitStateSchema.parse({}) : state;
}

export function takeProfitStatus(
  cfg: Pick<RiskConfig, "takeProfitPct">,
  account: Pick<Account, "resetAt" | "startingBalance">,
  raw: TakeProfitState,
): TakeProfitStatus {
  const state = currentTakeProfitState(raw, account);
  const on = cfg.takeProfitPct > 0;
  const base = state.base ?? account.startingBalance;
  const paused = on && state.pausedAt !== null;
  return {
    on,
    base,
    target: on ? base * (1 + cfg.takeProfitPct) : null,
    paused,
    pausedAt: paused ? new Date(state.pausedAt!) : null,
    last: state.last,
    waiting: on && !paused ? state.waiting : null,
  };
}

export function readTakeProfitState(db: Db): Promise<TakeProfitState> {
  return readSetting(db, TAKE_PROFIT_KEY, TakeProfitStateSchema);
}

export async function loadTakeProfit(
  db: Db,
  cfg: Pick<RiskConfig, "takeProfitPct">,
  account: Pick<Account, "resetAt" | "startingBalance">,
): Promise<TakeProfitStatus> {
  return takeProfitStatus(cfg, account, await readTakeProfitState(db));
}

export function writeTakeProfitState(
  db: Db,
  state: Omit<TakeProfitState, "at" | "waiting"> & Partial<Pick<TakeProfitState, "waiting">>,
  now = new Date(),
): Promise<void> {
  return writeSetting(db, TAKE_PROFIT_KEY, {
    ...state,
    waiting: state.waiting ?? null,
    at: now.toISOString(),
  });
}

/**
 * Resume copying after taking profit: the next target is measured from `equity` (so it
 * doesn't sell again straight away). Keeps the last hit for display.
 */
export async function resumeAfterTakeProfit(
  db: Db,
  account: Pick<Account, "resetAt" | "startingBalance">,
  equity: number,
): Promise<void> {
  const state = currentTakeProfitState(await readTakeProfitState(db), account);
  await writeTakeProfitState(db, {
    base: equity > 0 ? equity : null,
    pausedAt: null,
    last: state.last,
    waiting: null,
  });
}
