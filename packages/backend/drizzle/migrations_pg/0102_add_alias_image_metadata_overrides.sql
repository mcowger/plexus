ALTER TABLE "alias_metadata_overrides" ADD COLUMN "image_supported_parameters" jsonb;--> statement-breakpoint
ALTER TABLE "alias_metadata_overrides" ADD COLUMN "image_supports_streaming" boolean;