CREATE TABLE `oauth_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`provider` text NOT NULL,
	`account_id` text NOT NULL,
	`event` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer,
	`retry_at` integer,
	`reason` text
);
--> statement-breakpoint
CREATE INDEX `idx_oauth_events_provider_account` ON `oauth_events` (`provider`,`account_id`,`id`);