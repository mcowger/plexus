import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import { oauthCredentials } from './oauth-credentials';

export const providers = sqliteTable(
  'providers',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    slug: text('slug').notNull().unique(),
    displayName: text('display_name'),
    apiBaseUrl: text('api_base_url'), // JSON: string URL or {"chat":"...","messages":"..."}
    apiKey: text('api_key'),
    allowedKeys: text('allowed_keys'), // JSON: inference key names; null permits all
    oauthProviderType: text('oauth_provider_type'), // any pi-ai OAuth provider id except 'radius' (see services/oauth/oauth-providers.ts)
    oauthCredentialId: integer('oauth_credential_id').references(() => oauthCredentials.id, {
      onDelete: 'set null',
    }),
    enabled: integer('enabled').notNull().default(1),
    disableCooldown: integer('disable_cooldown').notNull().default(0),
    stallCooldown: integer('stall_cooldown').notNull().default(0),
    allow100PercentUtilization: integer('allow_100_percent_utilization').notNull().default(0),
    discount: real('discount'),
    // Deprecated. Older releases select this column when loading providers.
    estimateTokens: integer('estimate_tokens').notNull().default(0),
    useClaudeMasking: integer('use_claude_masking').notNull().default(0),
    messagesBearerAuth: integer('messages_bearer_auth').notNull().default(0), // Also send Authorization: Bearer on Messages
    geminiThinkingEnabled: integer('gemini_thinking_enabled').notNull().default(0),
    cacheKeyInjection: text('cache_key_injection'), // enum: cache/session key injection destination
    responsesExtensions: text('responses_extensions'), // JSON: string[] — Responses extensions accepted verbatim
    headers: text('headers'), // JSON: Record<string, string>
    extraBody: text('extra_body'), // JSON: Record<string, any>
    compaction: text('compaction'), // JSON: compaction config
    quotaCheckerType: text('quota_checker_type'),
    quotaCheckerId: text('quota_checker_id'),
    quotaCheckerEnabled: integer('quota_checker_enabled').notNull().default(1),
    quotaCheckerInterval: integer('quota_checker_interval').notNull().default(30),
    quotaCheckerOptions: text('quota_checker_options'), // JSON
    modelAutosyncEnabled: integer('model_autosync_enabled').notNull().default(0),
    modelAutosyncInterval: integer('model_autosync_interval').notNull().default(60),
    // Deprecated / Unused: Legacy GPU profile settings for removed synthetic energy estimation.
    // Retained in schema for database backwards compatibility without requiring migrations.
    gpuProfile: text('gpu_profile'), // Deprecated / Unused
    gpuRamGb: real('gpu_ram_gb'), // Deprecated / Unused
    gpuBandwidthTbS: real('gpu_bandwidth_tb_s'), // Deprecated / Unused
    gpuFlopsTflop: real('gpu_flops_tflop'), // Deprecated / Unused
    gpuPowerDrawWatts: integer('gpu_power_draw_watts'), // Deprecated / Unused
    adapter: text('adapter'), // JSON: string[] — provider-level adapter names
    autoCompat: integer('auto_compat').notNull().default(0), // Enable pi-ai registry-aware compatibility mapping
    timeoutMs: integer('timeout_ms'), // Per-provider upstream request timeout in ms (NULL = use global default)
    // Per-provider stall detection overrides (NULL = use global setting)
    stallTtfbMs: integer('stall_ttfb_ms'), // TTFB timeout in ms
    stallTtfbBytes: integer('stall_ttfb_bytes'), // TTFB byte threshold
    stallMinBps: integer('stall_min_bps'), // Minimum bytes per second for throughput stall
    stallWindowMs: integer('stall_window_ms'), // Sliding window width in ms for throughput calculation
    stallGracePeriodMs: integer('stall_grace_period_ms'), // Grace period in ms before throughput enforcement
    maxConcurrency: integer('max_concurrency'), // Max concurrent requests for this provider (NULL = no limit)
    piAiProvider: text('pi_ai_provider'), // pi-ai provider name (e.g. 'anthropic', 'openai', 'google')
    piAiQuirks: text('pi_ai_quirks'), // JSON: inline target API compatibility traits
    rawPassthrough: text('raw_passthrough'), // JSON: { enabled, base_url, auth }
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    slugIdx: index('idx_providers_slug').on(table.slug),
  })
);
