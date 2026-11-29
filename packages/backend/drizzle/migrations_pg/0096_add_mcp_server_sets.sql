CREATE TABLE "mcp_server_set_members" (
	"id" serial PRIMARY KEY NOT NULL,
	"set_id" integer NOT NULL,
	"server_id" integer NOT NULL,
	"position" integer NOT NULL,
	"prefix" text,
	"tool_allowlist" text
);
--> statement-breakpoint
CREATE TABLE "mcp_server_sets" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "mcp_server_sets_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "mcp_request_usage" ADD COLUMN "set_name" text;--> statement-breakpoint
ALTER TABLE "mcp_server_set_members" ADD CONSTRAINT "mcp_server_set_members_set_id_mcp_server_sets_id_fk" FOREIGN KEY ("set_id") REFERENCES "public"."mcp_server_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_set_members" ADD CONSTRAINT "mcp_server_set_members_server_id_mcp_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."mcp_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_mcp_server_set_members_set_server" ON "mcp_server_set_members" USING btree ("set_id","server_id");--> statement-breakpoint
CREATE INDEX "idx_mcp_request_usage_set_name" ON "mcp_request_usage" USING btree ("set_name");