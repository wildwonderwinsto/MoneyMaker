/** The Traders page's Recommended tab: the best set to follow (src/lib/recommend.ts). */
import { Calculator } from "lucide-react";
import Link from "next/link";

import { Avatar, EmptyState, Signed, StatTile } from "@/components/common";
import { FollowButton } from "@/components/follow-button";
import { LockedAction } from "@/components/locked-action";
import { Card } from "@/components/ui/card";
import { pct, traderName, usd } from "@/lib/format";
import type { TraderListItem } from "@/lib/queries";
import type { Recommendation, SkipReason, TraderPlan } from "@/lib/recommend";

const REASONS: Record<SkipReason, string> = {
  not_replayed: "not enough copy replays to estimate",
  no_edge: "copies aren't expected to make money",
  inactive: "no copyable bets in the last 30 days",
  too_risky: "too likely to be down after a month",
  no_money: "the money went to better traders",
};

function Status({ t }: { t: TraderListItem | undefined }) {
  if (t?.following === true)
    return (
      <span className="bg-yes/10 text-yes rounded-full px-2 py-0.5 text-xs font-semibold">
        Following
      </span>
    );
  if (t?.following === false)
    return (
      <span className="bg-muted text-no rounded-full px-2 py-0.5 text-xs font-semibold">
        Paused
      </span>
    );
  return (
    <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs">
      In Discover
    </span>
  );
}

function Num({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="font-medium tabular-nums">{children}</dd>
    </div>
  );
}

function PickRow({
  rank,
  p,
  t,
  admin,
}: {
  rank: number;
  p: TraderPlan;
  t: TraderListItem | undefined;
  admin: boolean;
}) {
  const name = t ? traderName(t) : p.wallet;
  return (
    <Card className="gap-0 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <span className="text-muted-foreground w-6 text-right text-sm tabular-nums">{rank}</span>
        <Link
          href={`/traders/${p.wallet}`}
          className="flex min-w-48 flex-1 items-center gap-3 hover:underline"
        >
          <Avatar wallet={p.wallet} src={t?.profileImage} size={32} />
          <div className="min-w-0">
            <p className="truncate font-semibold">{name}</p>
            <Status t={t} />
          </div>
        </Link>
        <dl className="grid grid-cols-3 gap-x-5 gap-y-1 text-sm sm:grid-cols-6">
          <Num label="Up after 30d">{pct(p.chanceUp, 0)}</Num>
          <Num label="Expected / 30d">
            <Signed value={p.expectedProfit}>{usd(p.expectedProfit, { sign: true })}</Signed>
          </Num>
          <Num label="Bad month">
            <Signed value={p.badMonth}>{usd(p.badMonth, { sign: true })}</Signed>
          </Num>
          <Num label="Per $ copied">
            <Signed value={p.expectedReturn}>{pct(p.expectedReturn, 1, { sign: true })}</Signed>
          </Num>
          <Num label="Bets / 30d">{p.betsPer30d}</Num>
          <Num label="Money tied up">{usd(p.capitalUsd)}</Num>
        </dl>
        <div className="ml-auto">
          {admin ? (
            <FollowButton wallet={p.wallet} following={t?.following === true} />
          ) : t?.following ? null : (
            <LockedAction label="Follow" />
          )}
        </div>
      </div>
    </Card>
  );
}

