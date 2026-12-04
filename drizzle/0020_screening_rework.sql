CREATE TABLE "blocked_wallets" (
	"wallet" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"blocked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "blocked_wallets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "follows" ADD COLUMN "unfollowed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trader_scores" ADD COLUMN "qualified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "traders" ADD COLUMN "surfaced_at" timestamp with time zone;--> statement-breakpoint
-- Owner rework 2026-12-03. "No" (hidden) traders become permanently blocked.
INSERT INTO "blocked_wallets" ("wallet", "reason", "blocked_at")
  SELECT "wallet", 'dismissed', "created_at" FROM "hidden_traders"
  ON CONFLICT DO NOTHING;--> statement-breakpoint
-- Paused follows: their 7-day unfollow clock starts now.
UPDATE "follows" SET "unfollowed_at" = now() WHERE "enabled" = false;--> statement-breakpoint
-- Fresh start for screening. Research data of traders you don't follow is deleted, but they
-- are NOT blocked: they were never shown under the new rules, so they can be found again.
-- Scores are all deleted (old shape); followed traders are re-scored by the next daily run.
-- Paper positions, fills and signals are untouched.
DELETE FROM "trader_scores";--> statement-breakpoint
DELETE FROM "trader_positions" p WHERE NOT EXISTS (SELECT 1 FROM "follows" f WHERE f."wallet" = p."wallet");--> statement-breakpoint
DELETE FROM "trader_pnl_daily" p WHERE NOT EXISTS (SELECT 1 FROM "follows" f WHERE f."wallet" = p."wallet");--> statement-breakpoint
DELETE FROM "trader_trades" p WHERE NOT EXISTS (SELECT 1 FROM "follows" f WHERE f."wallet" = p."wallet");--> statement-breakpoint
DELETE FROM "traders" t WHERE NOT EXISTS (SELECT 1 FROM "follows" f WHERE f."wallet" = t."wallet");--> statement-breakpoint
-- Followed traders are re-checked from scratch.
UPDATE "traders" SET "last_checked_at" = NULL, "markets_at_check" = NULL;--> statement-breakpoint
-- Old thresholds (different meanings); the new ones live under "screening".
DELETE FROM "app_settings" WHERE "key" = 'scoring';
