import { TriangleAlert } from "lucide-react";
import Link from "next/link";

import { Sparkline } from "@/components/charts/sparkline";
import { Avatar, Signed, StatusBadge } from "@/components/common";
import { FollowButton } from "@/components/follow-button";
import { HideButton } from "@/components/hide-button";
import { LockedAction } from "@/components/locked-action";
import { Card } from "@/components/ui/card";
import { copiedLate, pct, timeAgo, traderName, usd } from "@/lib/format";
import type { TraderListItem } from "@/lib/queries";
import { daysLeft, failing, unfollowDaysLeft } from "@/lib/traders-view";

export interface CopyResult {
  pnl: number;
  open: number;
  finished: number;
}

function weeklyCurve(weeks: Array<{ pnl: number }> | undefined): number[] {
  let sum = 0;
  return [0, ...(weeks ?? []).map((w) => (sum += w.pnl))];
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="font-medium tabular-nums">{children}</dd>
    </div>
  );
}

export function TraderCard({
  t,
  tab,
  admin,
  discoverDays,
  unfollowedDays,
  copyDelaySeconds,
  copy,
}: {
  t: TraderListItem;
  tab: "discover" | "following";
  admin: boolean;
  discoverDays: number;
  unfollowedDays: number;
  copyDelaySeconds: number;
  /** Your paper results copying this trader (Following tab). */
  copy?: CopyResult;
}) {
  const m = t.metrics;
  const name = traderName(t);
  const fails = failing(t.checks);
  const left = daysLeft(t.surfacedAt, discoverDays);
  const paused = t.following === false;
  const pausedLeft = paused ? unfollowDaysLeft(t.unfollowedAt, unfollowedDays) : null;

  return (
    <Card className="hover:border-primary/40 flex flex-col gap-0 py-0 transition-colors">
      <Link href={`/traders/${t.wallet}`} className="flex flex-1 flex-col p-4 pb-3">
        <div className="flex items-start gap-3">
          <Avatar wallet={t.wallet} src={t.profileImage} />
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold">{name}</p>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <StatusBadge qualified={m ? t.qualified : null} failing={fails.length} />
              {t.primaryCategory && (
                <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs capitalize">
                  {t.primaryCategory}
                </span>
              )}
            </div>
          </div>
          <div className="text-right">
            <p className="text-3xl leading-none font-semibold tabular-nums">
              {t.score === null ? "—" : Math.round(t.score)}
            </p>
            <p className="text-muted-foreground text-xs">score</p>
          </div>
        </div>

        {m ? (
          <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            <Stat label="Pace">
              ~{Math.round(m.tradesPerWeek ?? 0)} trades/wk
              <span className="text-muted-foreground block text-xs font-normal">
                last trade {m.lastTradeAt ? timeAgo(new Date(m.lastTradeAt * 1000)) : "unknown"} ·{" "}
                {m.copyableBuys30d ?? 0} copyable / 30d
              </span>
            </Stat>
            <Stat label="Consistency">
              {m.profitableBetsPct != null
                ? `${pct(m.profitableBetsPct, 0)} of bets won`
                : `${m.profitableWeeks12 ?? 0}/${m.activeWeeks12 ?? 0} weeks green`}
              <span className="text-muted-foreground block text-xs font-normal">
                biggest win {pct(m.topMarketShare, 0)} of profit
              </span>
            </Stat>
            <Stat label={`Copied ${copiedLate(m.copyDelaySeconds, copyDelaySeconds)}`}>
              <Signed value={m.copyRoi ?? null}>{pct(m.copyRoi, 1, { sign: true })}</Signed>
              <span className="text-muted-foreground block text-xs font-normal">
                {m.nCopyReplays ? `${m.nCopyReplays} trades replayed, fees in` : "not replayed yet"}
              </span>
            </Stat>
            <Stat label="Last 30 days">
              <Signed value={m.pnl30d ?? null}>
                {usd(m.pnl30d, { compact: true, sign: true })}
              </Signed>
              <span className="text-muted-foreground block text-xs font-normal">
                {m.medianDaysToResolve === null || m.medianDaysToResolve === undefined
                  ? "settle time unknown"
                  : `bets settle in ~${m.medianDaysToResolve < 1 ? "<1" : Math.round(m.medianDaysToResolve)}d`}
              </span>
            </Stat>
          </dl>
        ) : (
          <p className="text-muted-foreground mt-4 text-sm">
            Not screened yet. The next daily run measures this trader.
          </p>
        )}

        {fails.length > 0 && (
          <ul className="mt-3 space-y-1">
            {fails.slice(0, 3).map((c) => (
              <li
                key={c.code}
                className={`flex items-start gap-1.5 text-xs ${c.hard ? "text-no" : "text-muted-foreground"}`}
              >
                <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
                <span>{c.label}</span>
              </li>
            ))}
            {fails.length > 3 && (
              <li className="text-muted-foreground text-xs">+{fails.length - 3} more</li>
            )}
          </ul>
        )}

        <div className="mt-auto flex items-end justify-between gap-2 pt-3">
          <div className="text-muted-foreground text-xs">
            {tab === "discover" && left !== null && (
              <p className={left <= 2 ? "text-no font-semibold" : undefined}>
                {left === 0 ? "Removed at the next daily run" : `Expires in ${left}d`}
              </p>
            )}
            {tab === "following" && copy && (
              <p>
                Your copies: <Signed value={copy.pnl}>{usd(copy.pnl, { sign: true })}</Signed>
                {copy.open > 0 && ` · ${copy.open} open`}
              </p>
            )}
            {tab === "following" && paused && (
              <p className="text-no">
                Paused
                {pausedLeft !== null &&
                  ` · removed ${pausedLeft === 0 ? "at the next run" : `in ${pausedLeft}d`}`}
                {copy && copy.open > 0 && " (after open copies close)"}
              </p>
            )}
          </div>
          <Sparkline
            values={weeklyCurve(m?.weeks)}
            label={`Profit over the last 12 weeks for ${name}`}
          />
        </div>
      </Link>
      <div className="flex items-center justify-between gap-2 border-t px-4 py-2.5">
        <Link
          href={`/traders/${t.wallet}`}
          className="text-muted-foreground hover:text-foreground -my-2 py-2 text-sm whitespace-nowrap"
        >
          <span className="lg:hidden">Details →</span>
          <span className="hidden lg:inline">All checks →</span>
        </Link>
        {admin ? (
          <div className="flex items-center gap-1">
            <HideButton wallet={t.wallet} />
            <FollowButton wallet={t.wallet} following={!!t.following} />
          </div>
        ) : t.following ? (
          <span className="bg-yes/10 text-yes rounded-full px-2.5 py-1 text-xs font-semibold">
            Following
          </span>
        ) : (
          <LockedAction label="Follow" />
        )}
      </div>
    </Card>
  );
}
