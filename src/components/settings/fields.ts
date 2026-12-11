/**
 * Settings shown in plain language and natural units. Values are STORED as the engine
 * uses them (fractions, 0–1 prices, seconds, basis points) and SHOWN as %, ¢, minutes…
 * `toDisplay` / `fromDisplay` convert between the two.
 */
export type Unit =
  | "number"
  | "usd"
  | "pct"
  | "cents"
  /** Stored in seconds, shown in minutes. */
  | "minutes"
  /** Stored and shown in minutes. */
  | "min"
  | "seconds"
  | "bps"
  | "hours"
  | "times";
type Values = Record<string, unknown>;

export interface Ctx {
  equity: number;
  /** Equity the take-profit target is measured from (default: equity). */
  takeProfitBase?: number;
}

export type Field =
  | {
      kind: "number";
      name: string;
      label: string;
      help: string;
      unit: Unit;
      step?: number;
      min?: number;
      max?: number;
      showIf?: (v: Values) => boolean;
      example?: (v: Values, ctx: Ctx) => string | null;
    }
  | {
      kind: "boolean";
      name: string;
      label: string;
      help: string;
      showIf?: (v: Values) => boolean;
    }
  | {
      kind: "choice";
      name: string;
      label: string;
      help: string;
      options: Array<{ value: string | number; label: string; help?: string }>;
      showIf?: (v: Values) => boolean;
      example?: (v: Values, ctx: Ctx) => string | null;
    };

export interface Group {
  id: string;
  title: string;
  description: string;
  fields: Field[];
}

export const UNIT_SUFFIX: Record<Unit, string> = {
  number: "",
  usd: "$",
  pct: "%",
  cents: "¢",
  minutes: "min",
  min: "min",
  seconds: "sec",
  bps: "%",
  hours: "h",
  times: "×",
};

const round = (x: number, d = 6) => Math.round(x * 10 ** d) / 10 ** d;

export function toDisplay(unit: Unit, stored: number): number {
  switch (unit) {
    case "pct":
    case "cents":
      return round(stored * 100, 4);
    case "minutes":
      return round(stored / 60, 2);
    case "bps":
      return round(stored / 100, 4);
    default:
      return stored;
  }
}

export function fromDisplay(unit: Unit, shown: number): number {
  switch (unit) {
    case "pct":
    case "cents":
      return round(shown / 100, 8);
    case "minutes":
      return Math.round(shown * 60);
    case "bps":
      return round(shown * 100, 4);
    default:
      return shown;
  }
}

const n = (v: Values, k: string) => Number(v[k]);
const money = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const c = (x: number) => `${round(x * 100, 1)}¢`;
const p = (x: number) => `${round(x * 100, 1)}%`;

