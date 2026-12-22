import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
} from 'drizzle-orm/pg-core';

import { oauthCredentials } from './oauth-credentials';

export const providers = pgTable(
  'providers',
  {
    id: serial('id').primaryKey(),
    slug: text('slug').notNull().unique(),
    displayName: text('display_name'),
    apiBaseUrl: jsonb('api_base_url'), // String URL or {"chat":"...","messages":"..."}
    apiKey: text('api_key'),
    allowedKeys: jsonb('allowed_keys'), // inference key names; null permits all
    oauthProviderType: text('oauth_provider_type'), // any pi-ai OAuth provider id except 'radius' (see services/oauth/oauth-providers.ts)
    oauthCredentialId: integer('oauth_credential_id').references(() => oauthCredentials.id, {
      onDelete: 'set null',
    }),
    enabled: boolean('enabled').notNull().default(true),
    disableCooldown: boolean('disable_cooldown').notNull().default(false),
    stallCooldown: boolean('stall_cooldown').notNull().default(false),
    allow100PercentUtilization: boolean('allow_100_percent_utilization').notNull().default(false),
    discount: real('discount'),
    // Deprecated. Older releases select this column when loading providers.
    estimateTokens: boolean('estimate_tokens').notNull().default(false),
    useClaudeMasking: boolean('use_claude_masking').notNull().default(false),
    messagesBearerAuth: boolean('messages_bearer_auth').notNull().default(false), // Also send Authorization: Bearer on Messages
    geminiThinkingEnabled: boolean('gemini_thinking_enabled').notNull().default(false),
    cacheKeyInjection: text('cache_key_injection'), // enum: cache/session key injection destination
    responsesExtensions: jsonb('responses_extensions'), // string[] — Responses extensions accepted verbatim
    headers: text('headers'), // JSON or encrypted string — text for encryption compatibility
    extraBody: text('extra_body'), // JSON — not encrypted, text for consistency
    compaction: jsonb('compaction'), // compaction config
    quotaCheckerType: text('quota_checker_type'),
    quotaCheckerId: text('quota_checker_id'),
    quotaCheckerEnabled: boolean('quota_checker_enabled').notNull().default(true),
    quotaCheckerInterval: integer('quota_checker_interval').notNull().default(30),
    quotaCheckerOptions: text('quota_checker_options'), // JSON or encrypted string
    modelAutosyncEnabled: boolean('model_autosync_enabled').notNull().default(false),
    modelAutosyncInterval: integer('model_autosync_interval').notNull().default(60),
    // Deprecated / Unused: Legacy GPU profile settings for removed synthetic energy estimation.
    // Retained in schema for database backwards compatibility without requiring migrations.
    gpuProfile: text('gpu_profile'), // Deprecated / Unused
    gpuRamGb: real('gpu_ram_gb'), // Deprecated / Unused
    gpuBandwidthTbS: real('gpu_bandwidth_tb_s'), // Deprecated / Unused
    gpuFlopsTflop: real('gpu_flops_tflop'), // Deprecated / Unused
    gpuPowerDrawWatts: integer('gpu_power_draw_watts'), // Deprecated / Unused
    adapter: jsonb('adapter'), // string[] — provider-level adapter names
    autoCompat: boolean('auto_compat').notNull().default(false), // Enable pi-ai registry-aware compatibility mapping
    timeoutMs: integer('timeout_ms'), // Per-provider upstream request timeout in ms (NULL = use global default)
    // Per-provider stall detection overrides (NULL = use global setting)
    stallTtfbMs: integer('stall_ttfb_ms'), // TTFB timeout in ms
    stallTtfbBytes: integer('stall_ttfb_bytes'), // TTFB byte threshold
    stallMinBps: integer('stall_min_bps'), // Minimum bytes per second for throughput stall
    stallWindowMs: integer('stall_window_ms'), // Sliding window width in ms for throughput calculation
    stallGracePeriodMs: integer('stall_grace_period_ms'), // Grace period in ms before throughput enforcement
    maxConcurrency: integer('max_concurrency'), // Max concurrent requests for this provider (NULL = no limit)
    piAiProvider: text('pi_ai_provider'), // pi-ai provider name (e.g. 'anthropic', 'openai', 'google')
    piAiQuirks: jsonb('pi_ai_quirks'), // Inline target API compatibility traits
    rawPassthrough: jsonb('raw_passthrough'), // { enabled, base_url, auth }
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (table) => ({
    slugIdx: index('idx_providers_slug').on(table.slug),
  })
);
