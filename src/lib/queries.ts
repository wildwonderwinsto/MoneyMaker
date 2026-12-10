import "server-only";

import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { ensureDefaultAccount, loadAccountState } from "@/lib/copy/account";
import { hasCashToBuy } from "@/lib/copy/sizing";
import { readEngineStatus } from "@/lib/copy/status";
import { loadTakeProfit } from "@/lib/copy/take-profit";
import { getDb, type Db } from "@/lib/db/client";
import {
  appSettings,
  blockedWallets,
  equitySnapshots,
  forecastLog,
  follows,
  jobRuns,
  markets,
  paperFills,
  paperPositions,
  signals,
  traderPnlDaily,
  traderPositions,
  traders,
  traderScores,
} from "@/lib/db/schema";
import { resultRows } from "@/lib/lease";
import { groupSignals, summarize } from "@/lib/live";
import { hashRows, memoSlot, reuseUnlessChanged } from "@/lib/page-cache";
import { currentRecommendation, summarize as summarizeForward } from "@/lib/forward-log";
import { getRiskConfig, getScoringConfig } from "@/lib/settings";

import type { FunnelReport } from "@/lib/jobs/score";
import type { TraderMetrics } from "@/lib/scoring/metrics";

/** The Traders page's two tabs (owner rework, 2026-12-03). */
export type TraderTab = "discover" | "following";

/** In Discover: shown (surfaced) and not on the follow list. */
const inDiscover = and(isNotNull(traders.surfacedAt), isNull(follows.wallet));

/**
 * Traders for one tab. Discover: qualified traders waiting for a decision (each for
 * `discoverDays`). Following: every follow, paused ones too (their unfollow clock runs).
 */
export async function getTraderList(opts: { tab: TraderTab; category?: string; limit?: number }) {
  const db = getDb();
  const conditions = [opts.tab === "discover" ? inDiscover : isNotNull(follows.wallet)];
  if (opts.category) conditions.push(eq(traderScores.primaryCategory, opts.category));
  const rows = await db
    .select({
      wallet: traders.wallet,
      name: traders.name,
      profileImage: traders.profileImage,
      xUsername: traders.xUsername,
      surfacedAt: traders.surfacedAt,
      score: traderScores.score,
      qualified: traderScores.qualified,
      checks: traderScores.checks,
      metrics: traderScores.metrics,
      primaryCategory: traderScores.primaryCategory,
      computedAt: traderScores.computedAt,
      following: follows.enabled,
      weight: follows.weight,
      followedAt: follows.createdAt,
      unfollowedAt: follows.unfollowedAt,
    })
    .from(traders)
    .leftJoin(traderScores, eq(traderScores.wallet, traders.wallet))
    .leftJoin(follows, eq(follows.wallet, traders.wallet))
    .where(and(...conditions))
    .orderBy(desc(traderScores.score))
    .limit(opts.limit ?? 200);
  return rows.map((r) => ({
    ...r,
    checks: r.checks ?? [],
    metrics: (r.metrics ?? null) as (Partial<TraderMetrics> & { copyDelaySeconds?: number }) | null,
  }));
}
export type TraderListItem = Awaited<ReturnType<typeof getTraderList>>[number];

/** How many traders each tab holds (same filters as getTraderList). */
export async function getTraderCounts(category?: string) {
  const db = getDb();
  const [row] = await db
    .select({
      discover: sql<number>`count(*) filter (where ${inDiscover})::int`,
      following: sql<number>`count(*) filter (where ${follows.wallet} is not null)::int`,
    })
    .from(traders)
    .leftJoin(traderScores, eq(traderScores.wallet, traders.wallet))
    .leftJoin(follows, eq(follows.wallet, traders.wallet))
    .where(category ? eq(traderScores.primaryCategory, category) : undefined);
  return { discover: row?.discover ?? 0, following: row?.following ?? 0 };
}

/**
 * The best set of traders to follow with the paper account's money (src/lib/recommend.ts),
 * from everyone in Discover or Following, plus those traders' rows for display.
 */
export async function getRecommendation() {
  const [{ rec }, discover, following, forward] = await Promise.all([
    currentRecommendation(getDb()),
    getTraderList({ tab: "discover" }),
    getTraderList({ tab: "following" }),
    getForwardLog(),
  ]);
  const rows = new Map([...discover, ...following].map((t) => [t.wallet, t]));
  return { rec, rows, forward };
}

/** The Recommended tab's forward log: every saved forecast, newest first, and its record. */
export async function getForwardLog() {
  const rows = await getDb().select().from(forecastLog).orderBy(desc(forecastLog.madeAt));
  return { rows, summary: summarizeForward(rows) };
}

