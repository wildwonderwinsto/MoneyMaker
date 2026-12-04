# MoneyMaker trader pipeline rework: implementation plan

Goal: surface **consistently profitable, actively trading, copyable** Polymarket traders fast.
Show them in a **Discover** list for 7 days. Follow them, or they get purged and never come back.

Owner decisions (2026-12-03):

- Drop the forward holdout, Candidates, and the 180-day skill test. Vet traders at discovery.
  The paper account (Follow) is the forward test.
- Traders page has two tabs only: **Discover** and **Following**. Retire Proven, Elite,
  Verified, Candidates, Watchlist, Rejected, Everyone, and Hidden.
- Pace target: trades every few days, active most weeks, a few copyable trades a week. Allow
  some leeway.
- Re-examine every check and the 0–100 score from scratch. Assume none of them is right.

---

## 0. Why nobody passes today (verified in code)

1. **The `skill` check can't be passed in practice.** `eBenjaminiHochbergThreshold`
   ([stats.ts:45](../src/lib/scoring/stats.ts)) needs `eSkill ≥ m / q`, where m is the number
   of traders tested in 30 days and q = 0.1. That is 10× the tested count, so 200 with only 20
   tested. A trader with a real 5-point edge on ~50¢ bets gains ~0.005 log-evidence per event.
   Reaching e = 200 takes about 1,000 events placed after discovery, and averaging over 4
   edges makes it worse. Few or no traders ever get there.
2. **`holdout_sample`** needs 50 resolved bets placed after the trader was first checked.
   That alone takes weeks to months.
3. **`copy_roi`** uses mean − 1.28·SE > 0 on stake-weighted binary returns. With an effective
   sample of ~15 bets the SE is ~0.25, so the mean copy return must be above about +30% to
   pass. That is a second near-blocker.
4. Other checks use mismatched windows. `months` and `profitable_months` use the whole
   history, `recent` uses 60 days, and `active` allows 14 days. `recent` falls back to the
   sign of P&L when a trader has fewer than 5 closed bets.
5. The composite score clusters. About 7.5 of its points (1 − topShare) are nearly the same
   for everyone who passes, and the cautious copy return is usually ≤ 0, so it scores 0. The
   Elite bar of 70 is close to unreachable.

Nothing measures **how often** someone trades. The only cadence-related checks are a bot
ceiling and "last trade ≤ 14 days".

---

## 1. New funnel: cheap stages first

Every stage rejects early, so later stages spend API calls only on survivors. All thresholds
go in `ScoringConfig` (Settings page), with the defaults below.

### Stage 0: discovery pre-filter (existing `/v2/user-stats` call)

- Pool: **week + month** leaderboards × categories, plus top holders of active markets.
  **Drop the `all` time period.** It mostly adds dormant whales.
- Skip **blocked** wallets (§3) and wallets in **cooldown** (§3) _before_ calling user-stats.
- Keep: markets traded ≥ 30, lifetime trades/day ≤ 200, lifetime realized P&L > 0.
- Rank survivors by `discoveryScore`, but weight week/month presence. No change needed beyond
  dropping `all`.

### Stage 1: pace and consistency (one `/v2/user-pnl` call, daily points with `trade_count`)

Compute from the daily series. Store the results on `traders` so the card can show them.

| Metric                                                     | Rule (default)               | Hard/soft             |
| ---------------------------------------------------------- | ---------------------------- | --------------------- |
| `daysSinceTrade` (last day trade_count rose)               | ≤ 5                          | hard if > 7, soft 5–7 |
| `activeWeeks4` (of the last 4 weeks, weeks with ≥ 1 trade) | ≥ 3                          | soft                  |
| `activeDays30` (days with a trade in the last 30)          | ≥ 8                          | soft                  |
| `pnl30d` (change in cumulative P&L)                        | > 0                          | hard                  |
| `pnl90d`                                                   | > 0                          | soft                  |
| `profitableWeeksPct` (last 12 weeks, active weeks only)    | ≥ 60%, with ≥ 6 active weeks | soft                  |
| `recovery90d` (90d net ÷ worst 90d drawdown)               | ≥ 1.5                        | soft                  |

Only Stage 1 survivors get a full positions backfill.

### Stage 2: positions (existing backfill, metrics on a **90-day window**)

| Metric                                                                                                         | Rule                   | Hard/soft                              |
| -------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------- |
| resolved bets (90d) / distinct events                                                                          | ≥ 30 / ≥ 15            | soft                                   |
| `roiShrunk` (90d closed, k = 30)                                                                               | ≥ 3%                   | soft                                   |
| `zSkill` (90d resolved, entry price band)                                                                      | ≥ 1.0                  | soft (in-sample, so it counts lightly) |
| top single market share / top 3 share (90d)                                                                    | ≤ 30% / ≤ 60%          | top1 hard, top3 soft                   |
| bot (lifetime and last 30d), both sides ≤ 30%, median hold ≥ 2h                                                | unchanged              | hard                                   |
| `copyableBuys30d`: new positions in 30d inside the engine's price band, ≥ minLeaderUsd, not combo, not in-play | ≥ 8                    | soft                                   |
| `copyableShare30d`: copyable ÷ all new positions in 30d                                                        | ≥ 50%                  | soft                                   |
| `medianDaysToResolve` (entry → resolution, 90d)                                                                | display and score only | none                                   |

