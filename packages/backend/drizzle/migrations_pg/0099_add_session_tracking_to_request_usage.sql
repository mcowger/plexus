ALTER TABLE "request_usage" ADD COLUMN "session_id" text;--> statement-breakpoint
ALTER TABLE "request_usage" ADD COLUMN "agent_session_id" text;--> statement-breakpoint
ALTER TABLE "request_usage" ADD COLUMN "tool_names" text;--> statement-breakpoint
CREATE INDEX "idx_request_usage_session_id" ON "request_usage" USING btree ("session_id","start_time");