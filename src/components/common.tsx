/** Small presentational building blocks shared by every page. */
import { cn } from "cn";
import { BadgeCheck, Hourglass, TriangleAlert } from "lucide-react";

import { Card, CardContent } from "@/components/ui/card";

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3 sm:mb-6 sm:gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{title}</h1>
        {description && (
          <p className="text-muted-foreground mt-1 max-w-3xl text-sm">{description}</p>
        )}
      </div>
      {actions}
    </div>
  );
}

/**
 * Where a trader stands now: qualified (passes the hard checks, within the soft-miss
 * leeway), failing some checks, or not screened yet.
 */
export function StatusBadge({
  qualified,
  failing = 0,
}: {
  qualified: boolean | null | undefined;
  failing?: number;
}) {
  const meta =
    qualified === null || qualified === undefined
      ? { label: "Not checked yet", icon: Hourglass, className: "bg-muted text-muted-foreground" }
      : qualified
        ? {
            label: failing > 0 ? `Qualified · ${failing} soft miss` : "Qualified",
            icon: BadgeCheck,
            className: "bg-yes/10 text-yes",
          }
        : {
            label:
              failing > 0
                ? `Failing ${failing} check${failing === 1 ? "" : "s"}`
                : "Failing checks",
            icon: TriangleAlert,
            className: "bg-no/10 text-no",
          };
  const Icon = meta.icon;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold",
        meta.className,
      )}
    >
      <Icon className="size-3.5" aria-hidden />
      {meta.label}
    </span>
  );
}

export { Avatar, MarketThumb } from "@/components/images";

/** KPI tile: one headline number, a label, and optional context. */
export function StatTile({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  tone?: "gain" | "loss";
}) {
  return (
    <Card className="gap-0 py-3 sm:py-4">
      <CardContent className="px-3 sm:px-4">
        <p className="text-muted-foreground text-[11px] font-medium tracking-wide uppercase sm:text-xs">
          {label}
        </p>
        <p
          className={cn(
            // Under 390px a $10M balance ("$10,234,567.89") didn't fit a half-width tile at text-lg.
            "mt-1 text-base font-semibold tabular-nums min-[390px]:text-lg sm:text-2xl",
            tone === "gain" && "text-gain",
            tone === "loss" && "text-loss",
          )}
        >
          {value}
        </p>
        {hint && <p className="text-muted-foreground mt-1 text-xs">{hint}</p>}
      </CardContent>
    </Card>
  );
}

export function EmptyState({
  title,
  children,
  icon: Icon,
}: {
  title: string;
  children?: React.ReactNode;
  icon?: typeof BadgeCheck;
}) {
  return (
    <div className="bg-card flex flex-col items-center rounded-xl border border-dashed px-6 py-12 text-center">
      {Icon && <Icon className="text-muted-foreground mb-3 size-8" aria-hidden />}
      <p className="font-medium">{title}</p>
      {children && <div className="text-muted-foreground mt-1 max-w-md text-sm">{children}</div>}
    </div>
  );
}

/** Signed money/percent text: sign + color (+ arrow for screen readers via sign). */
export function Signed({ value, children }: { value: number | null; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        "tabular-nums",
        value !== null && value > 0 && "text-gain",
        value !== null && value < 0 && "text-loss",
      )}
    >
      {children}
    </span>
  );
}
