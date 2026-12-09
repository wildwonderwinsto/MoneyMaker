import { SearchX } from "lucide-react";
import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";

import { EmptyState, PageHeader } from "@/components/common";
import { NavTab, PendingArea, PendingNavProvider } from "@/components/pending-nav";
import { RecommendedList } from "@/components/recommended-list";
import { TraderCard } from "@/components/trader-card";
import { Skeleton } from "@/components/ui/skeleton";
import { isAdmin } from "@/lib/admin";
import { getDb } from "@/lib/db/client";
import { timeAgo } from "@/lib/format";
import { funnelLine } from "@/lib/jobs/score";
import {
  getCopyResults,
  getLastFunnel,
  getRecommendation,
  getTraderCounts,
  getTraderList,
  type TraderTab,
} from "@/lib/queries";
import { CHANCE_UP_CHOICES, DEFAULT_MIN_CHANCE_UP } from "@/lib/recommend";
import { getScoringConfig } from "@/lib/settings";
import {
  matchesPace,
  PACES,
  parsePace,
  parseSort,
  SORTS,
  sortRows,
  type PaceKey,
  type SortKey,
} from "@/lib/traders-view";

export const metadata: Metadata = { title: "Traders" };

const CATEGORIES = ["all", "politics", "sports", "crypto", "economics", "tech", "culture"];

export default function TradersPage({ searchParams }: PageProps<"/traders">) {
  return (
    <>
      <PageHeader
        title="Traders"
        description="Polymarket traders who trade every few days, make money most weeks, and still profit when copied a couple of minutes late with fees. Each one stays in Discover for a limited time: follow them, or they're removed for good."
      />
      <Suspense fallback={<GridSkeleton />}>
        <TraderGrid searchParams={searchParams} />
      </Suspense>
    </>
  );
}

type Tab = TraderTab | "recommended";

interface View {
  tab: Tab;
  category: string;
  sort: SortKey;
  pace: PaceKey;
  /** Only traders the last daily run found (Discover). */
  fresh: boolean;
  /** Recommended: least chance of being up after 30 days, per trader. */
  sure: number;
}

/** Every choice lives in the URL, so a chosen tab survives a filter change. */
function href(v: View) {
  const sp = new URLSearchParams({ tab: v.tab });
  if (v.category !== "all") sp.set("category", v.category);
  if (v.sort !== "score") sp.set("sort", v.sort);
  if (v.pace !== "any") sp.set("pace", v.pace);
  if (v.fresh && v.tab === "discover") sp.set("new", "1");
  if (v.tab === "recommended" && v.sure !== DEFAULT_MIN_CHANCE_UP)
    sp.set("sure", String(Math.round(v.sure * 100)));
  return `/traders?${sp}`;
}

const chip = {
  className: "shrink-0 rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
  activeClassName: "bg-foreground text-background",
  inactiveClassName: "text-muted-foreground hover:bg-muted hover:text-foreground",
};
const smallChip = {
  className: "shrink-0 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
  activeClassName: "bg-muted text-foreground",
  inactiveClassName: "text-muted-foreground hover:bg-muted hover:text-foreground",
};