/** The last daily run's funnel report (null before the first screening run). */
export async function getLastFunnel() {
  const [run] = await getDb()
    .select({ stats: jobRuns.stats, at: jobRuns.finishedAt, startedAt: jobRuns.startedAt })
    .from(jobRuns)
    .where(and(eq(jobRuns.job, "daily"), eq(jobRuns.status, "ok")))
    .orderBy(desc(jobRuns.startedAt))
    .limit(1);
  const funnel = (run?.stats as { funnel?: FunnelReport } | null)?.funnel;
  // Traders surfaced at or after startedAt are the ones this run found.
  return funnel && run?.at ? { funnel, at: run.at, startedAt: run.startedAt } : null;
}

/** Copy P&L per leader (realized + open marked to the latest price). */
async function copyResultsByTrader(db: Db, accountId: number) {
  const rows = await db
    .select({
      wallet: paperPositions.sourceWallet,
      pnl: sql<number>`sum(${paperPositions.realizedPnl} + case when ${paperPositions.status} = 'open' then ${paperPositions.shares} * coalesce(${paperPositions.currentPrice}, ${paperPositions.avgPrice}) - ${paperPositions.costBasis} else 0 end)::float8`,
      open: sql<number>`count(*) filter (where ${paperPositions.status} = 'open')::int`,
      finished: sql<number>`count(*) filter (where ${paperPositions.status} <> 'open')::int`,
    })
    .from(paperPositions)
    .where(eq(paperPositions.accountId, accountId))
    .groupBy(paperPositions.sourceWallet);
  return new Map(rows.map((r) => [r.wallet, r]));
}

/** Paper results of each leader you copy, for the Following tab. */
export async function getCopyResults() {
  const db = getDb();
  const account = await ensureDefaultAccount(db);
  return copyResultsByTrader(db, account.id);
}

export async function getTrader(wallet: string) {
  const db = getDb();
  const [row] = await db
    .select({ trader: traders, score: traderScores, follow: follows })
    .from(traders)
    .leftJoin(traderScores, eq(traderScores.wallet, traders.wallet))
    .leftJoin(follows, eq(follows.wallet, traders.wallet))
    .where(eq(traders.wallet, wallet));
  if (!row) {
    const [blocked] = await db
      .select()
      .from(blockedWallets)
      .where(eq(blockedWallets.wallet, wallet));
    return blocked ? { removed: blocked } : null;
  }

  const [positions, pnl] = await Promise.all([
    db
      .select()
      .from(traderPositions)
      // Zero-cost rows come from share splits/merges, not bets.
      .where(and(eq(traderPositions.wallet, wallet), gt(traderPositions.totalCost, 0)))
      .orderBy(desc(traderPositions.lastActivityAt))
      .limit(40),
    db
      .select({ day: traderPnlDaily.day, pnl: traderPnlDaily.pnl })
      .from(traderPnlDaily)
      .where(eq(traderPnlDaily.wallet, wallet))
      .orderBy(asc(traderPnlDaily.day)),
  ]);
  return { ...row, removed: null, positions, pnl };
}

/** What became of a signal: the P&L it locked in, or how its copied position is doing. */
export interface SignalOutcome {
  /** Realized P&L of the sell fills made for this signal (includes a closed hedge). */
  realized: number | null;
  /** The position a copied buy went into. */
  position: {
    id: number;
    status: string;
    realizedPnl: number;
    unrealized: number;
  } | null;
}

