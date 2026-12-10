/**
 * Database schema (Drizzle ORM, PostgreSQL).
 *
 * Conventions:
 * - Column names are written in camelCase here and mapped to snake_case in SQL
 *   via `casing: "snake_case"` (see drizzle.config.ts and db/client.ts).
 * - Wallet addresses are stored lowercase.
 * - Money / prices use `numeric` with `mode: "number"`; pure statistics use doublePrecision.
 * - Every table has row level security ON with no policies: Supabase publishes the public
 *   schema through its Data API, and RLS blocks that API entirely. The app connects as the
 *   table owner, which RLS doesn't apply to.
 * - Timestamps are timestamptz.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const money = (precision = 18, scale = 6) => numeric({ precision, scale, mode: "number" });
const tsz = () => timestamp({ withTimezone: true, mode: "date" });
const createdAt = () => tsz().notNull().defaultNow();

// ---------------------------------------------------------------------------
// Traders & discovery
// ---------------------------------------------------------------------------

export const traders = pgTable("traders", {
  wallet: text().primaryKey(),
  name: text(),
  pseudonym: text(),
  profileImage: text(),
  xUsername: text(),
  verifiedBadge: boolean().notNull().default(false),
  /** Lifetime fills (from /v2/user-stats); used to detect bots. */
  tradeCount: bigint({ mode: "number" }),
  joinedAt: tsz(),
  /** Best (lowest) leaderboard rank seen and the non-"overall" category it came from. */
  bestRank: integer(),
  leaderboardCategory: text(),
  firstSeenAt: createdAt(),
  lastBackfillAt: tsz(),
  /** Last screening: drives the re-check cadence and the failed-wallet cooldown. */
  lastCheckedAt: tsz(),
  /** Distinct markets traded (user-stats `trades`), refreshed by every discovery run. */
  marketsTraded: integer(),
  /** `marketsTraded` at the last screening: +N since then ends a cooldown early. */
  marketsAtCheck: integer(),
  /** Day of the last real trade (trade count went up); claims and settlements don't count. */
  lastTradeAt: tsz(),
  /** Median dollars they put into one market (recent positions); sizes copies by conviction. */
  typicalStakeUsd: money(),
  /**
   * First time the trader qualified and appeared in Discover: starts the Discover clock
   * (`discoverDays`). Null = never shown, or a wallet in cooldown after failing screening.
   */
  surfacedAt: tsz(),
  updatedAt: createdAt(),
}).enableRLS();

export const leaderboardSnapshots = pgTable(
  "leaderboard_snapshots",
  {
    id: serial().primaryKey(),
    capturedAt: createdAt(),
    timePeriod: text().notNull(),
    category: text().notNull(),
    sortBy: text().notNull(),
    rank: integer().notNull(),
    wallet: text().notNull(),
    pnl: money(),
    volume: doublePrecision(),
  },
  // No wallet index: nothing filters snapshots by wallet (0 scans in a month, 2026-11-29).
  (t) => [index().on(t.capturedAt)],
).enableRLS();

// ---------------------------------------------------------------------------
// Markets (Polymarket conditions)
// ---------------------------------------------------------------------------

export const markets = pgTable(
  "markets",
  {
    conditionId: text().primaryKey(),
    question: text().notNull(),
    slug: text(),
    eventId: text(),
    eventSlug: text(),
    image: text(),
    category: text(),
    endDate: tsz(),
    /** Sports: when the game starts (Gamma gameStartTime); buys stop from then on. */
    gameStartTime: tsz(),
    closed: boolean().notNull().default(false),
    /** Outcome labels, e.g. ["Yes","No"]. */
    outcomes: jsonb().$type<string[]>().notNull().default([]),
    /** CLOB token ids, index-aligned with `outcomes`. */
    tokenIds: jsonb().$type<string[]>().notNull().default([]),
    /** Index into `outcomes` of the winner once resolved; null while unresolved. */
    winnerIndex: integer(),
    /** USDC per share for each outcome once settled ([1,0], or [0.5,0.5] for a 50/50). */
    payouts: jsonb().$type<number[]>(),
    resolvedAt: tsz(),
    /** Polymarket taker fee rate (gamma.takerFeeRate); null until refreshed from Gamma. */
    takerFeeRate: doublePrecision(),
    updatedAt: createdAt(),
  },
  // No event_id index: nothing filters markets by event (0 scans in a month, 2026-11-29).
  (t) => [index().on(t.closed)],
).enableRLS();

