/**
 * The Traders page's sorting, pace filter and clocks (owner rework, 2026-12-03). Pure (no
 * I/O) so the order and the countdowns are tested.
 */
import type { ScoreCheck } from "@/lib/db/schema";
import type { TraderMetrics } from "@/lib/scoring/metrics";
import { shrunkConsistency } from "@/lib/scoring/score";

const DAY_MS = 86_400_000;

export const SORTS = [
  { value: "score", label: "Best score" },
  { value: "copy", label: "Copy return" },
  { value: "active", label: "Most active" },
  { value: "consistent", label: "Most consistent" },
  { value: "expiring", label: "Expiring soonest" },
  { value: "newest", label: "Newest found" },
] as const;
export type SortKey = (typeof SORTS)[number]["value"];

export const PACES = [
  { value: "any", label: "Any pace" },
  { value: "weekly", label: "Several a week" },
  { value: "daily", label: "Daily+" },
] as const;
export type PaceKey = (typeof PACES)[number]["value"];

export function parseSort(v: unknown): SortKey {
  return SORTS.find((s) => s.value === v)?.value ?? "score";
}
export function parsePace(v: unknown): PaceKey {
  return PACES.find((p) => p.value === v)?.value ?? "any";
}

/** The fields sorting and filtering read. */
export interface ViewRow {
  score: number | null;
  surfacedAt: Date | null;
  metrics: Partial<TraderMetrics> | null;
}

/** Whole days left before a Discover trader is purged (0 = goes at the next daily run). */
export function daysLeft(
  surfacedAt: Date | null,
  discoverDays: number,
  now = Date.now(),
): number | null {
  if (!surfacedAt) return null;
  return Math.max(0, Math.ceil((surfacedAt.getTime() + discoverDays * DAY_MS - now) / DAY_MS));
}

/** Days left on a paused follow's unfollow clock. */
export function unfollowDaysLeft(
  unfollowedAt: Date | null,
  unfollowedDays: number,
  now = Date.now(),
): number | null {
  return daysLeft(unfollowedAt, unfollowedDays, now);
}

/** Several a week = ≥ 3 trades a week on ≥ 3 of the last 4 weeks; daily = ≥ 20 of 30 days. */
export function matchesPace(m: Partial<TraderMetrics> | null, pace: PaceKey): boolean {
  if (pace === "any") return true;
  if (!m) return false;
  if (pace === "daily") return (m.activeDays30 ?? 0) >= 20;
  return (m.tradesPerWeek ?? 0) >= 3 && (m.activeWeeks4 ?? 0) >= 3;
}

const consistency = (m: Partial<TraderMetrics> | null) => shrunkConsistency(m ?? {});

export function sortRows<T extends ViewRow>(rows: T[], sort: SortKey): T[] {
  const key: Record<SortKey, (r: T) => number> = {
    score: (r) => r.score ?? -1,
    copy: (r) => r.metrics?.copyRoiShrunk ?? -Infinity,
    active: (r) => r.metrics?.copyableBuys30d ?? r.metrics?.trades30d ?? 0,
    consistent: (r) => consistency(r.metrics),
    // Soonest first = oldest surfaced first.
    expiring: (r) => -(r.surfacedAt?.getTime() ?? Infinity),
    newest: (r) => r.surfacedAt?.getTime() ?? 0,
  };
  return [...rows].sort((a, b) => key[sort](b) - key[sort](a) || (b.score ?? 0) - (a.score ?? 0));
}

/** Checks a trader now fails, hard ones first (the card's ⚠ chips). */
export function failing(checks: ScoreCheck[]): ScoreCheck[] {
  return checks.filter((c) => !c.ok).sort((a, b) => Number(!!b.hard) - Number(!!a.hard));
}