export async function getSignals(limit = 150) {
  const db = getDb();
  // The feed's rows (decisions, retries, reasons, trader names) are reused between renders
  // until any of them changes (Supabase egress); fills and positions below stay fresh.
  const key = await hashRows(
    db,
    sql`select s.*, tr.name as trader_name, tr.profile_image as trader_image
        from signals s left join traders tr on tr.wallet = s.wallet
        order by s.detected_at desc, s.leader_ts desc, s.id limit ${limit}`,
    sql`t.detected_at desc, t.leader_ts desc, t.id`,
  );
  const rows = await reuseUnlessChanged(`signals:${limit}`, key, () =>
    db
      .select({ signal: signals, name: traders.name, profileImage: traders.profileImage })
      .from(signals)
      .leftJoin(traders, eq(traders.wallet, signals.wallet))
      .orderBy(desc(signals.detectedAt), desc(signals.leaderTs), asc(signals.id))
      .limit(limit),
  );
  const acted = [
    ...new Set(
      rows
        .filter((r) => r.signal.decision !== "skipped")
        .map((r) => r.signal.groupId ?? r.signal.id),
    ),
  ];
  const fills = acted.length
    ? await db
        .select({
          signalId: paperFills.signalId,
          side: paperFills.side,
          realizedPnl: paperFills.realizedPnl,
          positionId: paperFills.positionId,
        })
        .from(paperFills)
        .where(inArray(paperFills.signalId, acted))
    : [];
  const positionIds = [
    ...new Set(fills.map((f) => f.positionId).filter((x): x is number => x !== null)),
  ];
  const positions = positionIds.length
    ? await db.select().from(paperPositions).where(inArray(paperPositions.id, positionIds))
    : [];
  const posById = new Map(positions.map((p) => [p.id, p]));

  const outcomes = new Map<string, SignalOutcome>();
  for (const f of fills) {
    if (!f.signalId) continue;
    const o = outcomes.get(f.signalId) ?? { realized: null, position: null };
    if (f.side === "SELL" && f.realizedPnl !== null) o.realized = (o.realized ?? 0) + f.realizedPnl;
    const p = f.positionId !== null ? posById.get(f.positionId) : undefined;
    if (p && p.kind === "copy") {
      o.position = {
        id: p.id,
        status: p.status,
        realizedPnl: p.realizedPnl,
        unrealized:
          p.status === "open" ? p.shares * (p.currentPrice ?? p.avgPrice) - p.costBasis : 0,
      };
    }
    outcomes.set(f.signalId, o);
  }
  return rows.map((r) => ({
    ...r,
    outcome: outcomes.get(r.signal.groupId ?? r.signal.id) ?? null,
  }));
}
export type SignalRow = Awaited<ReturnType<typeof getSignals>>[number];

/**
 * The Live page's "Last 24 hours" card, over every signal of the last 24 hours (UI-15: it
 * was built from the feed's newest 200, so a busy day was undercounted). Only the columns
 * grouping needs, in the feed's order.
 */
export async function getLast24hSummary(now = Date.now()) {
  const db = getDb();
  const since = new Date(now - 86_400_000);
  // Reused between renders until a signal of the last 24 h is added, changed or ages out.
  const key = await hashRows(
    db,
    sql`select id, wallet, token_id, side, decision, reason, reason_code, group_id, leader_ts,
               leader_price, leader_size, leader_usdc, detected_at
        from signals where detected_at >= ${since.toISOString()}::timestamptz`,
    sql`t.id`,
  );
  const rows = await reuseUnlessChanged("signals:24h", key, () =>
    db
      .select({
        id: signals.id,
        wallet: signals.wallet,
        tokenId: signals.tokenId,
        side: signals.side,
        decision: signals.decision,
        reason: signals.reason,
        reasonCode: signals.reasonCode,
        groupId: signals.groupId,
        leaderTs: signals.leaderTs,
        leaderPrice: signals.leaderPrice,
        leaderSize: signals.leaderSize,
        leaderUsdc: signals.leaderUsdc,
      })
      .from(signals)
      // detected_at is indexed and never before the trade; summarize() keeps trades < 24 h old.
      .where(gte(signals.detectedAt, since))
      .orderBy(desc(signals.detectedAt), desc(signals.leaderTs)),
  );
  return summarize(groupSignals(rows), now);
}

export async function getFollowList() {
  return getDb()
    .select({
      follow: follows,
      name: traders.name,
      profileImage: traders.profileImage,
      qualified: traderScores.qualified,
      score: traderScores.score,
    })
    .from(follows)
    .leftJoin(traders, eq(traders.wallet, follows.wallet))
    .leftJoin(traderScores, eq(traderScores.wallet, follows.wallet))
    .orderBy(desc(follows.enabled), desc(follows.createdAt));
}

/**
 * The home page: account headline numbers and how each followed trader is doing for us.
 * Small on purpose (open positions, one row per trader): it is the page people land on.
 */
