ALTER TABLE "price_alerts" ADD COLUMN IF NOT EXISTS "repeat_mode" text DEFAULT 'once' NOT NULL;--> statement-breakpoint
ALTER TABLE "price_alerts" ADD COLUMN IF NOT EXISTS "cooldown_seconds" integer DEFAULT 60 NOT NULL;--> statement-breakpoint
ALTER TABLE "price_alerts" ADD COLUMN IF NOT EXISTS "last_triggered_at" timestamp;