// ---------------------------------------------------------------------------
// Trader history (inputs to scoring)
// ---------------------------------------------------------------------------

/** One row per (wallet, outcome token): Polymarket's aggregated position. */
export const traderPositions = pgTable(
  "trader_positions",
  {
    id: serial().primaryKey(),
    wallet: text().notNull(),
    conditionId: text().notNull(),
    tokenId: text().notNull(),
    outcome: text(),
    outcomeIndex: integer(),
    status: text().notNull(),
    avgPrice: money(),
    /** Shares currently held. */
    size: doublePrecision(),
    /** Total shares ever bought (Polymarket `total_size`). */
    sharesBought: doublePrecision(),
    totalCost: money(),
    realizedPnl: money(),
    unrealizedPnl: money(),
    currentValue: money(),
    title: text(),
    slug: text(),
    eventId: text(),
    category: text(),
    endDate: tsz(),
    /** True/false once the market resolved; null if unresolved or unknown. */
    won: boolean(),
    firstEntryAt: tsz(),
    lastActivityAt: tsz(),
    updatedAt: createdAt(),
  },
  (t) => [uniqueIndex().on(t.wallet, t.tokenId), index().on(t.conditionId)],
).enableRLS();

/** Individual trades; only kept for shortlisted/followed traders. */
export const traderTrades = pgTable(
  "trader_trades",
  {
    /** `${transactionHash}:${tokenId}:${side}` — stable across re-fetches. */
    id: text().primaryKey(),
    wallet: text().notNull(),
    ts: tsz().notNull(),
    conditionId: text().notNull(),
    tokenId: text().notNull(),
    side: text().notNull(),
    price: money(10, 6).notNull(),
    size: doublePrecision().notNull(),
    usdcSize: money().notNull(),
    outcome: text(),
    outcomeIndex: integer(),
    title: text(),
    slug: text(),
    transactionHash: text(),
  },
  (t) => [index().on(t.wallet, t.ts), index().on(t.conditionId)],
).enableRLS();

/** Daily cumulative PnL series (from /v2/user-pnl). */
export const traderPnlDaily = pgTable(
  "trader_pnl_daily",
  {
    wallet: text().notNull(),
    day: date({ mode: "string" }).notNull(),
    pnl: money().notNull(),
  },
  (t) => [primaryKey({ columns: [t.wallet, t.day] })],
).enableRLS();

export interface ScoreCheck {
  code: string;
  label: string;
  ok: boolean;
  value: number | null;
  threshold: number | null;
  /** Shown instead of `value` when the value isn't in the check's usual unit. */
  display?: string;
  /** Screening stage: 1 pace/consistency, 2 positions, 3 copy replay. */
  stage?: 1 | 2 | 3;
  /** A hard check disqualifies on its own; soft ones are allowed `maxSoftMisses` misses. */
  hard?: boolean;
}

/** Latest score per trader (overwritten each scoring run). */
export const traderScores = pgTable(
  "trader_scores",
  {
    wallet: text().primaryKey(),
    computedAt: createdAt(),
    /** Every hard check passes and at most `maxSoftMisses` soft ones miss. */
    qualified: boolean().notNull().default(false),
    /** 0–100, for ranking only. */
    score: doublePrecision().notNull(),
    lastTradeAt: tsz(),
    primaryCategory: text(),
    checks: jsonb().$type<ScoreCheck[]>().notNull().default([]),
    /** TraderMetrics (scoring/metrics.ts) plus `copyDelaySeconds`. */
    metrics: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index().on(t.qualified, t.score)],
).enableRLS();

// ---------------------------------------------------------------------------
// Copy engine
// ---------------------------------------------------------------------------

export const follows = pgTable("follows", {
  wallet: text().primaryKey(),
  enabled: boolean().notNull().default(true),
  /** Multiplier applied to position sizing for this leader. */
  weight: doublePrecision().notNull().default(1),
  note: text(),
  createdAt: createdAt(),
  /** When copying was paused; after `unfollowedDays` the trader is purged and blocked. */
  unfollowedAt: tsz(),
}).enableRLS();