export const RISK_GROUPS: Group[] = [
  {
    id: "speed",
    title: "Speed",
    description:
      "Copying fast matters most: the later you copy, the worse your price. The real-time feed copies within seconds; regular checks are the safety net.",
    fields: [
      {
        kind: "boolean",
        name: "realtime",
        label: "Real-time copying",
        help: "Listen to Polymarket's live trade feed and copy followed traders seconds after they trade. Turn off only to rely on the regular checks below.",
      },
      {
        kind: "choice",
        name: "tickIntervalSeconds",
        label: "Check every",
        help: "How often every trader is also checked directly. It catches anything the live feed missed, re-checks skipped trades, settles finished markets and updates prices.",
        options: [
          { value: 15, label: "15 sec" },
          { value: 30, label: "30 sec" },
          { value: 60, label: "1 min" },
        ],
      },
      {
        kind: "boolean",
        name: "retrySkipped",
        label: "Re-check skipped trades",
        help: "If a trade was skipped because the price ran away or nobody was selling, keep checking it (until it's too old) and copy it if the price comes back within your limit.",
      },
    ],
  },
  {
    id: "sizing",
    title: "How much to bet",
    description: "How big each copied trade is. Every limit under Safety still applies on top.",
    fields: [
      {
        kind: "choice",
        name: "sizingMode",
        label: "Sizing",
        help: "",
        options: [
          {
            value: "proportional",
            label: "Match their conviction",
            help: "Bet more when they bet more than usual: a bet twice their usual size gets twice your usual stake.",
          },
          {
            value: "fixed",
            label: "Fixed amount",
            help: "Every copy uses the same dollar amount.",
          },
        ],
        example: (v, ctx) =>
          v.sizingMode === "fixed"
            ? `Every copy: ${money(n(v, "fixedUsd"))} (× the trader's weight).`
            : `Example: a trader bets twice their usual amount → you put ${p(Math.min(2, n(v, "maxConviction")) * n(v, "stakePct") * n(v, "proportionalMultiplier"))} of your ${money(ctx.equity)} = ${money(Math.max(ctx.equity * Math.min(2, n(v, "maxConviction")) * n(v, "stakePct") * n(v, "proportionalMultiplier"), n(v, "minCopyUsd")))}.`,
      },
      {
        kind: "number",
        name: "fixedUsd",
        label: "Amount per copy",
        help: "Dollars put into every copied buy (multiplied by that trader's weight).",
        unit: "usd",
        min: 1,
        step: 1,
        showIf: (v) => v.sizingMode === "fixed",
      },
      {
        kind: "number",
        name: "stakePct",
        label: "Usual bet",
        help: "What you put in when a trader makes a bet of their usual size (their median per market over the last 90 days).",
        unit: "pct",
        min: 0,
        max: 100,
        step: 0.5,
        showIf: (v) => v.sizingMode !== "fixed",
      },
      {
        kind: "number",
        name: "maxConviction",
        label: "Biggest bet",
        help: "A bet much bigger than their usual counts as at most this many usual bets, so one huge bet can't take over your account.",
        unit: "times",
        min: 1,
        max: 20,
        step: 0.5,
        showIf: (v) => v.sizingMode !== "fixed",
      },
      {
        kind: "number",
        name: "proportionalMultiplier",
        label: "Multiplier",
        help: "Scales every copy: 0.5× bets half as much, 2× twice as much.",
        unit: "times",
        min: 0,
        max: 10,
        step: 0.1,
        showIf: (v) => v.sizingMode !== "fixed",
      },
      {
        kind: "number",
        name: "minCopyUsd",
        label: "Smallest copy",
        help: "Copies of bets that are small for the trader still get at least this much.",
        unit: "usd",
        min: 0,
        step: 1,
        showIf: (v) => v.sizingMode !== "fixed",
      },
    ],
  },
  {
    id: "limits",
    title: "Safety limits",
    description: "Caps that protect the account from any one market, trader or bad day.",
    fields: [
      {
        kind: "number",
        name: "maxPositionPct",
        label: "Most in one market",
        help: "Never have more than this share of your money in a single market.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 1,
        example: (v, ctx) =>
          `With ${money(ctx.equity)}: at most ${money(ctx.equity * n(v, "maxPositionPct"))} per market.`,
      },
      {
        kind: "number",
        name: "maxTraderExposurePct",
        label: "Most with one trader",
        help: "Never have more than this share of your money copied from one trader.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 1,
        example: (v, ctx) =>
          `With ${money(ctx.equity)}: at most ${money(ctx.equity * n(v, "maxTraderExposurePct"))} per trader.`,
      },
      {
        kind: "number",
        name: "maxDailyLossPct",
        label: "Daily loss limit",
        help: "Stop opening new positions after losing this much today (UTC). Sells and settlements continue; it resets at midnight UTC.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 1,
      },
      {
        kind: "number",
        name: "takeProfitPct",
        label: "Take profit at",
        help: "Once your paper equity is this far above where it started, sell every open position at the best prices buyers offer (your sell floor still applies; what can't sell stays open). Measured from your starting balance, or from your equity when you last resumed copying. 0 = off.",
        unit: "pct",
        min: 0,
        max: 1000,
        step: 1,
        example: (v, ctx) => {
          const up = n(v, "takeProfitPct");
          if (!(up > 0)) return "Off: nothing is sold automatically.";
          const base = ctx.takeProfitBase ?? ctx.equity;
          const target = base * (1 + up);
          const now = `You're at ${money(ctx.equity)}`;
          return `Starting from ${money(base)}: sells everything when equity reaches ${money(target)}. ${
            ctx.equity >= target
              ? `${now}, already past it: saving this sells everything at the engine's next check.`
              : `${now}, ${money(target - ctx.equity)} to go.`
          }`;
        },
      },
      {
        kind: "choice",
        name: "takeProfitThen",
        label: "After taking profit",
        help: "What the engine does once it has sold everything.",
        options: [
          {
            value: "pause",
            label: "Pause copying",
            help: "Copy no new buys until you press Resume copying on the Paper page. Keeps the profit.",
          },
          {
            value: "continue",
            label: "Keep copying",
            help: "Carry on copying. The next target is measured from your equity right after the sale.",
          },
          {
            value: "rebuy",
            label: "Buy back and keep copying",
            help: "Right after the sale, buy the same shares back (from the same traders, so their sells are still copied) and carry on copying. Books the profit and resets the target; costs the spread and fees both ways. Pays at most the sale price plus your price drift limit, and only with the cash you have; hedges aren't bought back. The next target is measured from your equity after buying back.",
          },
        ],
        showIf: (v) => n(v, "takeProfitPct") > 0,
      },
      {
        kind: "number",
        name: "minOrderUsd",
        label: "Smallest order",
        help: "Skip a copy if, after every limit, it would be smaller than this. With less cash than this, buys are skipped before any other check.",
        unit: "usd",
        min: 0,
        step: 0.5,
      },
      {
        kind: "number",
        name: "maxBuysPerPosition",
        label: "Most buys into one position",
        help: "Copy at most this many of a trader's buys into the same position; later adds are skipped. Stops a burst of quick adds from stacking up one market. 0 = no limit.",
        unit: "number",
        min: 0,
        max: 50,
        step: 1,
        example: (v) =>
          n(v, "maxBuysPerPosition") > 0
            ? `A trader buying the same outcome 4 times gets copied ${Math.min(4, n(v, "maxBuysPerPosition"))} time${Math.min(4, n(v, "maxBuysPerPosition")) === 1 ? "" : "s"}.`
            : "Off: every qualifying add is copied (other limits still apply).",
      },
    ],
  },
  {
    id: "filters",
    title: "Which trades to copy",
    description: "Filters that skip trades unlikely to be worth copying.",
    fields: [
      {
        kind: "number",
        name: "maxPriceDrift",
        label: "Max price move vs. the trader",
        help: "The most extra you'll pay per share compared with what the trader paid. Higher copies more trades but gives away more of the edge.",
        unit: "cents",
        min: 0,
        max: 50,
        step: 0.5,
        example: (v) =>
          `If the trader paid 50¢, you'll pay at most ${c(0.5 + n(v, "maxPriceDrift"))}.`,
      },
      {
        kind: "number",
        name: "maxEntryPrice",
        label: "Highest price to buy at",
        help: "Skip buys above this price: little left to win for the risk of losing it all.",
        unit: "cents",
        min: 0,
        max: 100,
        step: 1,
        example: (v) =>
          `At ${c(n(v, "maxEntryPrice"))} you risk ${c(n(v, "maxEntryPrice"))} to win ${c(1 - n(v, "maxEntryPrice"))} per share.`,
      },
      {
        kind: "number",
        name: "minEntryPrice",
        label: "Lowest price to buy at",
        help: "Skip long shots below this price. They rarely win and their order books are thin.",
        unit: "cents",
        min: 0,
        max: 100,
        step: 0.5,
      },
      {
        kind: "number",
        name: "minLeaderUsd",
        label: "Ignore trader trades under",
        help: "Tiny trades are usually noise. Pieces of one order placed seconds apart are added up first.",
        unit: "usd",
        min: 0,
        step: 1,
      },
      {
        kind: "boolean",
        name: "skipInPlay",
        label: "Skip games already in play",
        help: "Don't copy buys into a sports game once it has started: in-play prices move too fast, and copies of in-play trades returned less than pre-game ones. Applies to the traders' copy check too. Other markets are never skipped for their end date (Polymarket's end date isn't when a market really closes); the price limits protect those.",
      },
      {
        kind: "number",
        name: "maxSignalAgeSeconds",
        label: "Ignore trades older than",
        help: "Don't copy (or keep re-checking) trades older than this, e.g. after downtime.",
        unit: "minutes",
        min: 0.5,
        max: 7 * 24 * 60,
        step: 0.5,
      },
      {
        kind: "boolean",
        name: "copySells",
        label: "Copy the trader's sells",
        help: "When the trader sells part of a position, sell the same share of yours. Off = hold until the market settles.",
      },
      {
        kind: "number",
        name: "sellFloorPct",
        label: "Lowest sell price vs. the trader",
        help: "When copying a sell, don't sell for more than this much below the trader's price. A big sell often wipes out the buyers, leaving only much lower bids. Shares that can't sell above the floor stay open. When there is no trader price (hiding a trader, or a trader merging Yes + No shares) it's measured from the market midpoint. 0 = always sell at whatever buyers offer.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 5,
        showIf: (v) => v.copySells !== false,
        example: (v) =>
          n(v, "sellFloorPct") > 0
            ? `If the trader sells at 40¢, you sell only to buyers paying at least ${c(0.4 * (1 - n(v, "sellFloorPct")))}.`
            : "Off: sells always go through at the best bids available.",
      },
    ],
  },
  {
    id: "hedging",
    title: "Hedging (cancel out losses)",
    description:
      "In a Yes/No market exactly one side pays $1. Buying the other side of a losing copy can lock in the result or make a flip cost nothing. You can also hedge by hand from any open position.",
    fields: [
      {
        kind: "choice",
        name: "autoHedge",
        label: "Automatic hedging",
        help: "",
        options: [
          { value: "off", label: "Off", help: "Never hedge automatically." },
          {
            value: "lock",
            label: "Lock in",
            help: "Buy as many of the other side as you hold. The loss stops growing (it also can't recover).",
          },
          {
            value: "breakeven",
            label: "Break even",
            help: "Buy enough of the other side that you lose nothing if the market flips. Costs more.",
          },
        ],
      },
      {
        kind: "number",
        name: "hedgeTriggerLossPct",
        label: "Hedge when a copy is down",
        help: "Hedge a copied position once it has lost this share of what it cost.",
        unit: "pct",
        min: 5,
        max: 100,
        step: 5,
        showIf: (v) => v.autoHedge !== "off",
      },
      {
        kind: "number",
        name: "hedgeMaxCostPct",
        label: "Most to spend on one hedge",
        help: "Skip the hedge if it would cost more than this share of your money.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 1,
        showIf: (v) => v.autoHedge !== "off",
        example: (v, ctx) =>
          `With ${money(ctx.equity)}: at most ${money(ctx.equity * n(v, "hedgeMaxCostPct"))} per hedge.`,
      },
      {
        kind: "number",
        name: "hedgeMaxPrice",
        label: "Highest price for the other side",
        help: "Don't hedge when the other side costs more than this: the hedge would cost nearly as much as it protects.",
        unit: "cents",
        min: 5,
        max: 99,
        step: 1,
        showIf: (v) => v.autoHedge !== "off",
      },
    ],
  },
  {
    id: "simulation",
    title: "Simulation",
    description: "Makes paper results more realistic.",
    fields: [
      {
        kind: "number",
        name: "takerFeeBps",
        label: "Extra trading fee",
        help: "Added on top of Polymarket's own taker fee, which every simulated fill already pays (rate × price × (1 − price) per share; the rate depends on the market's category). Leave at 0 unless you want a safety margin.",
        unit: "bps",
        min: 0,
        max: 10,
        step: 0.05,
      },
    ],
  },
];