export async function getHomeOverview() {
  const db = getDb();
  const account = await ensureDefaultAccount(db);
  const [state, [totals], followList, results] = await Promise.all([
    loadAccountState(db, account.id),
    db
      .select({
        realized: sql<number>`coalesce(sum(${paperPositions.realizedPnl}), 0)::float8`,
        finished: sql<number>`count(*) filter (where ${paperPositions.status} <> 'open' and ${paperPositions.kind} = 'copy')::int`,
        wins: sql<number>`count(*) filter (where ${paperPositions.status} <> 'open' and ${paperPositions.kind} = 'copy' and ${paperPositions.realizedPnl} > 0)::int`,
      })
      .from(paperPositions)
      .where(eq(paperPositions.accountId, account.id)),
    getFollowList(),
    copyResultsByTrader(db, account.id),
  ]);
  const unrealized = state.open.reduce(
    (a, p) => a + p.shares * (p.currentPrice ?? p.avgPrice) - p.costBasis,
    0,
  );
  return {
    equity: state.equity,
    cash: state.cash,
    startingBalance: account.startingBalance,
    totalReturn: state.equity / account.startingBalance - 1,
    openCount: state.open.length,
    unrealized,
    realized: totals?.realized ?? 0,
    winRate: totals?.finished ? totals.wins / totals.finished : null,
    finishedCount: totals?.finished ?? 0,
    followed: followList
      .filter((f) => f.follow.enabled)
      .map((f) => ({
        wallet: f.follow.wallet,
        name: f.name,
        profileImage: f.profileImage,
        qualified: f.qualified,
        pnl: results.get(f.follow.wallet)?.pnl ?? 0,
        open: results.get(f.follow.wallet)?.open ?? 0,
      }))
      .sort((a, b) => b.pnl - a.pnl),
  };
}
export type HomeOverview = Awaited<ReturnType<typeof getHomeOverview>>;

/**
 * The outer row's position id, for correlated subqueries over paper_fills. Not
 * `${paperPositions.id}`: in a single-table select drizzle renders that as a bare "id",
 * which inside `from paper_fills f` means the fill's own id.
 */
const OUTER_POSITION_ID = sql`"paper_positions"."id"`;

/**
 * Changes whenever a fill is added or removed (fills are append-only until a reset) or any
 * position field other than its price mark changes (status, shares, P&L, ...). Price marks
 * are left out on purpose: they move every tick, and the page overlays them fresh.
 */
async function paperChangeKey(db: Db, accountId: number): Promise<string> {
  const [[fills], positions] = await Promise.all([
    db
      .select({
        n: sql<number>`count(*)::int`,
        max: sql<number>`coalesce(max(${paperFills.id}), 0)::int`,
      })
      .from(paperFills)
      .where(eq(paperFills.accountId, accountId)),
    hashRows(
      db,
      sql`select id, status, kind, shares, cost_basis, avg_price, realized_pnl, opened_at,
                 closed_at, source_wallet, title, outcome, image, hedge_of
          from paper_positions where account_id = ${accountId}`,
      sql`t.id`,
    ),
  ]);
  return `${fills?.n}:${fills?.max}:${positions}`;
}

type EquitySnapshot = typeof equitySnapshots.$inferSelect;
type EquityMemo = { n: number; max: string | null; lastTs: Date | null; rows: EquitySnapshot[] };

/**
 * The equity curve since `since`, every snapshot (no thinning). Snapshots are append-only
 * until a reset, so after the first load each render fetches only the newer ones; any other
 * change (reset, a late insert with an earlier time) shows up as a count mismatch and
 * reloads everything.
 */
async function equityHistory(db: Db, accountId: number, since: Date): Promise<EquitySnapshot[]> {
  const [stats] = await db
    .select({
      n: sql<number>`count(*)::int`,
      max: sql<string | null>`max(${equitySnapshots.ts})::text`,
    })
    .from(equitySnapshots)
    .where(eq(equitySnapshots.accountId, accountId));
  const n = stats?.n ?? 0;
  const max = stats?.max ?? null;
  const slot = memoSlot<EquityMemo>(`equity:${accountId}`);
  let cached = slot.get();
  if (cached && (cached.n !== n || cached.max !== max)) {
    const prev = cached;
    cached = undefined;
    if (prev.lastTs && n > prev.n) {
      const added = await db
        .select()
        .from(equitySnapshots)
        .where(and(eq(equitySnapshots.accountId, accountId), gt(equitySnapshots.ts, prev.lastTs)))
        .orderBy(asc(equitySnapshots.ts));
      if (prev.n + added.length === n) {
        cached = {
          n,
          max,
          lastTs: added.at(-1)?.ts ?? prev.lastTs,
          rows: [...prev.rows.filter((r) => r.ts >= since), ...added],
        };
      }
    }
  }
  if (!cached) {
    const rows = await db
      .select()
      .from(equitySnapshots)
      .where(and(eq(equitySnapshots.accountId, accountId), gte(equitySnapshots.ts, since)))
      .orderBy(asc(equitySnapshots.ts));
    cached = { n, max, lastTs: rows.at(-1)?.ts ?? null, rows };
  }
  slot.set(cached);
  return cached.rows.filter((r) => r.ts >= since);
}