/** Last processed leader activity, so ticks are idempotent. */
export const cursors = pgTable("cursors", {
  wallet: text().primaryKey(),
  /** Epoch seconds of the newest processed trade. */
  lastTs: bigint({ mode: "number" }).notNull(),
  updatedAt: createdAt(),
}).enableRLS();

export type BlockReason = "dismissed" | "expired" | "unfollowed";

/**
 * Wallets never to be screened, shown or stored again (owner, 2026-12-03): said "no" to,
 * left in Discover past `discoverDays`, or unfollowed for `unfollowedDays`. Their research
 * data is deleted when they are blocked. Only pasting the wallet into "Follow any wallet"
 * unblocks one.
 */
export const blockedWallets = pgTable("blocked_wallets", {
  wallet: text().primaryKey(),
  reason: text().$type<BlockReason>().notNull(),
  blockedAt: createdAt(),
}).enableRLS();

export type SignalDecision = "copied" | "skipped" | "closed";

/**
 * Machine-readable reason behind a decision, so the UI can explain it precisely.
 * `details` carries the numbers (prices, limits, sizes) used to make the call.
 */
export type ReasonCode =
  | "bought"
  | "sold"
  | "stale"
  | "no_market"
  | "market_closed"
  | "ending_soon"
  | "in_play"
  | "combo"
  | "price_too_high"
  | "price_too_low"
  | "daily_loss"
  | "take_profit"
  | "no_sellers"
  | "no_buyers"
  | "price_moved"
  | "no_liquidity"
  | "below_exchange_min"
  | "no_cash"
  | "leader_too_small"
  | "market_cap"
  | "trader_cap"
  | "below_min_order"
  | "no_position"
  | "sells_off"
  | "sell_size_unknown"
  | "buy_limit"
  | "sell_floor"
  | "leader_converted"
  | "other";

/** Every leader trade we observed, with our decision and the reason. */
export const signals = pgTable(
  "signals",
  {
    /** Same id scheme as trader_trades.id (see polymarket/data.ts tradeId). */
    id: text().primaryKey(),
    wallet: text().notNull(),
    detectedAt: createdAt(),
    leaderTs: tsz().notNull(),
    conditionId: text().notNull(),
    tokenId: text().notNull(),
    outcome: text(),
    side: text().notNull(),
    leaderPrice: money(10, 6).notNull(),
    leaderSize: doublePrecision().notNull(),
    leaderUsdc: money().notNull(),
    title: text(),
    slug: text(),
    image: text(),
    decision: text().$type<SignalDecision>().notNull(),
    reason: text().notNull(),
    reasonCode: text().$type<ReasonCode>(),
    details: jsonb().$type<Record<string, number | string | boolean | null>>(),
    /**
     * A leader order that filled in several pieces is decided once; every piece shares
     * the id of the first one here.
     */
    groupId: text(),
    /** How the engine first saw it: "stream" (real-time feed) or "poll" (Data API). */
    source: text(),
    /** Times a skipped signal was re-checked (e.g. after the price moved away). */
    retries: integer().notNull().default(0),
    accountId: integer(),
  },
  (t) => [index().on(t.detectedAt), index().on(t.wallet), index().on(t.decision, t.reasonCode)],
).enableRLS();

// ---------------------------------------------------------------------------
// Paper trading
// ---------------------------------------------------------------------------

export const paperAccounts = pgTable("paper_accounts", {
  id: serial().primaryKey(),
  name: text().notNull(),
  startingBalance: money().notNull(),
  cash: money().notNull(),
  createdAt: createdAt(),
  resetAt: tsz(),
}).enableRLS();

export type PaperPositionStatus = "open" | "closed" | "settled";
/** copy = mirrors a leader; hedge = opposite outcome bought to limit a copy's loss. */
export type PaperPositionKind = "copy" | "hedge";

