import { AlertTriangle, CheckCircle2, ExternalLink, XCircle } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";

import { LineChart } from "@/components/charts/line-chart";
import { PnlBars } from "@/components/charts/pnl-bars";
import { Avatar, Signed, StatTile, StatusBadge } from "@/components/common";
import { FollowButton } from "@/components/follow-button";
import { HideButton } from "@/components/hide-button";
import { LockedAction } from "@/components/locked-action";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { isAdmin } from "@/lib/admin";
import { getDb } from "@/lib/db/client";
import type { ScoreCheck } from "@/lib/db/schema";
import {
  cents,
  copiedLate,
  num,
  pct,
  polymarketMarketUrl,
  polymarketProfileUrl,
  shortAddress,
  timeAgo,
  traderName,
  usd,
} from "@/lib/format";
import { fetchRecentPositions, positionResult } from "@/lib/jobs/backfill";
import type { TraderMetrics } from "@/lib/scoring/metrics";
import { scoreParts } from "@/lib/scoring/score";
import { getScoringConfig } from "@/lib/settings";
import { getTrader } from "@/lib/queries";
import { daysLeft, unfollowDaysLeft } from "@/lib/traders-view";

export const metadata: Metadata = { title: "Trader" };

const PCT_CHECKS = new Set([
  "roi",
  "win_rate",
  "top_market",
  "top3_markets",
  "profitable_bets",
  "both_sides",
  "copyable_share",
  "copy_return",
  "copy_loss",
]);

const STAGES = [
  { stage: 1, title: "Pace and consistency" },
  { stage: 2, title: "Their bets" },
  { stage: 3, title: "Copying them" },
] as const;

const REMOVED_WHY = {
  dismissed: "you said no to them",
  expired: "nobody followed them while they were in Discover",
  unfollowed: "they stayed unfollowed",
} as const;

/** What the Recent positions table shows: a stored row, or one loaded live. */
interface PositionView {
  tokenId: string;
  conditionId: string;
  title?: string | null;
  slug?: string | null;
  outcome?: string | null;
  status?: string | null;
  size?: number | null;
  avgPrice?: number | null;
  totalCost?: number | null;
  realizedPnl?: number | null;
  unrealizedPnl?: number | null;
  won: boolean | null;
}

function CheckRow({ c }: { c: ScoreCheck }) {
  const Icon = c.ok ? CheckCircle2 : c.hard ? XCircle : AlertTriangle;
  const tone = c.ok ? "text-yes" : c.hard ? "text-no" : "text-amber-600 dark:text-amber-400";
  return (
    <li className="flex items-start gap-2 text-sm">
      <Icon
        className={`${tone} mt-0.5 size-4 shrink-0`}
        aria-label={c.ok ? "Pass" : c.hard ? "Fail (disqualifying)" : "Miss (allowed once)"}
      />
      <span className="flex-1">
        {c.label}
        {!c.ok && !c.hard && <span className="text-muted-foreground"> · soft</span>}
      </span>
      <span className="text-muted-foreground pt-0.5 text-xs tabular-nums">{checkValue(c)}</span>
    </li>
  );
}

function checkValue(c: ScoreCheck): string {
  if (c.display) return c.display;
  if (c.value === null) return "not measured";
  if (c.code === "hold_time") return `${num(c.value, 1)} h`;
  if (c.code === "edge") return `z = ${num(c.value, 2)}`;
  if (PCT_CHECKS.has(c.code)) return pct(c.value, 1);
  return num(c.value, c.code === "recovery" ? 2 : 0);
}