export async function getPaperOverview() {
  const db = getDb();
  const account = await ensureDefaultAccount(db);
  const state = await loadAccountState(db, account.id);
  const since = new Date(Date.now() - 90 * 86_400_000);

  // Per finished position: what we bought and how we got out (sells + settlement).
  const fillSum = (expr: string, where: string) =>
    sql<number>`coalesce((select sum(${sql.raw(expr)}) from paper_fills f where f.position_id = ${OUTER_POSITION_ID} and ${sql.raw(where)}), 0)::float8`;
  // Finished positions, the per-position list, chart markers and money put in change only
  // when a fill lands or a position changes (price marks aside): reuse them between renders
  // until then (Supabase egress). Prices of open positions are overlaid fresh below.
  const heavyKey = await paperChangeKey(db, account.id);
  const [heavy, equity, byTrader, totals] = await Promise.all([
    reuseUnlessChanged(`paper:${account.id}`, heavyKey, async () => {
      const [closed, allPositions, markersDesc, investedRows] = await Promise.all([
        db
          .select({
            ...getTableColumns(paperPositions),
            boughtShares: fillSum("f.shares", "f.side = 'BUY'"),
            boughtUsd: fillSum("f.notional", "f.side = 'BUY'"),
            exitShares: fillSum("f.shares", "f.side <> 'BUY'"),
            exitUsd: fillSum("f.notional", "f.side <> 'BUY'"),
            soldShares: fillSum("f.shares", "f.side = 'SELL'"),
            settlement: sql<
              string | null
            >`(select f.side from paper_fills f where f.position_id = ${OUTER_POSITION_ID} and f.kind = 'settlement' order by f.ts desc limit 1)`,
          })
          .from(paperPositions)
          .where(and(eq(paperPositions.accountId, account.id), ne(paperPositions.status, "open")))
          .orderBy(desc(paperPositions.closedAt))
          .limit(100),
        db
          .select({
            id: paperPositions.id,
            sourceWallet: paperPositions.sourceWallet,
            title: paperPositions.title,
            outcome: paperPositions.outcome,
            image: paperPositions.image,
            status: paperPositions.status,
            kind: paperPositions.kind,
            shares: paperPositions.shares,
            costBasis: paperPositions.costBasis,
            avgPrice: paperPositions.avgPrice,
            currentPrice: paperPositions.currentPrice,
            realizedPnl: paperPositions.realizedPnl,
            openedAt: paperPositions.openedAt,
            closedAt: paperPositions.closedAt,
            invested: sql<number>`coalesce((select sum(f.notional) from paper_fills f where f.position_id = ${OUTER_POSITION_ID} and f.side = 'BUY'), 0)::float8`,
          })
          .from(paperPositions)
          .where(eq(paperPositions.accountId, account.id))
          .orderBy(desc(paperPositions.openedAt))
          .limit(1000),
        // Buys, sells and settlements to mark on the equity chart.
        db
          .select({
            id: paperFills.id,
            ts: paperFills.ts,
            side: paperFills.side,
            kind: paperFills.kind,
            notional: paperFills.notional,
            shares: paperFills.shares,
            avgPrice: paperFills.avgPrice,
            realizedPnl: paperFills.realizedPnl,
            positionId: paperFills.positionId,
            title: paperPositions.title,
            outcome: paperPositions.outcome,
          })
          .from(paperFills)
          .leftJoin(paperPositions, eq(paperPositions.id, paperFills.positionId))
          .where(and(eq(paperFills.accountId, account.id), gte(paperFills.ts, since)))
          // The newest 2,000 (put back in time order below), not the oldest.
          .orderBy(desc(paperFills.ts), desc(paperFills.id))
          .limit(2000),
        // Money put in per trader (all buys), for per-trader return.
        db
          .select({
            wallet: paperPositions.sourceWallet,
            invested: sql<number>`coalesce(sum(${paperFills.notional}), 0)::float8`,
          })
          .from(paperFills)
          .innerJoin(paperPositions, eq(paperPositions.id, paperFills.positionId))
          .where(and(eq(paperFills.accountId, account.id), eq(paperFills.side, "BUY")))
          .groupBy(paperPositions.sourceWallet),
      ]);
      return { closed, allPositions, markersDesc, investedRows };
    }),
    equityHistory(db, account.id, since),
    db
      .select({
        wallet: paperPositions.sourceWallet,
        name: traders.name,
        realized: sql<number>`sum(${paperPositions.realizedPnl})::float8`,
        openCost: sql<number>`sum(case when ${paperPositions.status} = 'open' then ${paperPositions.costBasis} else 0 end)::float8`,
        openValue: sql<number>`sum(case when ${paperPositions.status} = 'open' then ${paperPositions.shares} * coalesce(${paperPositions.currentPrice}, ${paperPositions.avgPrice}) else 0 end)::float8`,
        trades: sql<number>`count(*)::int`,
        open: sql<number>`count(*) filter (where ${paperPositions.status} = 'open')::int`,
        finished: sql<number>`count(*) filter (where ${paperPositions.status} <> 'open' and ${paperPositions.kind} = 'copy')::int`,
        wins: sql<number>`count(*) filter (where ${paperPositions.status} <> 'open' and ${paperPositions.kind} = 'copy' and ${paperPositions.realizedPnl} > 0)::int`,
      })
      .from(paperPositions)
      .leftJoin(traders, eq(traders.wallet, paperPositions.sourceWallet))
      .where(eq(paperPositions.accountId, account.id))
      .groupBy(paperPositions.sourceWallet, traders.name),
    // Account-wide totals (the lists above are capped): realized includes partial sells
    // of positions that are still open.
    db
      .select({
        realized: sql<number>`coalesce(sum(${paperPositions.realizedPnl}), 0)::float8`,
        // Win rate over finished copies; hedges are insurance, not bets on the trader.
        finished: sql<number>`count(*) filter (where ${paperPositions.status} <> 'open' and ${paperPositions.kind} = 'copy')::int`,
        wins: sql<number>`count(*) filter (where ${paperPositions.status} <> 'open' and ${paperPositions.kind} = 'copy' and ${paperPositions.realizedPnl} > 0)::int`,
      })
      .from(paperPositions)
      .where(eq(paperPositions.accountId, account.id)),
  ]);
  const { closed, investedRows } = heavy;
  // Shared with later renders: copy before reordering, and drop markers that aged out.
  const markers = heavy.markersDesc.filter((m) => m.ts >= since).reverse();
  const openNow = new Map(state.open.map((p) => [p.id, p]));
  const allPositions = heavy.allPositions.map((p) => {
    const o = openNow.get(p.id);
    return o ? { ...p, currentPrice: o.currentPrice } : p;
  });
  const investedBy = new Map(investedRows.map((r) => [r.wallet, r.invested]));

  // Open positions, most recent trade first (a later add or partial sell counts as recent);
  // without an order they came back in whatever order the database stored them.
  const lastTrade = new Map(
    (state.open.length
      ? await db
          .select({ id: paperFills.positionId, ts: sql<Date>`max(${paperFills.ts})` })
          .from(paperFills)
          .where(
            and(
              inArray(
                paperFills.positionId,
                state.open.map((p) => p.id),
              ),
              eq(paperFills.kind, "trade"),
            ),
          )
          .groupBy(paperFills.positionId)
      : []
    ).map((r) => [r.id, new Date(r.ts)]),
  );
  const open = state.open
    .map((p) => ({ ...p, lastTradeAt: lastTrade.get(p.id) ?? p.openedAt }))
    .sort((a, b) => b.lastTradeAt.getTime() - a.lastTradeAt.getTime() || b.id - a.id);

  const { realized, finished, wins } = totals[0];
  return {
    account: state.account,
    cash: state.cash,
    // The engine's first check: with less cash than the smallest order, buys are skipped.
    outOfCash: !hasCashToBuy(state.cash, await getRiskConfig(db)),
    positionsValue: state.positionsValue,
    equity: state.equity,
    totalReturn: state.equity / state.account.startingBalance - 1,
    open,
    closed,
    equityCurve: equity.map((e) => ({ t: e.ts.toISOString(), equity: e.equity })),
    realized,
    winRate: finished ? wins / finished : null,
    finishedCount: finished,
    byTrader: summarizeByTrader(byTrader, allPositions, investedBy),
    markers,
  };
}
export type PaperOverview = Awaited<ReturnType<typeof getPaperOverview>>;

