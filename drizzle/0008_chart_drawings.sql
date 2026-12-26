
CREATE TABLE IF NOT EXISTS "chart_drawings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"symbol" text NOT NULL,
	"type" text NOT NULL,
	"points" text NOT NULL,
	"style" text NOT NULL,
	"locked" text DEFAULT 'false' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "chart_drawings_symbol_idx" ON "chart_drawings" ("symbol");
