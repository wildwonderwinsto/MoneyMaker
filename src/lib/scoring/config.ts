import { z } from "zod";

/**
 * Screening thresholds (owner rework, 2026-12-03). Stored in app_settings ("screening") and
 * editable from the Settings page; every field has a default.
 *
 * The funnel runs cheap stages first:
 *   Stage 0  discovery pre-filter (lifetime stats, one call per wallet)
 *   Stage 1  pace + weekly consistency (daily P&L and trade counts, one call)
 *   Stage 2  positions over the last `windowDays` (sample, edge, concentration, bots,
 *            copyable share)
 *   Stage 3  copy replay (copied `copyDelaySeconds` late, with slippage and fees)
 * A trader qualifies when every hard check passes and at most `maxSoftMisses` soft ones miss.
 */
export const PURGE_MODES = ["off", "report", "on"] as const;
export type PurgeMode = (typeof PURGE_MODES)[number];

export const ScoringConfigSchema = z
  .object({
    // Stage 0 ---------------------------------------------------------------------------
    /** Lifetime distinct markets traded (user-stats), before any closer look. */
    minMarketsTraded: z.number().int().min(1).default(30),
    /** Bot ceiling, lifetime and last 30 days. Above 0. */
    maxTradesPerDay: z.number().gt(0).default(200),

    // Stage 1: pace and consistency -----------------------------------------------------
    /** Soft: traded within this many days. */
    maxDaysSinceTrade: z.number().min(0.5).max(60).default(5),
    /** Hard: no trade for longer than this disqualifies. */
    hardMaxDaysSinceTrade: z.number().min(1).max(90).default(7),
    /** Of the last 4 weeks, weeks with at least one trade. */
    minActiveWeeks4: z.number().int().min(0).max(4).default(3),
    /** Days with a trade in the last 30. */
    minActiveDays30: z.number().int().min(0).max(30).default(8),
    /** Of the last 12 weeks, weeks with at least one trade (the consistency sample). */
    minActiveWeeks12: z.number().int().min(1).max(12).default(6),
    /** Share of those active weeks that made money. */
    minProfitableWeeksPct: z.number().min(0).max(1).default(0.6),
    /** Net profit over `windowDays` ÷ the worst drawdown inside it. */
    minRecoveryFactor: z.number().min(0).default(1.5),

    // Stage 2: positions over the window ------------------------------------------------
    /** The look-back window for Stage 1's long-range numbers and all of Stage 2. */
    windowDays: z.number().int().min(30).max(365).default(90),
    minResolved: z.number().int().min(1).default(30),
    minEvents: z.number().int().min(1).default(15),
    /** ROI shrinkage strength: roiShrunk = roi * n / (n + k). */
    roiShrinkK: z.number().min(0).max(1000).default(30),
    minRoiShrunk: z.number().default(0.03),
    /** Hard: share of settled bets (inside the entry-price band) that won, over the window. */
    minWinRate: z.number().min(0).max(1).default(0.5),
    /** Wins beyond what entry prices predicted (z-score over the window). */
    minZSkill: z.number().min(-3).max(10).default(1),
    /** Entry prices outside this band are near-certain and excluded from the edge test. */
    minEntryPrice: z.number().min(0).max(1).default(0.02),
    maxEntryPrice: z.number().min(0).max(1).default(0.98),
    /** Hard: biggest single win ≤ this share of gross profit (one-hit wonders). */
    maxTopMarketShare: z.number().min(0).max(1).default(0.3),
    maxTop3Share: z.number().min(0).max(1).default(0.6),
    maxBothSidesRatio: z.number().min(0).max(1).default(0.3),
    minMedianHoldHours: z.number().min(0).default(2),
    /** New positions in the last 30 days the copy engine would actually copy. */
    minCopyableBuys30d: z.number().int().min(0).default(8),
    /** Copyable share of all new positions in the last 30 days. */
    minCopyableShare: z.number().min(0).max(1).default(0.5),

    // Stage 3: copy replay --------------------------------------------------------------
    copyDelaySeconds: z.number().int().min(0).default(120),
    /** Added to the delayed price to approximate crossing the spread (price points). */
    copySlippage: z.number().min(0).max(0.1).default(0.01),
    copyLookbackDays: z.number().int().min(14).max(180).default(60),
    /** Fewer replayed copies than this = not measured. */
    minCopyReplays: z.number().int().min(1).default(20),
    /** Hard: copying clearly loses when mean + this many standard errors is still below 0. */
    copyLossZ: z.number().min(0).max(4).default(2),

    // Verdict and lifecycle ---------------------------------------------------------------
    /** Soft checks a trader may miss and still qualify (the leeway). */
    maxSoftMisses: z.number().int().min(0).max(5).default(1),
    /** Days a qualified trader stays in Discover before being purged and blocked. */
    discoverDays: z.number().int().min(1).max(60).default(7),
    /** Days after unfollowing before a trader is purged and blocked. */
    unfollowedDays: z.number().int().min(1).max(60).default(7),
    /** A wallet that failed screening is re-screened after this many days. */
    failCooldownDays: z.number().int().min(1).max(180).default(14),
    /** off = never purge; report = log what would be purged; on = purge and block. */
    purgeMode: z.enum(PURGE_MODES).default("report"),
  })
  .refine((c) => c.minEntryPrice <= c.maxEntryPrice, {
    message: "Minimum entry price can't be above the maximum entry price",
    path: ["minEntryPrice"],
  })
  .refine((c) => c.maxDaysSinceTrade <= c.hardMaxDaysSinceTrade, {
    message: "The soft days-since-trade limit can't be above the hard one",
    path: ["maxDaysSinceTrade"],
  });

export type ScoringConfig = z.infer<typeof ScoringConfigSchema>;

/**
 * Bot check, recent part: a wallet whose last 30 days are more than this share redeems /
 * merges / conversions is a bot, not a copyable trader.
 */
export const MAX_REDEEM_MERGE_SHARE = 0.5;

export const DEFAULT_SCORING_CONFIG: ScoringConfig = ScoringConfigSchema.parse({});