interface PositionSummary {
  id: number;
  sourceWallet: string;
  status: string;
  kind: string;
  shares: number;
  costBasis: number;
  avgPrice: number;
  currentPrice: number | null;
  realizedPnl: number;
  invested: number;
}

/**
 * Per leader: how much money they made us, on how much capital, and their positions.
 * Totals come from SQL over every position (`rows`, `investedBy`); `positions` is the capped
 * list shown on the page and is used only for listing (UI-04: totals were summed from it).
 */
function summarizeByTrader<
  T extends {
    wallet: string;
    name: string | null;
    realized: number;
    openCost: number;
    openValue: number;
    open: number;
    finished: number;
    wins: number;
  },
  P extends PositionSummary,
>(rows: T[], positions: P[], investedBy: Map<string, number>) {
  const pnlOf = (p: P) =>
    p.realizedPnl +
    (p.status === "open" ? p.shares * (p.currentPrice ?? p.avgPrice) - p.costBasis : 0);
  return rows
    .map((t) => {
      const mine = positions.filter((p) => p.sourceWallet === t.wallet);
      const realized = t.realized ?? 0;
      const unrealized = (t.openValue ?? 0) - (t.openCost ?? 0);
      const total = realized + unrealized;
      const invested = investedBy.get(t.wallet) ?? 0;
      return {
        wallet: t.wallet,
        name: t.name,
        realized,
        unrealized,
        total,
        invested,
        roi: invested > 0 ? total / invested : null,
        open: t.open,
        wins: t.wins,
        losses: t.finished - t.wins,
        positions: mine.map((p) => ({ ...p, pnl: pnlOf(p) })),
      };
    })
    .sort((a, b) => b.total - a.total);
}