### Stage 3: copy replay (existing `buildReplays`)

- Lookback **60d** (was 90). At least **20** replays (was 25).
- **Pass:** stake-weighted mean copy ROI > 0 **and** mean + 2·SE ≥ 0 (existing `copy_loss`).
  **Hard.**
- Remove mean − 1.28·SE as a gate. Use the shrunk mean in the score instead.
- Replay every Stage 2 survivor. The funnel should leave far fewer than the 60 slots. If more
  survive, replay in order of Stage 1+2 score.

### Verdict

- **Qualified** = every hard check passes **and at most 1 soft check misses**. This is the
  "leeway". The card flags the miss with ⚠.
- Otherwise the trader is **not qualified**. Delete their data now and put them in cooldown
  (§3). Don't show them anywhere.

### Remove entirely

`skill` (e-BH), `holdout_sample`, `no_edge`, `candidate_age`, `months`, `profitable_months`,
`recent` (oos), the Proven/Elite logic, `lightCheck`, the running `skill_evidence`,
`withRunningEvidence`, `recentTestedEValues`, `stampVerified`, `provenStatus`,
`sinceVerified*`, the Monte Carlo p-value (display only), and the config fields `minEdge`,
`maxCandidateDays`, `fdrQ`, `eliteScore`, `provenMinDays`, `provenMinCopies`, `oosDays`,
`minOosRoi`, `minMonths`, `minProfitableMonthsPct`, and `copyRoiZ`.

---

## 2. New 0–100 score (ranking only, never a gate)

| Part               | Points | Formula                                                                          |
| ------------------ | ------ | -------------------------------------------------------------------------------- |
| Copy return        | 30     | `clamp(shrunkCopyRoi / 0.15)`, where `shrunkCopyRoi = mean · nEff / (nEff + 10)` |
| Weekly consistency | 25     | `(profWeeks + 2) / (activeWeeks + 4)` (shrunk toward 50%)                        |
| Pace               | 15     | `clamp(copyableBuys30d / 30)` × recency factor (1 at ≤ 2d, 0.5 at 5d, 0 at 7d)   |
| Edge               | 15     | `clamp(zSkill90d / 3)`                                                           |
| Recovery           | 10     | existing `recoveryPart(recovery90d)`                                             |
| Diversification    | 5      | `1 − top3Share90d`                                                               |

Write a unit test that pins example traders to expected scores. Check that qualified traders'
scores actually spread out, not bunch together.

---

## 3. Lifecycle, purge, and blocklist

### Tables

- **`blocked_wallets`**: rename and extend `hidden_traders` to `(wallet PK, reason, blocked_at)`.
  `reason` is one of `'dismissed' | 'expired' | 'unfollowed'`. Permanent. ~60 bytes a row.
- **Cooldown** for wallets that failed checks: keep a slim `traders` row with
  `wallet, last_checked_at, markets_at_check`. Null out or delete everything else. Re-check
  only after **14 days**, or earlier once `marketsTraded − marketsAtCheck ≥ 30` (existing
  early-return rule). These are **not blocked**: they were never shown, so they never got
  their 7 days.
- `traders` gains `surfaced_at` (first time Qualified, which starts the 7-day clock) and the
  Stage 1 fields. `follows` gains `unfollowed_at`.

### State machine

```
new wallet ── fails ──► cooldown (data deleted, re-check ≥ 14d)
    │
    └─ qualifies ──► DISCOVER (surfaced_at = now, 7-day clock)
                        │  re-checked daily; metrics update; a failing re-check shows ⚠ but
                        │  does NOT remove them early (they keep their 7 days)
                        ├─ Follow ─────────► FOLLOWING
                        ├─ "No" (dismiss) ─► PURGE + block('dismissed')   [immediate]
                        └─ 7 days pass ────► PURGE + block('expired')

FOLLOWING ── unfollow (pause) ─► unfollowed_at = now
                                   └─ 7 days AND no open paper_positions from them
                                        ─► PURGE + block('unfollowed')
          ── re-follow within 7d ─► unfollowed_at = null
```

### PURGE(wallet)

Delete from `traders`, `trader_positions`, `trader_pnl_daily`, `trader_trades`,
`trader_scores`, `cursors`, and the `follows` row. Then insert into `blocked_wallets`. Then run
the existing orphan-market cleanup.

**Never touch** `paper_positions`, `paper_fills`, or `signals`. Paper P&L history and the
balance invariant must stay intact. A purged wallet's paper rows keep showing. The trader page
for a purged wallet shows a "Removed: no longer tracked" state instead of a 404.

### Enforce the blocklist at every entry point

- `discover.ts`: filter it out before user-stats (replaces the `hiddenTraders` filter).
- `rotation.ts`: never pick a blocked wallet. Delete the 30-day "returning rejected" path and
  the holdout reset.
