# MoneyMaker

Find prediction-market traders who win **consistently** (not one lucky bet), then copy them
with fake money first to prove it works.

- **Signals:** Polymarket's public data. Every wallet's trades and P&L are visible there.
  Kalshi hides who made each trade, so Kalshi traders can't be followed.
- **Phase 1 (this repo):** discover → screen → paper-trade → dashboards.
- **Phase 2 (later):** real orders on US-legal venues (Kalshi or Polymarket US), only after
  the paper results hold up.

> Paper trading only. Nothing here guarantees profit. Copy delay, leaders exiting, and price
> differences between venues all eat into returns.

## How traders are found

The app looks for one kind of trader: **consistently profitable, and trading every few
days**, so there is something to copy. The daily job pulls Polymarket's week and month
leaderboards (every category) plus the biggest holders of today's busiest markets, drops
lifetime losers, bots and wallets with under 30 markets, and screens the rest in stages.
Each stage is cheap compared with the next, so the expensive work only sees survivors:

| Stage          | Data                          | Checks (**hard** = must pass)                                                                                                                                                                                                                                        |
| -------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Pace        | one daily-P&L call            | **traded in the last 7 days** (ideally 5); active 3 of the last 4 weeks and 8 of the last 30 days; **profitable over 30 days**; profitable over 90 days; green in ≥ 60% of active weeks; profit ≥ 1.5× worst drawdown                                                |
| 2. The bets    | full position history (90 d)  | ≥ 30 settled bets on 15 events; ROI (shrunk toward 0 for small samples) ≥ 3%; beats the odds it paid (z ≥ 1); **biggest market ≤ 30% of profit**, top 3 ≤ 60%; **not a bot**, **not a market maker**, **holds ≥ 2 h**; ≥ 8 copyable bets in 30 days, mostly copyable |
| 3. Copy replay | recent trades + price history | **makes money when copied 2 minutes late** with slippage and taker fees; **doesn't clearly lose** (copy return + 2 standard errors ≥ 0)                                                                                                                              |

A trader qualifies with every hard check passed and at most **one** soft check missed (the
leeway). The 0–100 score only ranks qualified traders: copy return 30, weekly consistency
25, pace 15, edge 15, recovery 10, diversification 5. Every threshold is in **Settings →
Screening**; each trader's page shows every check, grouped by stage.

**What happens next:**

- Qualified traders appear in **Discover** for 7 days. Follow them, or they are removed:
  all their data is deleted and the wallet is never fetched again.
- **No** removes a trader immediately, the same way (and sells any copies of them).
- Pausing a follow starts a 7-day clock; then the trader is removed the same way, once no
  copy of theirs is still open. Resuming stops the clock.
- Followed and Discover traders are re-measured daily. One who now fails a check shows ⚠ on
  it but is never removed for that: you decide.
- A wallet that fails screening has its downloaded history deleted and is skipped for 14
  days, then may be screened again. It's never shown.
- Auto-removal starts in **report-only** mode (the daily log lists who would go). Switch it
  on in Settings → Screening once the list looks right.

The Traders page has two tabs, **Discover** and **Following**, with sorting (score, copy
return, activity, consistency, expiring soonest) and a pace filter. The last run's funnel
("400 screened → 31 active & consistent → 9 clean → 4 copyable") shows where wallets drop out.

## How copying works (paper)

Copying fast comes first. The server runs the engine itself (`src/instrumentation.ts`):

1. **Real-time feed:** Polymarket's live trade stream delivers a followed trader's trade
   ~25 ms after it happens (the Data API takes ~15 s), so copies land within seconds.
2. **Checks every 15, 30 or 60 s** (Settings → Speed) poll every trader as a safety net,
   re-check trades skipped because the price ran away, settle resolved markets at $1 or $0,
   mark prices, auto-hedge (if on) and snapshot equity.
3. Cash is checked first: with less than the smallest order left, a buy is skipped right away
   ("Not enough cash", no order book is fetched) and re-checked while the trade is fresh, in
   case a sale or settlement brings cash back. Sells are never held up by this.
   Then each trade passes the risk rules (price moved too much? sports game already in play?
   daily loss limit? caps?), then fills against the **live order book** (real slippage), paying the market's
   real taker fee (`shares × rate × p × (1 − p)`, rate 0–7% by category). Pieces of one
   order are combined first, so sizing and the "too small" filter see the whole order.
4. Sells are mirrored proportionally (and any hedge is sold with them).

**Market timing.** Polymarket's listed end date isn't when a market really closes (checked live:
46% of markets closed over an hour before it, and some still trade after it), so it is not used.
Buys into a sports game stop once the game has started (`gameStartTime`): in-play copies returned
less than pre-game ones. Combo bets (one bet on several markets) can't be copied and are skipped.
The same rules apply to the traders' copy replay.

`/api/cron/tick` (cron-job.org, every minute) keeps the free instance awake and starts a tick
in the background if the loop ever stalls (it always replies at once, so cron-job.org never
times out and disables the job). Set `ENGINE_LOOP=off` to rely on cron alone.

On Render the app also pings its own public URL every 4 minutes (`RENDER_EXTERNAL_URL`, set by
Render), so it stays awake even if the cron job stops. That can't wake an instance that is
already asleep; cron does that. Set `KEEPALIVE=off` to turn the self-ping off.