const days = (name: string, label: string, help: string, min = 1, max?: number): Field => ({
  kind: "number",
  name,
  label,
  help,
  unit: "number",
  min,
  ...(max !== undefined && { max }),
  step: 1,
});

/**
 * Screening thresholds (owner rework, 2026-12-03). A trader qualifies when every hard check
 * passes and at most "Soft misses allowed" soft checks miss; the help says which is which.
 */
export const SCORING_GROUPS: Group[] = [
  {
    id: "lifecycle",
    title: "Discover and removal",
    description:
      "How long traders wait for you, and what happens to the ones you don't follow. Removed traders' data is deleted and they're never suggested again.",
    fields: [
      days(
        "discoverDays",
        "Days in Discover",
        "A qualified trader stays in Discover this long. Not followed by then: removed for good.",
        1,
        60,
      ),
      days(
        "unfollowedDays",
        "Days after unfollowing",
        "A paused trader is removed for good after this long (once their open copies have closed).",
        1,
        60,
      ),
      days(
        "failCooldownDays",
        "Re-check failed wallets after (days)",
        "A wallet that failed screening was never shown, so it isn't blocked: it is screened again after this long.",
        1,
        180,
      ),
      {
        kind: "choice",
        name: "purgeMode",
        label: "Automatic removal",
        help: "The daily run's removal of expired and long-unfollowed traders. Your “No” button always works right away.",
        options: [
          {
            value: "report",
            label: "Report only",
            help: "Log who would be removed; remove nobody.",
          },
          { value: "on", label: "On", help: "Delete their data and block them for good." },
          { value: "off", label: "Off", help: "Never remove anyone automatically." },
        ],
      },
      {
        kind: "number",
        name: "maxSoftMisses",
        label: "Soft misses allowed",
        help: "Soft checks a trader may miss and still qualify (the leeway). Hard checks always have to pass.",
        unit: "number",
        min: 0,
        max: 5,
        step: 1,
      },
    ],
  },
  {
    id: "pace",
    title: "Trades often",
    description:
      "Stage 1: from their day-by-day trade counts. Traders who go quiet for weeks are out.",
    fields: [
      {
        kind: "number",
        name: "maxDaysSinceTrade",
        label: "Traded within (days, soft)",
        help: "Soft check: their last trade is at most this many days old.",
        unit: "number",
        min: 0.5,
        max: 60,
        step: 0.5,
      },
      {
        kind: "number",
        name: "hardMaxDaysSinceTrade",
        label: "Traded within (days, hard)",
        help: "Hard check: no trade for longer than this disqualifies.",
        unit: "number",
        min: 1,
        max: 90,
        step: 1,
      },
      days(
        "minActiveWeeks4",
        "Active weeks (of the last 4)",
        "Soft check: weeks with at least one trade.",
        0,
        4,
      ),
      days(
        "minActiveDays30",
        "Active days (of the last 30)",
        "Soft check: days with at least one trade.",
        0,
        30,
      ),
      {
        kind: "number",
        name: "minCopyableBuys30d",
        label: "Copyable new bets (last 30 days)",
        help: "Soft check (Stage 2): new bets the copy engine would actually copy (size, price band, not combos, not in-play).",
        unit: "number",
        min: 0,
        step: 1,
      },
      {
        kind: "number",
        name: "minCopyableShare",
        label: "Copyable share of new bets",
        help: "Soft check (Stage 2): traders who mostly bet what the engine skips aren't worth following.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 5,
      },
    ],
  },
  {
    id: "consistency",
    title: "Makes money over time",
    description: "Stage 1: from their daily profit series. Recent and steady beats one big month.",
    fields: [
      days(
        "windowDays",
        "Look-back window (days)",
        "The window for the long-range profit, drawdown and all of Stage 2's numbers. The 30-day profit is a hard check; this window's profit is soft.",
        30,
        365,
      ),
      {
        kind: "number",
        name: "minRecoveryFactor",
        label: "Profit vs. worst drawdown",
        help: "Soft check: profit over the window must be at least this many times their worst drop inside it.",
        unit: "times",
        min: 0,
        step: 0.1,
      },
    ],
  },
  {
    id: "bets",
    title: "Real edge, not luck",
    description: "Stage 2: from their positions over the look-back window.",
    fields: [
      {
        kind: "number",
        name: "minMarketsTraded",
        label: "Markets traded (lifetime)",
        help: "Discovery skips wallets with fewer lifetime markets before looking closer.",
        unit: "number",
        min: 1,
        step: 5,
      },
      {
        kind: "number",
        name: "minResolved",
        label: "Settled bets",
        help: "Hard check, with the events below: enough settled bets in the window to judge. Accounts with fewer can't qualify.",
        unit: "number",
        min: 1,
        step: 5,
      },
      {
        kind: "number",
        name: "minEvents",
        label: "Different events",
        help: "So 30 bets on one election don't count as 30 samples.",
        unit: "number",
        min: 1,
        step: 1,
      },
      {
        kind: "number",
        name: "minRoiShrunk",
        label: "Return on money risked",
        help: "Soft check: profit ÷ money put in, scaled down for small samples.",
        unit: "pct",
        step: 1,
      },
      {
        kind: "number",
        name: "minWinRate",
        label: "Win rate",
        help: "Hard check: share of settled bets that won over the window (entry prices inside the edge-test band). Below this disqualifies.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 1,
      },
      {
        kind: "number",
        name: "minProfitableBetsPct",
        label: "Profitable bets",
        help: "Hard check: share of their finished bets over the window that made money (sold at a profit or won). Below this disqualifies.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 5,
      },
      {
        kind: "number",
        name: "roiShrinkK",
        label: "Small-sample scaling",
        help: "Return × bets ÷ (bets + this). Higher = more skeptical of few bets.",
        unit: "number",
        min: 0,
        max: 1000,
        step: 5,
      },
      {
        kind: "number",
        name: "minZSkill",
        label: "Edge over prices (z)",
        help: "Soft check: wins more often than their entry prices predicted. 1 ≈ a modest, real-looking edge; 95¢ favourite-grinders score ~0.",
        unit: "number",
        min: -3,
        max: 10,
        step: 0.1,
      },
      {
        kind: "number",
        name: "minEntryPrice",
        label: "Edge test: lowest entry price",
        help: "Bets below this are near-certain losers and left out of the edge test.",
        unit: "cents",
        min: 0,
        max: 100,
        step: 1,
      },
      {
        kind: "number",
        name: "maxEntryPrice",
        label: "Edge test: highest entry price",
        help: "Bets above this are near-certain winners and left out of the edge test.",
        unit: "cents",
        min: 0,
        max: 100,
        step: 1,
      },
      {
        kind: "number",
        name: "maxTopMarketShare",
        label: "Biggest single win (hard)",
        help: "Hard check: their best market's share of all profits. One lucky market isn't skill.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 1,
      },
      {
        kind: "number",
        name: "maxTop3Share",
        label: "Top 3 wins",
        help: "Soft check: their best three markets' share of all profits.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 1,
      },
      {
        kind: "number",
        name: "maxTradesPerDay",
        label: "Max trades per day (hard)",
        help: "More than this, lifetime or over the last 30 days, looks like a bot you can't keep up with.",
        unit: "number",
        step: 10,
      },
      {
        kind: "number",
        name: "maxBothSidesRatio",
        label: "Buys both sides in (hard)",
        help: "Market makers buy Yes and No in the same market; they aren't betting on outcomes.",
        unit: "pct",
        min: 0,
        max: 100,
        step: 1,
      },
      {
        kind: "number",
        name: "minMedianHoldHours",
        label: "Typical holding time (hard)",
        help: "Traders who flip positions within minutes are too fast to copy.",
        unit: "hours",
        min: 0,
        step: 0.5,
      },
    ],
  },
  {
    id: "copyable",
    title: "Still profitable when copied",
    description:
      "Stage 3: their recent buys replayed as if you copied them later, at a slightly worse price, after Polymarket's taker fee. Both checks are hard.",
    fields: [
      {
        kind: "number",
        name: "copyDelaySeconds",
        label: "Copy delay to test",
        help: "Their trades are replayed as if you bought this much later.",
        unit: "seconds",
        min: 0,
        step: 10,
      },
      {
        kind: "number",
        name: "copySlippage",
        label: "Extra price paid",
        help: "Added to the delayed price to account for crossing the spread.",
        unit: "cents",
        min: 0,
        max: 10,
        step: 0.5,
      },
      days(
        "copyLookbackDays",
        "Replay window (days)",
        "How far back their buys are replayed.",
        14,
        180,
      ),
      {
        kind: "number",
        name: "minCopyReplays",
        label: "Trades to replay (minimum)",
        help: "Fewer replayable trades than this isn't enough evidence, and the copy check can't pass.",
        unit: "number",
        min: 1,
        step: 1,
      },
      {
        kind: "number",
        name: "copyLossZ",
        label: "Clear-loss margin",
        help: "Disqualified when the copy return plus this many standard errors is still below 0 (copying clearly loses).",
        unit: "number",
        min: 0,
        max: 4,
        step: 0.1,
      },
    ],
  },
];

