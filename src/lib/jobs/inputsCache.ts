/**
 * Per-run cache of each trader's scoring history (positions + daily PnL), so one daily run
 * downloads it once. Scoring and the backtest each loaded every backfilled trader's full
 * history from the database: ~8M position rows in 26 days, most of Supabase's billed
 * egress (measured 2026-11-29).
 *
 * Only active inside `withInputsCache` (the daily job); everywhere else `loadInputs` reads
 * the database as before. Every write to a trader's positions or PnL calls `forgetInputs`
 * for that trader, so a later stage of the same run reloads it.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { PnlSeriesPoint, PositionRecord } from "@/lib/scoring/metrics";

export interface CachedHistory {
  positions: PositionRecord[];
  pnlSeries: PnlSeriesPoint[];
}

const store = new AsyncLocalStorage<Map<string, CachedHistory>>();

/** Run `fn` with a fresh cache (nested calls share the outer one). */
export function withInputsCache<T>(fn: () => Promise<T>): Promise<T> {
  if (store.getStore()) return fn();
  return store.run(new Map(), fn);
}

/** The active run's cache, or undefined outside `withInputsCache`. */
export function inputsCache(): Map<string, CachedHistory> | undefined {
  return store.getStore();
}

/** Drop cached history for wallets whose positions or PnL just changed. */
export function forgetInputs(wallets: Iterable<string>) {
  const cache = store.getStore();
  if (!cache) return;
  for (const w of wallets) cache.delete(w);
}