export const paperPositions = pgTable(
  "paper_positions",
  {
    id: serial().primaryKey(),
    accountId: integer()
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    /** Leader whose trade opened this position (positions are tracked per leader). */
    sourceWallet: text().notNull(),
    conditionId: text().notNull(),
    tokenId: text().notNull(),
    outcome: text(),
    title: text(),
    slug: text(),
    image: text(),
    shares: doublePrecision().notNull().default(0),
    avgPrice: money(10, 6).notNull().default(0),
    costBasis: money().notNull().default(0),
    realizedPnl: money().notNull().default(0),
    currentPrice: money(10, 6),
    status: text().$type<PaperPositionStatus>().notNull().default("open"),
    kind: text().$type<PaperPositionKind>().notNull().default("copy"),
    /** For hedges: the copy position this one protects. */
    hedgeOf: integer(),
    openedAt: createdAt(),
    closedAt: tsz(),
    updatedAt: createdAt(),
  },
  (t) => [
    uniqueIndex("paper_positions_open_unique")
      .on(t.accountId, t.tokenId, t.sourceWallet, t.kind)
      .where(sql`${t.status} = 'open'`),
    index().on(t.accountId, t.status),
    index().on(t.hedgeOf),
  ],
).enableRLS();

export type PaperFillKind = "trade" | "settlement";

export const paperFills = pgTable(
  "paper_fills",
  {
    id: serial().primaryKey(),
    accountId: integer()
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    positionId: integer().references(() => paperPositions.id, { onDelete: "cascade" }),
    signalId: text(),
    kind: text().$type<PaperFillKind>().notNull(),
    side: text().notNull(),
    shares: doublePrecision().notNull(),
    avgPrice: money(10, 6).notNull(),
    notional: money().notNull(),
    /** Fill price vs. the leader's price, in basis points (positive = worse for us). */
    slippageBps: doublePrecision(),
    /** Profit or loss locked in by this fill (sells and settlements); null for buys. */
    realizedPnl: money(),
    /**
     * Fees inside this fill (taker fee + any extra), already in `notional` (C-F21). 0 for
     * settlements; null for fills recorded before fees were stored.
     */
    fee: money(),
    ts: createdAt(),
  },
  (t) => [index().on(t.accountId, t.ts), index().on(t.signalId), index().on(t.positionId)],
).enableRLS();

export const equitySnapshots = pgTable(
  "equity_snapshots",
  {
    accountId: integer()
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    ts: tsz().notNull(),
    equity: money().notNull(),
    cash: money().notNull(),
    positionsValue: money().notNull(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.ts] })],
).enableRLS();

// ---------------------------------------------------------------------------
// Settings, observability
// ---------------------------------------------------------------------------

/** Key/value settings (scoring thresholds, risk limits). Validated with Zod on read. */
export const appSettings = pgTable("app_settings", {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  updatedAt: createdAt(),
}).enableRLS();

export type JobStatus = "running" | "ok" | "error";

export const jobRuns = pgTable(
  "job_runs",
  {
    id: serial().primaryKey(),
    job: text().notNull(),
    status: text().$type<JobStatus>().notNull(),
    startedAt: createdAt(),
    finishedAt: tsz(),
    stats: jsonb().$type<Record<string, unknown>>(),
    error: text(),
  },
  (t) => [index().on(t.job, t.startedAt)],
).enableRLS();

// ---------------------------------------------------------------------------
// Forward log of the Recommended tab (owner, 2026-12-09): its forecast is saved once a week
// and graded against what really happened, so its accuracy is measured on the future, not
// just on history (src/lib/forward-log.ts).
// ---------------------------------------------------------------------------

/** One recommended trader as logged: enough to grade the forecast without today's data. */
export interface ForecastPick {
  wallet: string;
  weight: number;
  /** Stake per bet at weight 1. */
  stakeUsd: number;
  expectedProfit: number;
  profitSd: number;
  chanceUp: number;
}

/** What a logged pick's next 30 days really brought. */
export interface ForecastPickResult {
  wallet: string;
  /** Copyable bets opened in the 30 days. */
  bets: number;
  /** Stake-weighted return per dollar, after the copy drag. */
  ret: number;
  /** Of those bets, how many were still open when graded (marked at the last price). */
  open: number;
  /** Profit at the logged weight and stake. */
  profit: number;
  /** Where the bets came from: stored positions, or fetched for grading. */
  source: "stored" | "fetched" | "missing";
}

