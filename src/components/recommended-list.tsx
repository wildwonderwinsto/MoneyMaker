/** The Traders page's Recommended tab: the best set to follow (src/lib/recommend.ts). */
import { Calculator } from "lucide-react";
import Link from "next/link";

import { ApplyRecommendationButton } from "@/components/apply-recommendation-button";
import { Avatar, EmptyState, Signed, StatTile } from "@/components/common";
import { FollowButton } from "@/components/follow-button";
import { ForwardLog } from "@/components/forward-log";
import { LockedAction } from "@/components/locked-action";
import { Card } from "@/components/ui/card";
import { pct, traderName, usd } from "@/lib/format";
import type { ForecastLogRow, ForwardSummary } from "@/lib/forward-log";
import type { TraderListItem } from "@/lib/queries";
import type { Recommendation, SkipReason, TraderPlan } from "@/lib/recommend";

const REASONS: Record<SkipReason, string> = {
  not_measured: "not enough finished bets to measure",
  no_edge: "copies aren't expected to make money",
  inactive: "no copyable bets in the last 30 days",
  too_big: "bets too big for your per-trader limit even at 0.1×",
  no_room: "not enough money: traders making more per dollar tied up came first",
};

const weight = (w: number) => `${w.toFixed(1)}×`;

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
        <dl className="grid grid-cols-3 gap-x-5 gap-y-1 text-sm sm:grid-cols-7">
          <Num label="Weight">
            {weight(p.weight)}
            {t?.following === true && t.weight != null && Math.abs(t.weight - p.weight) >= 0.05 && (
              <span className="text-muted-foreground text-xs"> (now {weight(t.weight)})</span>
            )}
          </Num>
          <Num label="Per $ copied">
            <Signed value={p.edge}>{pct(p.edge, 1, { sign: true })}</Signed>
          </Num>
          <Num label="Expected / 30d">
            <Signed value={p.expectedProfit}>{usd(p.expectedProfit, { sign: true })}</Signed>
          </Num>
          <Num label="Up after 30d">{pct(p.chanceUp, 0)}</Num>
          <Num label="Bad month">
            <Signed value={p.badMonth}>{usd(p.badMonth, { sign: true })}</Signed>
          </Num>
          <Num label="Record trusted">
            <span title={p.source === "year" ? "Own bets, last 12 months" : "Copy replay"}>
              {pct(p.trust, 0)}
            </span>
          </Num>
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
  forward,
  admin,
}: {
  rec: Recommendation;
  rows: Map<string, TraderListItem>;
  forward: { rows: ForecastLogRow[]; summary: ForwardSummary };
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
          No trader in Discover or Following is expected to make money when copied. Check back after
          the daily run measures more traders.
        </EmptyState>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <StatTile
              label="Expected profit, 30 days"
              value={usd(rec.expectedProfit, { sign: true })}
              tone={rec.expectedProfit > 0 ? "gain" : undefined}
              hint="the traders' numbers added up"
            />
            <StatTile label="Chance you're up" value={pct(rec.chanceUp, 0)} hint="after 30 days" />
            <StatTile
              label="Likely range (8 in 10)"
              value={`${usd(rec.badMonth, { sign: true })} … ${usd(rec.goodMonth, { sign: true })}`}
              hint="1 month in 10 ends below, 1 in 10 above"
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

          {admin && <ApplyRecommendationButton count={rec.picks.length} />}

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
                  {s.plan && <> ({pct(s.plan.edge, 1, { sign: true })} per $ copied)</>}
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

      <ForwardLog rows={forward.rows} summary={forward.summary} />

      <details className="text-muted-foreground text-sm">
        <summary className="hover:text-foreground cursor-pointer">
          How this is worked out, and how accurate it has been
        </summary>
        <div className="mt-2 max-w-3xl space-y-2">
          <p>
            <b>Per $ copied</b> is what each dollar copied from a trader is expected to make over
            the next 30 days. It starts from their own finished bets over the last 12 months (or a
            replay of their trades copied a couple of minutes late when that record is too short),
            less what copying late with fees costs. Then every trader is pulled toward the
            group&apos;s average, more so the shorter or wilder their record (empirical Bayes).{" "}
            <b>Record trusted</b> is how much of the estimate is their own record rather than the
            average, so a short lucky streak counts for little. Only about a quarter of a
            trader&apos;s past edge has lasted into the next month, and the numbers here allow for
            that.
          </p>
          <p>
            Everyone whose edge is above 0 and who still bets is in the set, as far as the money
            goes: when there isn&apos;t enough to give each at least 0.1×, the ones expected to make
            the least per dollar tied up are left out first. <b>Weight</b> is how big to copy them:
            inversely proportional to how much their month swings (risk parity), averaging 1×,
            within your per-trader limit, 5× and your equity. Steady earners get more, coin-flippers
            less, so no one trader can sink the month. <b>Expected / 30d</b> = per $ copied × stake
            × weight × their copyable bets in the last 30 days.
          </p>
          <p>
            Months aren&apos;t bell-shaped: most are modest, a few are huge. So the chances and
            ranges aren&apos;t read off a bell curve. Each is fitted to how often real months landed
            there in the backtest: <b>Bad month</b> is one that 1 trader-month in 10 really fell
            below, and the set&apos;s likely range is one that 8 months in 10 really ended inside.
          </p>
          <p>
            Checked against history (<code>npm run backtest</code>): for each of the 20 months
            before today&apos;s traders were picked, the set was rebuilt from what was known then,
            with every correction fitted on the other months only, and compared with what the next
            30 days brought, counting only the bets the cash could really have paid for. On a $1,000
            account it made <b>+$2,581</b>, up in 13 of 20 months, worst month −$263. Copying
            everyone with an edge at 1× made +$763, and betting more on the highest estimates
            (half-Kelly) made +$895. Most of the extra came in a few big months: the set beat
            copying everyone in only 9 of 20. Its chance of being up was forecast at 65% and 72% of
            months were up; 11% of months fell below the bad month and 22% beat the good one (about
            10% each is right; 4 of 18 is within chance). Money tied up runs about 5× a simple stake
            × bets × days estimate, because a few long-dated bets hold money for months; the weights
            allow for that. Past results don&apos;t guarantee future ones, which is why the track
            record above keeps checking. Stake and limits come from Settings.
          </p>
        </div>
      </details>
    </div>
  );
}
