/** The Recommended tab's track record: saved forecasts against what happened (src/lib/forward-log.ts). */
import { Signed, StatTile } from "@/components/common";
import { Card } from "@/components/ui/card";
import {
  GRADE_AFTER_DAYS,
  gradeDueAt,
  HORIZON_DAYS,
  MIN_FOR_VERDICT,
  type ForecastLogRow,
  type ForwardSummary,
} from "@/lib/forward-log";
import { pct, usd } from "@/lib/format";

const day = (d: Date) =>
  d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

function verdictLine(s: ForwardSummary): { text: string; tone?: "gain" | "loss" } {
  const over = `Over ${s.independent} separate months`;
  const ups = `up ${s.up} of ${s.graded} times vs. about ${s.expectedUp.toFixed(1)} expected`;
  switch (s.verdict) {
    case "waiting":
      return {
        text: s.nextGradeAt
          ? `Nothing graded yet. The first result comes ${day(s.nextGradeAt)}.`
          : "Nothing graded yet.",
      };
    case "too_early":
      return {
        text: `${s.independent} separate ${s.independent === 1 ? "month" : "months"} graded so far; ${MIN_FOR_VERDICT} are needed before the result means much.`,
      };
    case "on_track":
      return {
        text: `${over}, the forecasts hold up: ${ups}, and the ranges held as often as they should.`,
        tone: "gain",
      };
    case "too_optimistic":
      return {
        text: `${over}, the set was up less often than forecast by more than chance (${ups}). Treat the forecast as too optimistic.`,
        tone: "loss",
      };
    case "too_narrow":
      return {
        text: `${over}, results landed outside the 1-in-10 range more often than chance allows. Real months swing wider than shown.`,
        tone: "loss",
      };
    case "too_cautious":
      return {
        text: `${over}, the set was up more often than forecast by more than chance (${ups}). The forecast is too cautious.`,
        tone: "gain",
      };
  }
}

export function ForwardLog({
  rows,
  summary: s,
}: {
  rows: ForecastLogRow[];
  summary: ForwardSummary;
}) {
  const verdict = verdictLine(s);
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-sm font-semibold">
          Track record: forecasts checked against what happened
        </h2>
        <p className="text-muted-foreground text-xs">
          Once a week the daily run saves this tab&apos;s forecast.{" "}
          {HORIZON_DAYS + GRADE_AFTER_DAYS} days later it checks what those traders&apos; bets
          really made at the weights shown. Unlike the backtest, this can&apos;t be tuned after the
          fact.
        </p>
      </div>

      {s.logged === 0 ? (
        <p className="text-muted-foreground text-sm">
          No forecast saved yet: the next daily run saves the first one.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              label="Forecasts saved"
              value={s.logged}
              hint={`${s.graded} graded${s.nextGradeAt ? ` · next ${day(s.nextGradeAt)}` : ""}`}
            />
            <StatTile
              label="Made, graded forecasts"
              value={s.graded ? usd(s.actualTotal, { sign: true }) : "—"}
              tone={s.graded ? (s.actualTotal >= 0 ? "gain" : "loss") : undefined}
              hint={
                s.graded ? `forecast ${usd(s.forecastTotal, { sign: true })}` : "none graded yet"
              }
            />
            <StatTile
              label="Months up"
              value={s.graded ? `${s.up} of ${s.graded}` : "—"}
              hint={s.graded ? `about ${s.expectedUp.toFixed(1)} expected` : undefined}
            />
            <StatTile
              label="Outside the range"
              value={s.graded ? `${s.below} below · ${s.above} above` : "—"}
              hint={
                s.graded
                  ? `of ${s.graded}; about ${(s.graded / 10).toFixed(1)} each if honest`
                  : "1 in 10 below the bad month, 1 in 10 above the good"
              }
            />
          </div>
          <p
            className={
              verdict.tone === "loss"
                ? "text-loss text-sm"
                : verdict.tone === "gain"
                  ? "text-gain text-sm"
                  : "text-muted-foreground text-sm"
            }
          >
            {verdict.text}
          </p>

          <Card className="gap-0 overflow-x-auto p-0">
            <table className="w-full text-sm tabular-nums">
              <thead className="text-muted-foreground text-xs">
                <tr className="border-b text-left">
                  <th className="px-3 py-2 font-medium">Saved</th>
                  <th className="px-3 py-2 text-right font-medium">Traders</th>
                  <th className="px-3 py-2 text-right font-medium">Forecast, 30 days</th>
                  <th className="px-3 py-2 text-right font-medium">1-in-10 bad … good</th>
                  <th className="px-3 py-2 text-right font-medium">Chance up</th>
                  <th className="px-3 py-2 text-right font-medium">Actual</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 26).map((r) => {
                  const missing = r.results?.filter((x) => x.source === "missing").length ?? 0;
                  const open = r.results?.reduce((a, x) => a + x.open, 0) ?? 0;
                  return (
                    <tr key={r.id} className="border-b last:border-0">
                      <td className="px-3 py-2">{day(r.madeAt)}</td>
                      <td className="px-3 py-2 text-right">{r.picks.length}</td>
                      <td className="px-3 py-2 text-right">
                        {usd(r.expectedProfit, { sign: true })}
                      </td>
                      <td className="text-muted-foreground px-3 py-2 text-right">
                        {usd(r.badMonth, { sign: true })} … {usd(r.goodMonth, { sign: true })}
                      </td>
                      <td className="px-3 py-2 text-right">{pct(r.chanceUp, 0)}</td>
                      <td className="px-3 py-2 text-right">
                        {r.actualProfit != null ? (
                          <span
                            title={`${open} bet${open === 1 ? "" : "s"} still open when graded (marked at the last price)${missing ? `; ${missing} trader${missing === 1 ? "" : "s"} couldn't be fetched (counted as 0)` : ""}`}
                          >
                            <Signed value={r.actualProfit}>
                              {usd(r.actualProfit, { sign: true })}
                            </Signed>
                            {missing > 0 && <span className="text-muted-foreground">*</span>}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">graded {day(gradeDueAt(r))}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </section>
  );
}