async function TraderGrid({
  searchParams,
}: {
  searchParams: PageProps<"/traders">["searchParams"];
}) {
  await connection();
  const sp = await searchParams;
  const admin = await isAdmin();
  const category = CATEGORIES.includes(String(sp.category)) ? String(sp.category) : "all";
  const inCategory = category === "all" ? undefined : category;
  const tab: Tab = sp.tab === "following" || sp.tab === "recommended" ? sp.tab : "discover";
  const view: View = {
    tab,
    category,
    sort: parseSort(sp.sort),
    pace: parsePace(sp.pace),
    fresh: tab === "discover" && sp.new === "1",
    sure:
      CHANCE_UP_CHOICES.find((c) => Math.round(c * 100) === Number(sp.sure)) ??
      DEFAULT_MIN_CHANCE_UP,
  };

  const [counts, funnel, cfg, list, copies, recommendation] = await Promise.all([
    getTraderCounts(inCategory),
    getLastFunnel(),
    getScoringConfig(getDb()),
    tab === "recommended" ? Promise.resolve([]) : getTraderList({ tab, category: inCategory }),
    tab === "following" ? getCopyResults() : Promise.resolve(null),
    tab === "recommended" ? getRecommendation(view.sure) : Promise.resolve(null),
  ]);
  const isNew = (t: (typeof list)[number]) =>
    !!funnel && !!t.surfacedAt && t.surfacedAt >= funnel.startedAt;
  const newCount = list.filter(isNew).length;
  const shown = sortRows(
    list.filter((t) => matchesPace(t.metrics, view.pace) && (!view.fresh || isNew(t))),
    view.sort,
  );
  const sorts = tab === "discover" ? SORTS : SORTS.filter((s) => s.value !== "expiring");

  return (
    <PendingNavProvider>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="bg-muted inline-flex rounded-lg p-1" role="tablist" aria-label="View">
            {(["discover", "following", "recommended"] as const).map((t) => (
              <NavTab
                key={t}
                group="tab"
                href={href({ ...view, tab: t, sort: "score", fresh: false })}
                selected={t === tab}
                className="rounded-md px-4 py-1.5 text-sm font-medium capitalize transition-colors"
                activeClassName="bg-card text-foreground shadow-sm"
                inactiveClassName="text-muted-foreground hover:text-foreground"
              >
                {t}
                {t !== "recommended" && (
                  <span className="text-muted-foreground tabular-nums"> ({counts[t]})</span>
                )}
              </NavTab>
            ))}
          </div>
          {tab !== "recommended" && (
            <div className="flex flex-wrap gap-1" role="tablist" aria-label="Category">
              {CATEGORIES.map((c) => (
                <NavTab
                  key={c}
                  group="category"
                  href={href({ ...view, category: c })}
                  selected={c === category}
                  {...chip}
                  className={`${chip.className} capitalize`}
                >
                  {c}
                </NavTab>
              ))}
            </div>
          )}
        </div>

        {tab !== "recommended" && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Sort">
              <span className="text-muted-foreground mr-1 text-xs">Sort</span>
              {sorts.map((s) => (
                <NavTab
                  key={s.value}
                  group="sort"
                  href={href({ ...view, sort: s.value })}
                  selected={s.value === view.sort}
                  {...smallChip}
                >
                  {s.label}
                </NavTab>
              ))}
            </div>
            {tab === "discover" && (
              <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Show">
                <span className="text-muted-foreground mr-1 text-xs">Show</span>
                <NavTab
                  group="fresh"
                  href={href({ ...view, fresh: false })}
                  selected={!view.fresh}
                  {...smallChip}
                >
                  All
                </NavTab>
                <NavTab
                  group="fresh"
                  href={href({ ...view, fresh: true })}
                  selected={view.fresh}
                  title={
                    funnel
                      ? `Traders the last screening (${timeAgo(funnel.at)}) added to Discover`
                      : "Not screened yet"
                  }
                  {...smallChip}
                >
                  New from last run <span className="tabular-nums opacity-70">({newCount})</span>
                </NavTab>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Pace">
              <span className="text-muted-foreground mr-1 text-xs">Pace</span>
              {PACES.map((p) => (
                <NavTab
                  key={p.value}
                  group="pace"
                  href={href({ ...view, pace: p.value })}
                  selected={p.value === view.pace}
                  {...smallChip}
                >
                  {p.label}
                </NavTab>
              ))}
            </div>
          </div>
        )}

        <p className="text-muted-foreground text-xs">
          {funnel
            ? `Last screening ${timeAgo(funnel.at)}: ${funnelLine(funnel.funnel)}`
            : "Not screened yet: the daily run finds and checks traders."}
          {tab === "discover" && ` · each stays ${cfg.discoverDays} days`}
          {cfg.purgeMode !== "on" &&
            ` · auto-removal is ${cfg.purgeMode === "report" ? "in report-only mode" : "off"} (Settings)`}
        </p>

        {tab === "recommended" && (
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Safety">
            <span className="text-muted-foreground mr-1 text-xs">
              Only traders this likely to be up after 30 days
            </span>
            {CHANCE_UP_CHOICES.map((c) => (
              <NavTab
                key={c}
                group="sure"
                href={href({ ...view, sure: c })}
                selected={c === view.sure}
                {...smallChip}
              >
                {Math.round(c * 100)}%+
              </NavTab>
            ))}
          </div>
        )}

        <PendingArea>
          {recommendation ? (
            <RecommendedList rec={recommendation.rec} rows={recommendation.rows} admin={admin} />
          ) : shown.length === 0 ? (
            <EmptyState title="No traders here" icon={SearchX}>
              {tab === "following"
                ? "Not following anyone yet. Press Follow on a trader in Discover to copy them with paper money."
                : view.fresh && list.length > 0
                  ? newCount > 0
                    ? "None of the new traders match this pace filter."
                    : "The last screening didn't add anyone new to Discover."
                  : list.length > 0
                    ? "Nobody matches this pace filter."
                    : funnel
                      ? `Nobody qualified recently. ${funnelLine(funnel.funnel)}. See Settings → Screening to loosen a threshold.`
                      : "The daily run finds and checks traders; qualified ones appear here."}
            </EmptyState>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {shown.map((t) => (
                <TraderCard
                  key={t.wallet}
                  t={t}
                  tab={tab === "following" ? "following" : "discover"}
                  admin={admin}
                  discoverDays={cfg.discoverDays}
                  unfollowedDays={cfg.unfollowedDays}
                  copyDelaySeconds={cfg.copyDelaySeconds}
                  copy={copies?.get(t.wallet)}
                />
              ))}
            </div>
          )}
        </PendingArea>
      </div>
    </PendingNavProvider>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: 6 }, (_, i) => (
        <Skeleton key={i} className="h-64 rounded-xl" />
      ))}
    </div>
  );
}