export function RecommendedList({
  rec,
  rows,
  admin,
}: {
  rec: Recommendation;
  rows: Map<string, TraderListItem>;
  admin: boolean;
}) {
  const picked = new Set(rec.picks.map((p) => p.wallet));
  const followedOut = rec.skipped.filter((s) => rows.get(s.wallet)?.following != null);
  const toFollow = rec.picks.filter((p) => rows.get(p.wallet)?.following !== true).length;
  const others = rec.skipped.length - followedOut.length;

  return (
    <div className="space-y-4">
      {rec.picks.length === 0 ? (
        <EmptyState title="Nobody to recommend yet" icon={Calculator}>
          No trader in Discover or Following is at least {pct(rec.minChanceUp, 0)} likely to be up
          after 30 days of copying. Lower the bar above, or check back after the daily run measures
          more traders.
        </EmptyState>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <StatTile
              label="Expected profit, 30 days"
              value={usd(rec.expectedProfit, { sign: true })}
              tone={rec.expectedProfit > 0 ? "gain" : undefined}
              hint={`± ${usd(rec.profitSd)} (one standard deviation)`}
            />
            <StatTile
              label="Chance you're up"
              value={pct(rec.chanceUp, 0)}
              hint="after 30 days, if the traders are independent"
            />
            <StatTile
              label="Bad month (1 in 10)"
              value={usd(rec.badMonth, { sign: true })}
              tone={rec.badMonth < 0 ? "loss" : "gain"}
              hint="9 months in 10 should end better than this"
            />
            <StatTile
              label="Money tied up"
              value={usd(rec.capitalUsd)}
              hint={`of ${usd(rec.equity)} equity (${pct(rec.equity > 0 ? rec.capitalUsd / rec.equity : 0, 0)})`}
            />
            <StatTile
              label="Traders"
              value={rec.picks.length}
              hint={toFollow > 0 ? `${toFollow} not followed yet` : "you follow them all"}
            />
          </div>

          <div className="space-y-2">
            {rec.picks.map((p, i) => (
              <PickRow key={p.wallet} rank={i + 1} p={p} t={rows.get(p.wallet)} admin={admin} />
            ))}
          </div>
        </>
      )}

      {followedOut.length > 0 && (
        <div className="space-y-1">
          <h2 className="text-sm font-semibold">You follow, but not in the best set</h2>
          <ul className="text-muted-foreground space-y-0.5 text-sm">
            {followedOut.map((s) => {
              const t = rows.get(s.wallet);
              return (
                <li key={s.wallet}>
                  <Link href={`/traders/${s.wallet}`} className="text-foreground hover:underline">
                    {t ? traderName(t) : s.wallet}
                  </Link>
                  : {REASONS[s.reason]}
                  {s.plan && s.reason === "too_risky" && (
                    <> ({pct(s.plan.chanceUp, 0)} chance of being up)</>
                  )}
                  {s.plan && s.reason !== "not_replayed" && s.reason !== "too_risky" && (
                    <> ({pct(s.plan.expectedReturn, 1, { sign: true })} per $ copied)</>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {others > 0 && (
        <p className="text-muted-foreground text-xs">
          {others} other {others === 1 ? "trader" : "traders"} in Discover left out:{" "}
          {Object.entries(
            rec.skipped
              .filter((s) => !picked.has(s.wallet) && rows.get(s.wallet)?.following == null)
              .reduce<Record<string, number>>(
                (a, s) => ({ ...a, [s.reason]: (a[s.reason] ?? 0) + 1 }),
                {},
              ),
          )
            .map(([r, n]) => `${n} ${REASONS[r as SkipReason]}`)
            .join(" · ")}
          .
        </p>
      )}

      <details className="text-muted-foreground text-sm">
        <summary className="hover:text-foreground cursor-pointer">
          How this is worked out, and how accurate it has been
        </summary>
        <div className="mt-2 max-w-3xl space-y-2">
          <p>
            For each trader, the daily run replays their recent trades as if copied a couple of
            minutes late, with fees. <b>Per $ copied</b> is that replay&apos;s average return,
            pulled toward 0 when there are few trades, so a short lucky streak counts for little.{" "}
            <b>Up after 30d</b> is how likely copying that trader alone leaves you ahead after a
            month. It counts both how much their bets swing and how sure we are of their edge, so
            someone betting big on coin flips with a small edge scores low even when their average
            is good. Only traders at or above the bar you pick are recommended. <b>Bad month</b> is
            the 1-in-10 worst 30 days.
          </p>
          <p>
            <b>Expected / 30d</b> = per $ copied × your stake per bet × their copyable bets in the
            last 30 days. <b>Money tied up</b> = stake × bets a day × days a bet stays open, up to
            your per-trader limit. Your equity is the budget: traders are taken in order of expected
            profit per dollar tied up until it runs out, which gives the most expected profit for
            the money.
          </p>
          <p>
            The forecasts are checked against history (<code>npm run backtest</code>): for each of
            the 9 months before today&apos;s traders were picked, the tab was rebuilt from what was
            known then and compared with what the next 30 days brought. Only about half of a
            trader&apos;s past edge lasted, and results spread 1.5× wider than the raw formula said,
            so both corrections are built in. Tested on months it wasn&apos;t fitted on, it then
            forecast 61% of traders up (60% were) and $9,212 profit ($9,066 came). It is still
            better at the total than at picking one trader over another: spreading over several
            traders is what kept the set up in 8 of 9 months. Stake and limits come from Settings
            (How much to bet, Safety limits).
          </p>
        </div>
      </details>
    </div>
  );
}