/** One paper position with everything behind it: fills, the leader's trades, its hedge. */
export async function getPosition(id: number) {
  const db = getDb();
  const account = await ensureDefaultAccount(db);
  const [position] = await db
    .select()
    .from(paperPositions)
    .where(and(eq(paperPositions.id, id), eq(paperPositions.accountId, account.id)));
  if (!position) return null;
  const [fills, leader, market, related, leaderTrades] = await Promise.all([
    db.select().from(paperFills).where(eq(paperFills.positionId, id)).orderBy(asc(paperFills.ts)),
    db
      .select({ name: traders.name, profileImage: traders.profileImage })
      .from(traders)
      .where(eq(traders.wallet, position.sourceWallet)),
    db.select().from(markets).where(eq(markets.conditionId, position.conditionId)),
    db
      .select()
      .from(paperPositions)
      .where(
        or(
          eq(paperPositions.hedgeOf, position.id),
          position.hedgeOf ? eq(paperPositions.id, position.hedgeOf) : sql`false`,
        ),
      ),
    db
      .select()
      .from(signals)
      .where(
        and(
          eq(signals.wallet, position.sourceWallet),
          eq(signals.tokenId, position.tokenId),
          gte(signals.leaderTs, new Date(position.openedAt.getTime() - 3_600_000)),
        ),
      )
      .orderBy(asc(signals.leaderTs))
      .limit(200),
  ]);
  return {
    position,
    fills,
    leader: leader[0] ?? null,
    market: market[0] ?? null,
    hedge:
      related.find((p) => p.hedgeOf === position.id && p.status === "open") ??
      related.find((p) => p.hedgeOf === position.id) ??
      null,
    hedgedPosition: related.find((p) => p.id === position.hedgeOf) ?? null,
    leaderTrades,
  };
}
export type PositionDetail = NonNullable<Awaited<ReturnType<typeof getPosition>>>;

export async function getJobRuns(limit = 10) {
  return getDb().select().from(jobRuns).orderBy(desc(jobRuns.startedAt)).limit(limit);
}

/**
 * Background job runs and storage for the Settings page. Visitors get each run's name,
 * status and times only, and no storage numbers (owner decision 2026-11-10): error text can
 * hold hosts, URLs and stack lines, and the storage card lists every table. Filtered here so
 * nothing else reaches the page; visitors also don't trigger the catalog queries.
 */
export async function getSettingsDiagnostics(admin: boolean, limit = 8) {
  if (!admin) {
    const runs = await getDb()
      .select({
        id: jobRuns.id,
        job: jobRuns.job,
        status: jobRuns.status,
        startedAt: jobRuns.startedAt,
        finishedAt: jobRuns.finishedAt,
      })
      .from(jobRuns)
      .orderBy(desc(jobRuns.startedAt))
      .limit(limit);
    return { runs, storage: null };
  }
  const [runs, storage] = await Promise.all([
    getJobRuns(limit),
    getStorageStats().catch(() => null),
  ]);
  return { runs, storage };
}

/** Supabase Free plan database size limit (projects go read-only above it). */
export const STORAGE_LIMIT_BYTES = 500 * 1024 * 1024;

