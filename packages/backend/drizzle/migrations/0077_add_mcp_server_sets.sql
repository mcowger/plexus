CREATE TABLE `mcp_server_set_members` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`set_id` integer NOT NULL,
	`server_id` integer NOT NULL,
	`position` integer NOT NULL,
	`prefix` text,
	`tool_allowlist` text,
	FOREIGN KEY (`set_id`) REFERENCES `mcp_server_sets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`server_id`) REFERENCES `mcp_servers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_mcp_server_set_members_set_server` ON `mcp_server_set_members` (`set_id`,`server_id`);--> statement-breakpoint
CREATE TABLE `mcp_server_sets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_server_sets_name_unique` ON `mcp_server_sets` (`name`);--> statement-breakpoint
ALTER TABLE `mcp_request_usage` ADD `set_name` text;--> statement-breakpoint
CREATE INDEX `idx_mcp_request_usage_set_name` ON `mcp_request_usage` (`set_name`);