- `daily.ts`: the `followed` upsert and `recordedWallets` must never re-insert blocked
  wallets.
- `backtest.ts`: deleted (decision A).
- Manual "Follow any wallet" form: remove the wallet from `blocked_wallets` (explicit owner
  override, as `setFollowAction` does with hidden today).

### Daily job order (new `daily.ts`)

1. **Purge pass**: expired Discover traders, then unfollowed traders past 7 days with no open
   copies.
2. Discovery (Stage 0).
3. Rotation: followed traders (budget), then every Discover trader (≤ 7 days, so the set stays
   small), then new or cooled-down wallets in the remaining slots.
4. Stage 1 → Stage 2 (backfill survivors only) → Stage 3 → verdict → write scores and set
   `surfaced_at`.
5. Delete the data of failed wallets (slim cooldown row only). Clean up orphans.
6. Write a **funnel report** to `job_runs.stats`: wallets entering each stage, and how many
   fail each check. Show it on the Discover tab as one line, for example "Today: 2,140
   screened → 410 active → 95 consistent → 31 clean → 6 copyable".

### One-time migration

- `hidden_traders` rows → `blocked_wallets` (reason `'dismissed'`).
- Every non-followed trader: delete their data. **Don't block them.** They were never shown
  under the new rules, so they become rediscoverable.
- Drop `skill_evidence`, plus the columns `holdout_from`, `verified_at`, `full_check_due`, and
  `last_full_check_at`.
- Followed traders keep everything.

### Safety switch

Add the setting `purgeMode: 'off' | 'report' | 'on'`, default `'report'` for the first
deploy. In `'report'` mode the job logs what it _would_ purge and block. Switch to `'on'`
after one clean run.

---

## 4. UI

### Traders page (`src/app/traders/page.tsx`)

- Two tabs, **Discover (n)** and **Following (n)**, as simple segmented tabs. Delete the
  `TierTabs` dropdown and `src/lib/tiers.ts` tier list.
- Filter bar: Category (existing chips) · Sort (Best score · Copy return · Most active · Most
  consistent · Expiring soonest · Newest) · Pace (Any · Several/week · Daily+). Keep the
  state in URL params.
- Discover empty state: show the funnel line, so "0 qualified" says which stage killed
  everyone.

### Trader card (`trader-card.tsx`)

- Score (0–100). Pace ("~4 trades/wk · last 6h ago"). Consistency ("9/12 weeks green · top
  win 11%"). Copy return after delay and fees ("+8.2% on 34 replays"). 30d P&L. Typical
  resolve time.
- Discover only: an **"Expires in 5d"** badge, plus **Follow** and **No** buttons.
- Following only: live paper P&L from this trader, plus ⚠ chips for checks they now fail.
  There is no auto-unfollow (decision C).
- Remove "No settled bets since picked yet" and the other holdout wording.

### Trader detail page

Show the check list grouped by stage, with ✓/⚠/✗ and the value next to the threshold. Remove
the Proven, holdout, and e-value sections.

### Settings

Regenerate `components/settings/fields.ts` from the new `ScoringConfig`. Add `purgeMode` and
the 7-day window (`discoverDays`, default 7).

---

## 5. Build order (one PR or commit each, `npm run check` green after each)

1. **Metrics**: Stage 1 pace and weekly metrics from user-pnl (pure functions plus tests),
   90-day windowing of Stage 2 metrics, `copyableBuys30d` and share. No behavior change yet.
2. **Checks, verdict, and score**: new `buildChecks`, hard/soft with 1-miss leeway, new
   `compositeScore`, new config schema. Update `tests/` (expect many score/tier tests to be
   rewritten or deleted).
3. **Funnel in `score.ts`**: staged evaluation (Stage 1 before backfill), replay all
   survivors, funnel report. Add a dry-run job, `npm run job -- screen --dry`, that runs the
   funnel on today's discovery and prints the report without writing anything. **Run it
   against production and show the owner the pass counts before step 4.**
4. **Lifecycle**: migration, `blocked_wallets`, `surfaced_at`, `unfollowed_at`, purge pass
   behind `purgeMode`, blocklist enforcement at every entry point, removal of
   rotation/lightCheck/evidence.
5. **UI**: tabs, filters, sort, cards, detail page, settings.
6. Delete dead code: tiers, Proven, holdout, e-BH, lightCheck, the monthly backtest
   (decision A), and the related tests.

---

## Decided (owner, 2026-12-03)

- **A. Retire the monthly backtest.** Delete `src/app/backtest/`, `src/lib/jobs/backtest.ts`,
  `src/lib/scoring/backtest.ts`, `recordMonthlySelections`, `recordedWallets`, the backtest
  step in `daily.ts`, the nav link, and their tests. Drop the `monthly_selections` table and
  the backtest results storage in the migration. The paper account is the real test.
- **B. A Discover trader whose re-check fails stays visible with ⚠ until day 7.** Then they
  are purged and blocked like any other expiry. Only "No" removes them early.
- **C. A followed trader who goes bad gets warning chips only.** No auto-pause or
  auto-unfollow. The owner decides.
