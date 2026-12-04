DROP TABLE "backtest_runs" CASCADE;--> statement-breakpoint
DROP TABLE "skill_evidence" CASCADE;--> statement-breakpoint
DROP TABLE "hidden_traders" CASCADE;--> statement-breakpoint
DROP TABLE "monthly_selections" CASCADE;--> statement-breakpoint
DROP INDEX "trader_scores_tier_score_index";--> statement-breakpoint
CREATE INDEX "trader_scores_qualified_score_index" ON "trader_scores" USING btree ("qualified","score");--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "tier";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "passed";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "n_resolved";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "n_events";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "win_rate";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "expected_win_rate";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "z_skill";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "roi";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "roi_shrunk";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "total_pnl";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "top_market_share";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "top3_share";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "profitable_months_pct";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "max_drawdown";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "sharpe";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "copy_adj_roi";--> statement-breakpoint
ALTER TABLE "trader_scores" DROP COLUMN "oos_roi";--> statement-breakpoint
ALTER TABLE "traders" DROP COLUMN "first_checked_at";--> statement-breakpoint
ALTER TABLE "traders" DROP COLUMN "holdout_from";--> statement-breakpoint
ALTER TABLE "traders" DROP COLUMN "verified_at";--> statement-breakpoint
ALTER TABLE "traders" DROP COLUMN "last_full_check_at";--> statement-breakpoint
ALTER TABLE "traders" DROP COLUMN "full_check_due";