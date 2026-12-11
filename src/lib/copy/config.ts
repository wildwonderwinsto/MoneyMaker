import { z } from "zod";

/** For caps where 0 would silently block every buy (or hedge). */
const aboveZero = (label: string) => `${label} must be above 0`;

/** Risk & sizing rules for the copy engine. Stored in app_settings ("risk"). */
export const RiskConfigSchema = z
  .object({
    /** Skip buys above this price (little upside left, bad risk/reward). */
    maxEntryPrice: z.number().min(0).max(1).default(0.92),
    /** Skip buys below this price (lottery tickets; thin books). */
    minEntryPrice: z.number().min(0).max(1).default(0.03),
    /** Max price move (in price points) we accept vs. the leader's fill. */
    maxPriceDrift: z.number().min(0).max(0.5).default(0.03),
    /**
     * Don't buy into a sports game once it has started (Gamma gameStartTime). Replaces
     * "skip markets ending within N min": Polymarket's end date isn't the real close time.
     */
    skipInPlay: z.boolean().default(true),
    /**
     * Ignore leader trades older than this (e.g. after downtime). At most 7 days: a far
     * larger value made the skipped-trade retry window an invalid date (batch 6).
     */
    maxSignalAgeSeconds: z
      .number()
      .int()
      .min(30)
      .max(7 * 86_400)
      .default(120),
    /**
     * proportional ("match their conviction"): our stake = equity × stakePct × conviction ×
     *   multiplier × weight, where conviction = leader stake ÷ their usual stake per market,
     *   capped at `maxConviction` (1 when their usual stake isn't known yet).
     *   (It used to divide by the leader's open-positions value, which leaves out their cash:
     *   whales' copies all hit the $5 floor, small accounts' all hit the per-market cap.)
     * fixed: always `fixedUsd` × weight
     */
    sizingMode: z.enum(["proportional", "fixed"]).default("proportional"),
    /** Share of equity copied into a bet the size of the leader's usual stake. */
    stakePct: z.number().min(0).max(1).default(0.02),
    /** A bet bigger than their usual counts as at most this many usual bets. */
    maxConviction: z.number().min(1).max(20).default(3),
    proportionalMultiplier: z.number().min(0).max(10).default(1),
    fixedUsd: z.number().min(1).default(25),
    /** Smallest order worth placing. */
    minOrderUsd: z.number().min(0).default(1),
    /** Ignore leader trades smaller than this (dust / order-splitting noise). */
    minLeaderUsd: z.number().min(0).default(25),
    /** Smallest proportional copy of a trade worth copying. Risk caps still apply. */
    minCopyUsd: z.number().min(0).default(5),
    /** Caps as fractions of current equity. */
    maxPositionPct: z.number().gt(0, aboveZero("Most in one market")).max(1).default(0.1),
    maxTraderExposurePct: z.number().gt(0, aboveZero("Most with one trader")).max(1).default(0.3),
    /** Stop opening new positions after losing this fraction of equity today (UTC). */
    maxDailyLossPct: z.number().gt(0, aboveZero("Daily loss limit")).max(1).default(0.1),
    /**
     * Take profit (0 = off): once equity is this fraction above the base (the starting
     * balance, or equity when copying was last resumed), sell every open position.
     */
    takeProfitPct: z.number().min(0).max(10).default(0),
    /**
     * After taking profit — pause: copy no new buys until Resume is pressed (locks the
     *   profit in). continue: keep copying, with the next target measured from the new equity.
     *   rebuy: buy back the shares just sold (same traders, so their sells are still
     *   mirrored) and keep copying, with the next target measured from equity after that.
     */
    takeProfitThen: z.enum(["pause", "continue", "rebuy"]).default("pause"),
    /**
     * Most copied buys into one open position (0 = no limit). Stops a burst of quick adds
     * from one trader stacking up a single market faster than you can react.
     */
    maxBuysPerPosition: z.number().int().min(0).max(50).default(0),
    /** Mirror leader sells proportionally. */
    copySells: z.boolean().default(true),
    /**
     * Never sell for less than this fraction below the trader's sell price (0 = off: take
     * whatever buyers offer). Whatever can't be sold above the floor stays open.
     */
    sellFloorPct: z.number().min(0).max(1).default(0),
    /** Extra flat fee on simulated fills, in bps, on top of each market's Polymarket taker fee. */
    takerFeeBps: z.number().min(0).max(1000).default(0),

    // --- Speed -------------------------------------------------------------------------
    /** How often the engine polls every leader (the safety net behind the live feed). */
    tickIntervalSeconds: z.union([z.literal(15), z.literal(30), z.literal(60)]).default(30),
    /** Copy from Polymarket's real-time trade feed (seconds) instead of only polling. */
    realtime: z.boolean().default(true),
    /**
     * Re-check trades skipped because the price ran away or the book was empty. Big leader
     * orders often sweep a thin book; sellers usually return within minutes. Retries stop
     * once the trade is older than `maxSignalAgeSeconds`.
     */
    retrySkipped: z.boolean().default(true),

    // --- Hedging ("cancel out" a losing copy) -------------------------------------------
    /**
     * off: never hedge automatically.
     * lock: buy as many opposite shares as we hold, so the result no longer depends on the
     *       outcome (locks in today's loss, stops it growing).
     * breakeven: buy enough opposite shares that we lose nothing if the market flips.
     */
    autoHedge: z.enum(["off", "lock", "breakeven"]).default("off"),
    /** Hedge once a copied position is down this fraction of what it cost. */
    hedgeTriggerLossPct: z.number().min(0.05).max(1).default(0.3),
    /** Never spend more than this fraction of equity on one hedge. */
    hedgeMaxCostPct: z.number().gt(0, aboveZero("Most to spend on one hedge")).max(1).default(0.05),
    /** Don't hedge when the opposite side costs more than this (too expensive to help). */
    hedgeMaxPrice: z.number().min(0.05).max(0.99).default(0.85),
  })
  .refine((c) => c.minEntryPrice <= c.maxEntryPrice, {
    // A minimum above the maximum would silently skip every buy.
    message: "Minimum entry price can't be above the maximum entry price",
    path: ["minEntryPrice"],
  });

export type RiskConfig = z.infer<typeof RiskConfigSchema>;
export const DEFAULT_RISK_CONFIG: RiskConfig = RiskConfigSchema.parse({});
