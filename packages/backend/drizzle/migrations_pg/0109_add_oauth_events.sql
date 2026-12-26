CREATE TABLE "oauth_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"account_id" text NOT NULL,
	"event" text NOT NULL,
	"created_at" bigint NOT NULL,
	"expires_at" bigint,
	"retry_at" bigint,
	"reason" text
);
--> statement-breakpoint
CREATE INDEX "idx_oauth_events_provider_account" ON "oauth_events" USING btree ("provider","account_id","id");