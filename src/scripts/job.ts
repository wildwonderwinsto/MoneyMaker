/**
 * Job CLI.
 *   npm run job -- daily [--limit 400]   # purge → discover → screen → cleanup
 *       [--skip-if-done-today]            # (scheduled backups) exit if a daily run succeeded in the last 12 h
 *   npm run job -- screen --dry [--limit 400]
 *                                         # today's funnel on new wallets, in a throwaway in-memory
 *                                         # database: reads settings and the blocklist, writes nothing
 *   npm run job -- discover               # discovery only (prints the pool size)
 *   npm run job -- forward                # Recommended tab's forward log only: grade what's due,
 *                                         # save this week's forecast (the daily run does both)
 *   npm run job -- follow <wallet>        # follow a trader (paper copy)
 *   npm run job -- tick                   # run one copy-engine tick locally
 */
import { parseArgs } from "node:util";

import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { runTick } from "@/lib/copy/tick";
import { closeDb, getDb, type Db } from "@/lib/db/client";
import { migratePgliteClient } from "@/lib/db/migrate";
import * as schema from "@/lib/db/schema";
import { appSettings, blockedWallets, follows, traderScores, traders } from "@/lib/db/schema";
import { dailyJob } from "@/lib/jobs/daily";
import { DEFAULT_DISCOVER, discoverCandidates } from "@/lib/jobs/discover";
import { runForwardLog } from "@/lib/jobs/forward";
import { DEFAULT_SCORE, funnelLine, screenWallets } from "@/lib/jobs/score";
import { runJob, succeededRecently } from "@/lib/jobs/util";
import { getScoringConfig } from "@/lib/settings";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string" },
    "per-board": { type: "string" },
    dry: { type: "boolean", default: false },
    "skip-if-done-today": { type: "boolean", default: false },
  },
});
const num = (v: string | undefined, fallback: number) => (v === undefined ? fallback : Number(v));

/** The funnel on today's new wallets, in a scratch database (nothing real is written). */
async function dryScreen(real: Db, limit: number, perBoard: number) {
  const cfg = await getScoringConfig(real);
  const client = new PGlite();
  await migratePgliteClient(client);
  const scratch = drizzle({ client, schema, casing: "snake_case" }) as unknown as Db;
  try {
    // The real settings (screening + engine filters) and blocklist, read-only.
    const settings = await real.select().from(appSettings);
    if (settings.length) await scratch.insert(appSettings).values(settings);
    const blocked = await real.select().from(blockedWallets);
    if (blocked.length) await scratch.insert(blockedWallets).values(blocked);
    // Wallets already known in the real database (followed, in Discover, cooling down)
    // count as known in the scratch one too, so the dry run screens only new wallets.
    const known = await real
      .select({ wallet: traders.wallet, lastCheckedAt: traders.lastCheckedAt })
      .from(traders);
    if (known.length) await scratch.insert(traders).values(known);
    const log = (m: string) => console.log(`[screen --dry] ${m}`);
    const discovered = await discoverCandidates(
      scratch,
      cfg,
      { ...DEFAULT_DISCOVER, maxCandidates: limit, perBoard },
      log,
    );
    const knownSet = new Set(known.map((k) => k.wallet));
    const fresh = discovered.ranked.filter((w) => !knownSet.has(w)).slice(0, limit);
    const res = await screenWallets(scratch, cfg, DEFAULT_SCORE, log, {
      keep: [],
      fresh,
      profiles: discovered.profiles,
    });
    const top = await scratch
      .select({
        wallet: traderScores.wallet,
        score: traderScores.score,
        name: traders.name,
      })
      .from(traderScores)
      .leftJoin(traders, eq(traders.wallet, traderScores.wallet));
    console.log(`\nFunnel: ${funnelLine(res.funnel)}`);
    console.log(JSON.stringify(res.funnel, null, 2));
    console.log("\nWould enter Discover:");
    for (const t of top.sort((a, b) => b.score - a.score))
      console.log(`  ${t.score.toFixed(1).padStart(5)}  ${t.wallet}  ${t.name ?? ""}`);
  } finally {
    await client.close();
  }
}

async function main() {
  const command = positionals[0];
  const db = getDb();
  const cfg = await getScoringConfig(db);
  const discoverOpts = {
    ...DEFAULT_DISCOVER,
    maxCandidates: num(values.limit, DEFAULT_DISCOVER.maxCandidates),
    perBoard: num(values["per-board"], DEFAULT_DISCOVER.perBoard),
  };

  switch (command) {
    case "discover":
      await runJob(db, "discover", async (log) => {
        const { profiles, ranked, ...stats } = await discoverCandidates(db, cfg, discoverOpts, log);
        void profiles;
        return { ...stats, ranked: ranked.length };
      });
      break;
    case "screen":
      if (!values.dry) {
        console.error("Only a dry run is supported here: npm run job -- screen --dry");
        process.exitCode = 1;
        break;
      }
      await dryScreen(db, discoverOpts.maxCandidates, discoverOpts.perBoard);
      break;
    case "daily":
      if (values["skip-if-done-today"] && (await succeededRecently(db, "daily"))) {
        console.log("[daily] already succeeded in the last 12 hours; skipping this backup run");
        break;
      }
      await runJob(db, "daily", (log) => dailyJob(db, cfg, { discover: discoverOpts }, log));
      break;
    case "forward":
      // On its own, a failure fails the command (inside the daily run it doesn't).
      await runJob(db, "forward", async (log) => {
        const r = await runForwardLog(db, new Date(), log);
        if ("error" in r) throw new Error(r.error);
        return r;
      });
      break;
    case "follow": {
      const wallet = positionals[1]?.toLowerCase();
      if (!wallet || !/^0x[0-9a-f]{40}$/.test(wallet)) throw new Error("Usage: follow <0x wallet>");
      await db.delete(blockedWallets).where(eq(blockedWallets.wallet, wallet));
      await db
        .insert(follows)
        .values({ wallet })
        .onConflictDoUpdate({ target: follows.wallet, set: { enabled: true, unfollowedAt: null } });
      console.log(`Following ${wallet}`);
      break;
    }
    case "tick":
      console.log(JSON.stringify(await runTick(db), null, 2));
      break;
    default:
      console.error(
        "Usage: npm run job -- <daily|screen --dry|discover|forward|follow|tick> [options]",
      );
      process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
