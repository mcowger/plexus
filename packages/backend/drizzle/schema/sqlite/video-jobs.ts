import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const videoJobs = sqliteTable(
  'video_jobs',
  {
    id: text('id').primaryKey(), // video_<uuid>
    requestId: text('request_id').notNull().unique(),
    apiKey: text('api_key'),
    attribution: text('attribution'),
    dialect: text('dialect').notNull(), // 'openrouter' | 'openai'
    incomingAlias: text('incoming_alias').notNull(),
    provider: text('provider').notNull(),
    targetModel: text('target_model').notNull(),
    targetApiType: text('target_api_type').notNull(),
    canonicalModel: text('canonical_model'),
    upstreamJobId: text('upstream_job_id').notNull(),
    upstreamPollUrl: text('upstream_poll_url'),
    status: text('status').notNull(),
    progress: real('progress'),
    outputCount: integer('output_count'),
    error: text('error'), // JSON object
    prompt: text('prompt'),
    durationSeconds: real('duration_seconds'),
    resolution: text('resolution'),
    aspectRatio: text('aspect_ratio'),
    size: text('size'),
    hasAudio: integer('has_audio', { mode: 'boolean' }),
    pricing: text('pricing'), // JSON object
    providerDiscount: real('provider_discount'),
    usageSnapshot: text('usage_snapshot'), // JSON object
    cost: real('cost'),
    costSource: text('cost_source'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    completedAt: integer('completed_at', { mode: 'timestamp_ms' }),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    nextPollAt: integer('next_poll_at', { mode: 'timestamp_ms' }),
    pollFailures: integer('poll_failures').notNull().default(0),
    contentDeletedAt: integer('content_deleted_at', { mode: 'timestamp_ms' }),
  },
  (table) => ({
    statusNextPollIdx: index('idx_video_jobs_status_next_poll').on(table.status, table.nextPollAt),
    apiKeyCreatedIdx: index('idx_video_jobs_api_key_created').on(table.apiKey, table.createdAt),
  })
);