/** The message under a field whose value the schema rejected. */
export function humanIssue(message: string, field: Field | undefined, shown?: number): string {
  if (!field || field.kind !== "number") return message;
  // Inside the field's range the range isn't the problem (e.g. min above max, a cap of 0):
  // show the schema's own reason instead of a range the value already satisfies.
  const inRange =
    shown !== undefined &&
    Number.isFinite(shown) &&
    (field.min === undefined || shown >= field.min) &&
    (field.max === undefined || shown <= field.max);
  if (inRange) return message;
  const unit = UNIT_SUFFIX[field.unit];
  const show = (x: number) => (unit === "$" ? `$${x}` : `${x}${unit ? ` ${unit}` : ""}`);
  if (field.min !== undefined && field.max !== undefined)
    return `Use ${show(field.min)} to ${show(field.max)}`;
  if (field.min !== undefined) return `Use at least ${show(field.min)}`;
  if (field.max !== undefined) return `Use at most ${show(field.max)}`;
  return message;
}

/**
 * A follow's sizing weight as typed in its box: null (no change) when blank, not a number
 * or outside 0–5. A blank box used to become `Number("")` = 0×, silently pausing copies.
 */
export function parseWeight(raw: string): number | null {
  if (raw.trim() === "") return null;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 && v <= 5 ? v : null;
}