function weekLabel(start: number): string {
  return new Date((start + 86_400) * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export default function TraderPage({ params }: PageProps<"/traders/[wallet]">) {
  return (
    <Suspense fallback={<Skeleton className="h-[600px] rounded-xl" />}>
      <TraderDetail params={params} />
    </Suspense>
  );
}

async function TraderDetail({ params }: { params: PageProps<"/traders/[wallet]">["params"] }) {
  await connection();
  const { wallet } = await params;
  const [data, admin, cfg] = await Promise.all([
    getTrader(wallet.toLowerCase()),
    isAdmin(),
    getScoringConfig(getDb()),
  ]);
  if (!data) notFound();
  if (data.removed) {
    const r = data.removed;
    return (
      <div className="space-y-4">
        <Link
          href="/traders"
          className="text-muted-foreground hover:text-foreground -my-2 inline-block py-2 text-sm"
        >
          ← Traders
        </Link>
        <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">Removed trader</h1>
        <p className="text-muted-foreground max-w-2xl text-sm">
          {shortAddress(r.wallet)} was removed {timeAgo(r.blockedAt)} because{" "}
          {REMOVED_WHY[r.reason]}. Their data was deleted and they won&apos;t be suggested again.
          Your paper trades copied from them are still in your history. To follow them anyway, paste
          the wallet into “Follow any Polymarket wallet” in Settings.{" "}
          <a
            href={polymarketProfileUrl(r.wallet)}
            target="_blank"
            rel="noreferrer"
            className="hover:text-foreground inline-flex items-center gap-1 underline"
          >
            Polymarket profile <ExternalLink className="size-3" aria-hidden />
          </a>
        </p>
      </div>
    );
  }
  const { trader, score, follow, pnl } = data;
  // Nothing stored yet: an unlocked admin gets the latest positions live from Polymarket.
  // Visitors' page loads never call Polymarket (UI-17), so they keep the note.
  let positions: PositionView[] = data.positions;
  let live: "loaded" | "failed" | null = null;
  if (positions.length === 0 && admin) {
    try {
      positions = await fetchRecentPositions(trader.wallet);
      live = "loaded";
    } catch {
      live = "failed";
    }
  }
  const m = (score?.metrics ?? null) as (TraderMetrics & { copyDelaySeconds?: number }) | null;
  const name = traderName(trader);
  const fails = score?.checks.filter((c) => !c.ok).length ?? 0;
  const left = !follow ? daysLeft(trader.surfacedAt, cfg.discoverDays) : null;
  const pausedLeft =
    follow && !follow.enabled ? unfollowDaysLeft(follow.unfollowedAt, cfg.unfollowedDays) : null;
  const parts = m ? scoreParts(m) : null;

  return (
    <div className="space-y-4 sm:space-y-6">
      <Link
        href="/traders"
        className="text-muted-foreground hover:text-foreground -my-2 inline-block py-2 text-sm"
      >
        ← Traders
      </Link>

      <div className="flex flex-wrap items-center gap-3 sm:gap-4">
        <Avatar wallet={trader.wallet} src={trader.profileImage} size={64} />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-xl font-semibold tracking-tight sm:text-2xl">{name}</h1>
          <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge qualified={score ? score.qualified : null} failing={fails} />
            <a
              href={polymarketProfileUrl(trader.wallet)}
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground inline-flex items-center gap-1"
            >
              {shortAddress(trader.wallet)} <ExternalLink className="size-3" aria-hidden />
            </a>
            {trader.xUsername && <span>@{trader.xUsername}</span>}
            {score?.primaryCategory && (
              <span className="capitalize">· {score.primaryCategory}</span>
            )}
            {left !== null && (
              <span className={left <= 2 ? "text-no font-medium" : undefined}>
                ·{" "}
                {left === 0 ? "removed at the next daily run" : `in Discover for ${left} more days`}
              </span>
            )}
            {pausedLeft !== null && (
              <span className="text-no">
                · paused, removed {pausedLeft === 0 ? "at the next run" : `in ${pausedLeft} days`}
              </span>
            )}
          </div>
        </div>
        {score && (
          <div className="text-right">
            <p className="text-3xl font-semibold tabular-nums sm:text-4xl">
              {Math.round(score.score)}
            </p>
            <p className="text-muted-foreground text-xs">score / 100</p>
          </div>
        )}
        {admin ? (
          <div className="flex items-center gap-1">
            <HideButton wallet={trader.wallet} size="default" />
            <FollowButton wallet={trader.wallet} following={!!follow?.enabled} size="default" />
          </div>
        ) : follow?.enabled ? (
          <span className="bg-yes/10 text-yes rounded-full px-3 py-1.5 text-sm font-semibold">
            Following
          </span>
        ) : (
          <LockedAction label="Follow" size="default" />
        )}
      </div>

      {!score || !m ? (
        <p className="text-muted-foreground">
          This trader hasn&apos;t been screened yet. The next daily run measures them.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:gap-3 md:grid-cols-4">
            <StatTile
              label="Pace"
              value={`~${Math.round(m.tradesPerWeek)} trades/wk`}
              hint={`${m.activeDays30} of the last 30 days · ${m.activeWeeks4} of 4 weeks · last trade ${m.lastTradeAt ? timeAgo(new Date(m.lastTradeAt * 1000)) : "unknown"}`}
            />
            <StatTile
              label="Profitable bets"
              value={
                m.profitableBetsPct == null
                  ? `${m.profitableWeeks12} / ${m.activeWeeks12} wks`
                  : pct(m.profitableBetsPct, 0)
              }
              hint={
                m.profitableBetsPct == null
                  ? "profitable weeks (bets are counted at the next daily run)"
                  : `${m.profitableBets} of ${m.finishedBets} finished bets made money (last ${cfg.windowDays} days)`
              }
            />
            <StatTile
              label={`If copied ${copiedLate(m.copyDelaySeconds, cfg.copyDelaySeconds)}`}
              value={pct(m.copyRoi, 1, { sign: true })}
              tone={m.copyRoi === null ? undefined : m.copyRoi >= 0 ? "gain" : "loss"}
              hint={
                m.nCopyReplays > 0
                  ? `${m.nCopyReplays} of their trades replayed with slippage and fees` +
                    (m.copyOpenReplays ? ` (${m.copyOpenReplays} still open)` : "") +
                    (m.copyReplayedAt ? ` · ${timeAgo(new Date(m.copyReplayedAt * 1000))}` : "")
                  : "Not replayed yet"
              }
            />
            <StatTile
              label="Last 30 days"
              value={usd(m.pnl30d, { compact: true, sign: true })}
              tone={(m.pnl30d ?? 0) >= 0 ? "gain" : "loss"}
              hint={`${usd(m.pnlWindow, { compact: true, sign: true })} over ${cfg.windowDays} days · recovery ${num(m.recoveryWindow, 1)}×`}
            />
            <StatTile
              label="Return on risk"
              value={pct(m.roi, 1, { sign: true })}
              hint={`${m.nClosed} finished bets in ${cfg.windowDays} days · ${pct(m.roiShrunk, 1)} after sample-size adjustment`}
            />
            <StatTile
              label="Wins vs. expected"
              value={
                m.winRate === null ? "—" : `${pct(m.winRate, 0)} / ${pct(m.expectedWinRate, 0)}`
              }
              hint={
                (m.winRateLow != null
                  ? `${pct(m.winRateLow, 0)} after sample-size adjustment · `
                  : "") +
                `Edge z = ${num(m.zSkill, 2)} over ${m.nResolved} settled bets (${m.nEvents} events)`
              }
            />
            <StatTile
              label="Biggest win share"
              value={pct(m.topMarketShare, 0)}
              hint={`top 3: ${pct(m.top3Share, 0)} · worst loss ${usd(m.worstMarketLoss, { compact: true })}`}
            />
            <StatTile
              label="Bets settle in"
              value={
                m.medianDaysToResolve === null
                  ? "—"
                  : m.medianDaysToResolve < 1
                    ? "< 1 day"
                    : `~${Math.round(m.medianDaysToResolve)} days`
              }
              hint={`median · holds ${num(m.medianHoldHours, 0)} h · ${m.copyableBuys30d} copyable new bets in 30 days`}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-5">
            <Card className="gap-4 py-4 sm:gap-6 sm:py-6 lg:col-span-2">
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>All checks</CardTitle>
                <CardDescription>
                  {score.qualified ? "Qualified" : "Not qualified"}: ✗ disqualifies; up to{" "}
                  {cfg.maxSoftMisses} ⚠ allowed · updated {timeAgo(score.computedAt)}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-5 px-4 sm:px-6">
                {STAGES.map(({ stage, title }) => (
                  <div key={stage}>
                    <p className="mb-2 text-sm font-medium">{title}</p>
                    <ul className="space-y-2.5">
                      {score.checks
                        .filter((c) => (c.stage ?? 3) === stage)
                        .map((c) => (
                          <CheckRow key={c.code} c={c} />
                        ))}
                    </ul>
                  </div>
                ))}
                {parts && (
                  <div className="border-t pt-4">
                    <p className="mb-2 text-sm font-medium">Score breakdown</p>
                    <ul className="text-muted-foreground space-y-1 text-xs tabular-nums">
                      {(
                        [
                          ["Win rate (sample-adjusted)", parts.winRate, 50],
                          ["Copy return", parts.copy, 15],
                          ["Weekly consistency", parts.consistency, 12],
                          ["Pace", parts.pace, 8],
                          ["Edge over prices", parts.edge, 7],
                          ["Drawdown recovery", parts.recovery, 5],
                          ["Diversification", parts.diversification, 3],
                        ] as const
                      ).map(([label, v, max]) => (
                        <li key={label} className="flex justify-between gap-2">
                          <span>{label}</span>
                          <span>
                            {num(v, 1)} / {max}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </CardContent>
            </Card>

            <div className="space-y-4 sm:space-y-6 lg:col-span-3">
              <Card className="gap-4 py-4 sm:gap-6 sm:py-6">
                <CardHeader className="px-4 sm:px-6">
                  <CardTitle>Cumulative profit</CardTitle>
                  <CardDescription>
                    {pnl.length > 0
                      ? "Realized + unrealized P&L, daily"
                      : "Day-by-day history is downloaded at the next daily check."}
                  </CardDescription>
                </CardHeader>
                <CardContent className="px-4 sm:px-6">
                  {pnl.length > 0 && (
                    <LineChart
                      data={pnl.map((p) => ({ t: p.day, pnl: p.pnl }))}
                      series={[{ key: "pnl", label: "Cumulative P&L", color: "var(--series-1)" }]}
                    />
                  )}
                </CardContent>
              </Card>
              <Card className="gap-4 py-4 sm:gap-6 sm:py-6">
                <CardHeader className="px-4 sm:px-6">
                  <CardTitle>Weekly profit & loss</CardTitle>
                  <CardDescription>
                    Last 12 weeks · consistent winners have mostly blue bars
                  </CardDescription>
                </CardHeader>
                <CardContent className="px-4 sm:px-6">
                  <PnlBars
                    data={(m.weeks ?? []).map((w) => ({ month: weekLabel(w.start), pnl: w.pnl }))}
                  />
                </CardContent>
              </Card>
            </div>
          </div>

          <Card className="gap-4 py-4 sm:gap-6 sm:py-6">
            <CardHeader className="px-4 sm:px-6">
              <CardTitle>Recent positions</CardTitle>
              <CardDescription>
                Latest 40 markets this trader was active in
                {live === "loaded" && " · loaded live from Polymarket (not stored for this trader)"}
              </CardDescription>
            </CardHeader>
            <CardContent className="px-4 sm:px-6">
              {positions.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {live === "failed"
                    ? "Couldn't load this trader's positions from Polymarket right now. Reload to try again."
                    : live === "loaded"
                      ? "Polymarket has no positions with a known cost for this trader."
                      : `Position history is downloaded at this trader's next daily check.${admin ? "" : " Unlock to see the latest ones live."}`}
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Market</TableHead>
                      <TableHead className="hidden md:table-cell">Side</TableHead>
                      <TableHead className="hidden text-right md:table-cell">Avg price</TableHead>
                      <TableHead className="hidden text-right md:table-cell">Invested</TableHead>
                      <TableHead className="text-right">P&L</TableHead>
                      <TableHead className="hidden md:table-cell">Result</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {positions.map((p) => {
                      const total = (p.realizedPnl ?? 0) + (p.unrealizedPnl ?? 0);
                      const r = positionResult(p, { live: live === "loaded" });
                      const result =
                        r === "won" ? (
                          <span className="text-yes font-medium">Won</span>
                        ) : r === "lost" ? (
                          <span className="text-no font-medium">Lost</span>
                        ) : r === "sold" || r === "closed" ? (
                          <span className="text-muted-foreground">
                            {r === "sold" ? "Sold" : "Closed"}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">Open</span>
                        );
                      return (
                        <TableRow key={p.tokenId}>
                          <TableCell className="max-w-[340px] whitespace-normal md:max-w-[280px] md:truncate lg:max-w-[340px]">
                            {/* Under md: two lines of title, side and result underneath. */}
                            <span className="line-clamp-2 md:line-clamp-none">
                              {p.slug ? (
                                <a
                                  href={polymarketMarketUrl(p.slug)}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="hover:underline"
                                >
                                  {p.title ?? p.slug}
                                </a>
                              ) : (
                                (p.title ?? p.conditionId)
                              )}
                            </span>
                            <span className="text-muted-foreground mt-0.5 block text-xs md:hidden">
                              {p.outcome ?? "—"} · {result}
                            </span>
                          </TableCell>
                          <TableCell className="hidden md:table-cell">{p.outcome ?? "—"}</TableCell>
                          <TableCell className="hidden text-right tabular-nums md:table-cell">
                            {cents(p.avgPrice)}
                          </TableCell>
                          <TableCell className="hidden text-right tabular-nums md:table-cell">
                            {usd(p.totalCost, { compact: true })}
                          </TableCell>
                          <TableCell className="text-right">
                            <Signed value={total}>
                              {usd(total, { compact: true, sign: true })}
                            </Signed>
                          </TableCell>
                          <TableCell className="hidden md:table-cell">{result}</TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
