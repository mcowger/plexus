ALTER TABLE `request_usage` ADD `session_id` text;--> statement-breakpoint
ALTER TABLE `request_usage` ADD `agent_session_id` text;--> statement-breakpoint
ALTER TABLE `request_usage` ADD `tool_names` text;--> statement-breakpoint
CREATE INDEX `idx_request_usage_session_id` ON `request_usage` (`session_id`,`start_time`);