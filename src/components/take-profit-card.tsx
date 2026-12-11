"use client";

import { cn } from "cn";
import { Play, Target } from "lucide-react";
import Link from "next/link";
import { useState, useTransition } from "react";

import { resumeCopyingAction, type ActionResult } from "@/app/actions";
import { LocalTime } from "@/components/local-time";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { usd } from "@/lib/format";
import type { TakeProfitView } from "@/lib/queries";

/**
 * Take profit on the Paper page: how far equity is from the target, or, once hit and
 * paused, what was sold and a Resume copying button (admin). Renders nothing when off and
 * never hit.
 */
export function TakeProfitCard({ tp, admin }: { tp: TakeProfitView; admin: boolean }) {
  if (!tp.on) return null;
  const last = tp.last;
  const sold = last && (
    <>
      Sold {last.sold} position{last.sold === 1 ? "" : "s"} for {usd(last.proceeds)} (
      {usd(last.pnl, { sign: true })} on them)
      {last.left > 0 &&
        `; ${last.left} couldn't be sold right then (no buyers or market closed) and stay open`}
      . Equity after the sale: {usd(last.equityAfter)}.
    </>
  );

  if (tp.paused && last) {
    return (
      <Card className="border-yes/40 bg-yes/5 gap-3 py-4">
        <CardContent className="space-y-2 px-3 text-sm sm:px-6">
          <p className="flex items-center gap-2 font-medium">
            <Target className="text-yes size-4" aria-hidden />
            Took profit <LocalTime ts={last.at} date />: equity reached {usd(last.equity)} (target{" "}
            {usd(last.target)})
          </p>
          <p className="text-muted-foreground">
            {sold} Copying is paused, so no new buys are made. Anything still open is still sold or
            settled as usual.
          </p>
          {admin ? (
            <ResumeButton equity={tp.equity} />
          ) : (
            <p className="text-muted-foreground text-xs">Unlock to resume copying.</p>
          )}
        </CardContent>
      </Card>
    );
  }

  const target = tp.target!;
  // Past the target at market prices but buyers pay less: progress is what selling fetches.
  const waiting = tp.waiting && tp.equity >= target ? tp.waiting : null;
  const value = waiting ? waiting.sellValue : tp.equity;
  const progress = Math.min(1, Math.max(0, (value - tp.base) / (target - tp.base)));
  return (
    <Card className="gap-3 py-4">
      <CardContent className="space-y-2 px-3 text-sm sm:px-6">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p className="flex items-center gap-2 font-medium">
            <Target className="size-4" aria-hidden />
            Take profit: sells everything at {usd(target)}
          </p>
          <p className="text-muted-foreground tabular-nums">
            {waiting
              ? `${usd(tp.equity)} at market prices, but selling now would fetch ${usd(waiting.sellValue)} · ${usd(target - waiting.sellValue)} to go`
              : `${usd(tp.equity)} now · ${
                  tp.equity >= target
                    ? "checks what selling would fetch at the engine's next run"
                    : `${usd(target - tp.equity)} to go`
                }`}
          </p>
        </div>
        <div
          className="bg-muted h-1.5 overflow-hidden rounded-full"
          role="progressbar"
          aria-label="Progress to the take-profit target"
          aria-valuenow={Math.round(progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="bg-yes h-full rounded-full" style={{ width: `${progress * 100}%` }} />
        </div>
        <p className="text-muted-foreground text-xs">
          Measured from {usd(tp.base)}. It only sells once selling everything would actually bring
          you to the target at what buyers pay.{" "}
          {tp.then === "pause"
            ? "Afterwards copying pauses until you resume it."
            : "Afterwards copying carries on, with the next target measured from the new equity."}{" "}
          <Link href="/settings" className="underline">
            Change in Settings
          </Link>
          {last && (
            <>
              {" "}
              · Last took profit <LocalTime ts={last.at} date />: {sold}
            </>
          )}
        </p>
      </CardContent>
    </Card>
  );
}

function ResumeButton({ equity }: { equity: number }) {
  const [pending, start] = useTransition();
  const [state, setState] = useState<ActionResult | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        size="sm"
        disabled={pending}
        onClick={() => start(async () => setState(await resumeCopyingAction()))}
      >
        <Play aria-hidden />
        {pending ? "Resuming…" : "Resume copying"}
      </Button>
      <span className={cn("text-xs", state && !state.ok ? "text-no" : "text-muted-foreground")}>
        {state?.message ??
          `The next target is measured from your equity then (${usd(equity)} now).`}
      </span>
    </div>
  );
}