Every decision, including skips, is logged on the **Live** page. Hover or tap a reason for
the full explanation with the exact prices and limits involved.

**Hedging ("cancel out"):** any open copy can be hedged from its position page by buying
the other outcome: _lock in_ (the loss stops growing) or _break even if it flips_. Auto-hedge
can do this when a copy is down a set amount, within a cost cap.

**Access:** visitors can view everything but change nothing. The admin password unlocks
following, hiding ("No"), hedging, settings and resets; every server action re-checks it,
and wrong passwords are rate-limited.

## Architecture (all free)

```
GitHub Actions (daily)  ──► purge → discover → screen → cleanup ──► Supabase Postgres
cron-job.org (1/min)    ──► Render free web service: Next.js dashboards + /api/cron/tick ──┘
```

**Stack:** Next.js 16, TypeScript, Tailwind v4 + shadcn/ui, Drizzle ORM, Zod, Recharts,
Vitest. Locally the app uses an embedded Postgres (PGlite), so no database setup is needed.

## Run it locally

Requires Node 22+.

```bash
npm install
npm run db:migrate                       # creates the local database in .data/
npm run job -- daily --limit 25          # find + screen 25 new wallets
npm run dev                              # http://localhost:3000
```

Other commands:

```bash
npm run job -- follow 0xWALLET           # paper-copy a trader
npm run job -- tick                      # run one copy-engine tick by hand
npm run job -- screen --dry              # dry run on a scratch copy: who would qualify
npm run check                            # typecheck + lint + format + tests
npm run smoke:polymarket                 # live API sanity check
```

> The local database is a single-process file. Stop `npm run dev` before running `npm run job`,
> or the job can't open it.

## Deploy (about 15 minutes, $0)

1. **GitHub:** create a private repo, then push:
   ```bash
   brew install gh && gh auth login
   gh repo create moneymaker --private --source=. --push
   ```
2. **Supabase** (database): create a free project at <https://supabase.com>. Go to
   **Project Settings → Database → Connection string → Session pooler** and copy the URL.
   Use port **5432** (it works over IPv4, which Render and GitHub need).
3. **GitHub secret:** repo → Settings → Secrets and variables → Actions → New secret:
   `DATABASE_URL` = the Supabase URL. Then open **Actions → Daily trader scoring →
   Run workflow** to fill the database (about 15–30 min the first time).
4. **Render** (website): <https://render.com> → **New → Blueprint** → pick the repo. Paste
   `DATABASE_URL` and choose an `ADMIN_PASSWORD`. `CRON_SECRET` is generated for you. Copy
   it from the service's **Environment** tab.
5. **cron-job.org** (heartbeat): create a free account, then a job:
   - URL: `https://<your-app>.onrender.com/api/cron/tick`
   - Request method: **POST** (the endpoint refuses GET)
   - Schedule: every 1 minute
   - Advanced → Headers: `Authorization: Bearer <CRON_SECRET>`

   This runs the copy engine and keeps the free Render instance awake.

6. Open your Render URL → **Settings** → unlock with your password → follow traders.

### Free-tier notes

- Render free: 750 hours per month covers one always-on service. The instance may restart at
  any time; nothing is lost because all state lives in Supabase.
- **If the site keeps falling asleep:** open cron-job.org and check the job is still
  **enabled** (it disables jobs after repeated failures and emails you) and that its history
  shows 200/202 replies. A 401 means the `Authorization` header doesn't match `CRON_SECRET`.
- Supabase free: 500 MB. Only Stage 1 survivors get a history download, failed wallets'
  history is deleted, and removed traders' data with it, which keeps it well under that. It pauses only after 7 days with no activity, which the 1-minute
  tick prevents.
- **Start over** (Settings → Database storage, admin only): empties every data table at once
  (traders, scores, positions, follows, paper trades, signals, markets, job history), frees the space immediately, and resets the paper account to
  its starting balance. Settings and the list of removed traders are kept. It asks you to type "delete everything", runs
  under the engine's lock, and refuses while a daily job is running. There is no undo.
- GitHub Actions: a private repo gets 2,000 free minutes per month; the daily job uses about
  15–30. Scheduled workflows in _public_ repos switch off after 60 days without commits.

## Project layout

```
src/lib/polymarket/   API clients (Data API v2, Gamma, CLOB), validated with Zod
src/lib/scoring/      metrics, staged checks, ranking score (pure)
src/lib/jobs/         discover, rotation, screening, lifecycle (purge), daily (DB + API)
src/lib/copy/         copy engine: decisions, sizing, fill simulator, account, tick
src/app/              pages + /api/cron/tick + /api/health + server actions
drizzle/              SQL migrations (npm run db:generate after editing schema.ts)
tests/                unit + integration tests (in-memory Postgres, mocked APIs)
```

## Data notes (verified against the live API, Nov 2026)

- Polymarket Data API **v1 was retired 2026-11-02**. Everything here uses `/v2`.
- Losing positions that were never redeemed stay under `OPEN/REDEEMABLE`, not `CLOSED`.
  Both lists are fetched, or losses would be hidden.
- The positions endpoint sorts by **largest profit first** by default. Capped fetches must use
  `sort_by=TIMESTAMP`, or only a trader's best bets get counted.
- Gamma `/markets/keyset` returns only open markets unless `closed=true` is passed.