export const forecastLog = pgTable(
  "forecast_log",
  {
    id: serial().primaryKey(),
    madeAt: createdAt(),
    /** End of the 30 days forecast. */
    dueAt: tsz().notNull(),
    equity: doublePrecision().notNull(),
    expectedProfit: doublePrecision().notNull(),
    /** The set's spread (what the bad and good months are measured in). */
    profitSd: doublePrecision().notNull(),
    chanceUp: doublePrecision().notNull(),
    /** 1 month in 10 should end below this, and 1 in 10 above `goodMonth`. */
    badMonth: doublePrecision().notNull(),
    goodMonth: doublePrecision().notNull(),
    picks: jsonb().$type<ForecastPick[]>().notNull(),
    /** The forecast model and copy filter used, so grading measures the same thing. */
    model: jsonb().$type<Record<string, number>>().notNull(),
    copyFilter: jsonb()
      .$type<{ minUsd: number; minPrice: number; maxPrice: number; skipInPlay: boolean }>()
      .notNull(),
    gradedAt: tsz(),
    actualProfit: doublePrecision(),
    results: jsonb().$type<ForecastPickResult[]>(),
  },
  (t) => [index().on(t.madeAt)],
).enableRLS();

// ---------------------------------------------------------------------------
// Personal bets (owner, 2026-11-26): hand-placed paper bets, apart from the copy engine.
// Their own tables so the engine, Start over's account reset and the copy account's
// numbers never see them. Several portfolios, each with its own balance.
// ---------------------------------------------------------------------------

export const customPortfolios = pgTable("custom_portfolios", {
  id: serial().primaryKey(),
  name: text().notNull(),
  startingBalance: money().notNull(),
  cash: money().notNull(),
  createdAt: createdAt(),
  resetAt: tsz(),
}).enableRLS();

/** One row per bet placed (bets on the same outcome aren't merged). */
export const customBets = pgTable(
  "custom_bets",
  {
    id: serial().primaryKey(),
    portfolioId: integer()
      .notNull()
      .references(() => customPortfolios.id, { onDelete: "cascade" }),
    conditionId: text().notNull(),
    tokenId: text().notNull(),
    /** Index into the market's outcomes: picks the payout once it resolves. */
    outcomeIndex: integer().notNull(),
    outcome: text(),
    title: text(),
    slug: text(),
    eventSlug: text(),
    image: text(),
    /** Polymarket taker fee rate when the bet was placed; also charged on a sale. */
    feeRate: doublePrecision().notNull().default(0),
    shares: doublePrecision().notNull().default(0),
    avgPrice: money(10, 6).notNull().default(0),
    costBasis: money().notNull().default(0),
    realizedPnl: money().notNull().default(0),
    currentPrice: money(10, 6),
    status: text().$type<PaperPositionStatus>().notNull().default("open"),
    openedAt: createdAt(),
    closedAt: tsz(),
    updatedAt: createdAt(),
  },
  (t) => [index().on(t.portfolioId, t.status)],
).enableRLS();

export const customFills = pgTable(
  "custom_fills",
  {
    id: serial().primaryKey(),
    portfolioId: integer()
      .notNull()
      .references(() => customPortfolios.id, { onDelete: "cascade" }),
    betId: integer()
      .notNull()
      .references(() => customBets.id, { onDelete: "cascade" }),
    kind: text().$type<PaperFillKind>().notNull(),
    /** BUY, SELL, or WIN / LOSS / SPLIT for a settlement. */
    side: text().notNull(),
    shares: doublePrecision().notNull(),
    avgPrice: money(10, 6).notNull(),
    /** USDC paid (buy) or received (sell, settlement), fees included. */
    notional: money().notNull(),
    fee: money().notNull().default(0),
    realizedPnl: money(),
    ts: createdAt(),
  },
  (t) => [index().on(t.portfolioId, t.ts), index().on(t.betId)],
).enableRLS();

export const customSnapshots = pgTable(
  "custom_snapshots",
  {
    portfolioId: integer()
      .notNull()
      .references(() => customPortfolios.id, { onDelete: "cascade" }),
    ts: tsz().notNull(),
    equity: money().notNull(),
    cash: money().notNull(),
    positionsValue: money().notNull(),
  },
  (t) => [primaryKey({ columns: [t.portfolioId, t.ts] })],
).enableRLS();