/** Database size and the biggest tables, as Supabase counts it (pg_database_size). */
export async function getStorageStats() {
  const db = getDb();
  const [total, tables] = await Promise.all([
    db.execute(sql`select pg_database_size(current_database())::float8 as bytes`),
    db.execute(sql`
      select c.relname as name,
             pg_total_relation_size(c.oid)::float8 as bytes,
             pg_indexes_size(c.oid)::float8 as index_bytes,
             greatest(coalesce(s.n_live_tup, 0), c.reltuples, 0)::float8 as rows
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      left join pg_stat_user_tables s on s.relid = c.oid
      where n.nspname = 'public' and c.relkind = 'r'
      order by pg_total_relation_size(c.oid) desc
    `),
  ]);
  const [t] = resultRows(total) as Array<{ bytes: number }>;
  const rows = (
    resultRows(tables) as Array<{
      name: string;
      bytes: number;
      index_bytes: number;
      rows: number;
    }>
  ).map((r) => ({
    name: r.name,
    bytes: Number(r.bytes),
    indexBytes: Number(r.index_bytes),
    rows: Math.round(Number(r.rows)),
  }));
  const bytes = Number(t?.bytes ?? 0);
  const tableBytes = rows.reduce((a, r) => a + r.bytes, 0);
  return {
    bytes,
    limit: STORAGE_LIMIT_BYTES,
    tables: rows,
    /** System catalogs and other overhead outside our tables. */
    otherBytes: Math.max(0, bytes - tableBytes),
  };
}
export type StorageStats = Awaited<ReturnType<typeof getStorageStats>>;

/** Take-profit status for the Paper page (target, progress, paused, last hit). */
export async function getTakeProfit() {
  const db = getDb();
  const [cfg, account] = await Promise.all([getRiskConfig(db), ensureDefaultAccount(db)]);
  const [status, state] = await Promise.all([
    loadTakeProfit(db, cfg, account),
    loadAccountState(db, account.id),
  ]);
  return { ...status, then: cfg.takeProfitThen, equity: state.equity };
}
export type TakeProfitView = Awaited<ReturnType<typeof getTakeProfit>>;

export async function getSettings() {
  const db = getDb();
  const [scoring, risk] = await Promise.all([getScoringConfig(db), getRiskConfig(db)]);
  return { scoring, risk };
}

/** Last copy-engine tick (the tick lease row is touched on every run) and follow count. */
export async function getEngineStatus() {
  const db = getDb();
  const [[lease], [following], status, risk, account] = await Promise.all([
    db
      .select({ at: appSettings.updatedAt })
      .from(appSettings)
      .where(eq(appSettings.key, "lease:tick")),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(follows)
      .where(eq(follows.enabled, true)),
    readEngineStatus(db),
    getRiskConfig(db),
    ensureDefaultAccount(db),
  ]);
  const lastTickAt = lease?.at ?? null;
  const interval = status.intervalSeconds ?? risk.tickIntervalSeconds;
  const loopAlive =
    !!status.loopAliveAt &&
    Date.now() - Date.parse(status.loopAliveAt) < (interval * 3 + 30) * 1000;
  return {
    lastTickAt,
    // Healthy if the engine ran recently (loop: a few intervals; cron alone: 5 minutes).
    healthy:
      lastTickAt !== null &&
      Date.now() - lastTickAt.getTime() < Math.max(5 * 60_000, interval * 3_000),
    following: following?.n ?? 0,
    cash: account.cash,
    // The engine's first check: with less cash than the smallest order, buys are skipped.
    outOfCash: !hasCashToBuy(account.cash, risk),
    loop: loopAlive,
    intervalSeconds: interval,
    nextTickAt: loopAlive ? (status.nextTickAt ?? null) : null,
    lastTickMs: status.lastTickMs ?? null,
    realtime: risk.realtime,
    stream: loopAlive ? (status.stream ?? null) : null,
    lastStreamBatchAt: status.lastStreamBatchAt ?? null,
  };
}
export type EngineStatusView = Awaited<ReturnType<typeof getEngineStatus>>;

/**
 * A cheap fingerprint of what the Live page shows: the newest signal, the newest fill
 * (buys, sells, settlements), the latest position change (incl. price marks), the last
 * engine run (the tick lease row is touched on every run, also cron-only with
 * ENGINE_LOOP=off, where the runner's status is never written) and the last real-time
 * batch. The page polls it and re-renders only when it changes (UI-08).
 */
export async function getLiveVersion(): Promise<string> {
  const db = getDb();
  const [[latest], status] = await Promise.all([
    db
      .select({
        signal: sql<string | null>`(select max(${signals.detectedAt}) from ${signals})::text`,
        fill: sql<string | null>`(select max(${paperFills.ts}) from ${paperFills})::text`,
        position: sql<
          string | null
        >`(select max(${paperPositions.updatedAt}) from ${paperPositions})::text`,
        tick: sql<
          string | null
        >`(select ${appSettings.updatedAt} from ${appSettings} where ${appSettings.key} = 'lease:tick')::text`,
      })
      .from(sql`(select 1) as one`),
    readEngineStatus(db),
  ]);
  return [
    latest?.signal,
    latest?.fill,
    latest?.position,
    latest?.tick,
    status.lastTickAt,
    status.lastStreamBatchAt,
  ].join("|");
}
