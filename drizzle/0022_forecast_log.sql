CREATE TABLE "forecast_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"made_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"equity" double precision NOT NULL,
	"expected_profit" double precision NOT NULL,
	"profit_sd" double precision NOT NULL,
	"chance_up" double precision NOT NULL,
	"bad_month" double precision NOT NULL,
	"good_month" double precision NOT NULL,
	"picks" jsonb NOT NULL,
	"model" jsonb NOT NULL,
	"copy_filter" jsonb NOT NULL,
	"graded_at" timestamp with time zone,
	"actual_profit" double precision,
	"results" jsonb
);
--> statement-breakpoint
ALTER TABLE "forecast_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "forecast_log_made_at_index" ON "forecast_log" USING btree ("made_at");