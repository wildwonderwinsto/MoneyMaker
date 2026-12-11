/**
 * Take profit: once paper equity is `takeProfitPct` above its base, the engine sells every
 * open position. The base is the starting balance until the target is first hit; after
 * that it is the equity when copying resumed (pause), right after the sale (continue), or
 * right after buying the sold shares back (rebuy).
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
  /** Equity (at midpoint prices) that set it off, and the target it reached. */
  equity: z.number(),
  target: z.number(),
  /** What selling everything did. */
  sold: z.number(),
  left: z.number(),
  proceeds: z.number(),
  pnl: z.number(),
  /** Equity right after the sale (bids are below midpoints, so a little under `equity`). */
  equityAfter: z.number(),
  /** "Buy back" mode: positions bought back, what that cost, and sold ones that couldn't be. */
  rebought: z.number().optional(),
  rebuyCost: z.number().optional(),
  notRebought: z.number().optional(),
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
}

/** State written before the account was last reset belongs to the old account. */
function current(state: TakeProfitState, account: Pick<Account, "resetAt">): TakeProfitState {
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
  const state = current(raw, account);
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
  state: Omit<TakeProfitState, "at">,
  now = new Date(),
): Promise<void> {
  return writeSetting(db, TAKE_PROFIT_KEY, { ...state, at: now.toISOString() });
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
  const state = current(await readTakeProfitState(db), account);
  await writeTakeProfitState(db, {
    base: equity > 0 ? equity : null,
    pausedAt: null,
    last: state.last,
  });
}
