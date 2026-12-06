import { bigint, index, integer, pgTable, real, serial, text } from 'drizzle-orm/pg-core';

export const requestUsage = pgTable(
  'request_usage',
  {
    id: serial('id').primaryKey(),
    requestId: text('request_id').notNull().unique(),
    clientRequestId: text('client_request_id'),
    // Client-provided conversation identity (see utils/session-identity.ts). agentSessionId is set
    // only when the request came from a sub-agent whose id differs from the root sessionId.
    sessionId: text('session_id'),
    agentSessionId: text('agent_session_id'),
    date: text('date').notNull(),
    sourceIp: text('source_ip'),
    apiKey: text('api_key'),
    attribution: text('attribution'),
    incomingApiType: text('incoming_api_type'),
    provider: text('provider'),
    attemptCount: integer('attempt_count').notNull().default(1),
    retryHistory: text('retry_history'),
    incomingModelAlias: text('incoming_model_alias'),
    canonicalModelName: text('canonical_model_name'),
    selectedModelName: text('selected_model_name'),
    finalAttemptProvider: text('final_attempt_provider'),
    finalAttemptModel: text('final_attempt_model'),
    upstreamModel: text('upstream_model'),
    allAttemptedProviders: text('all_attempted_providers'),
    outgoingApiType: text('outgoing_api_type'),
    reasoningEffort: text('reasoning_effort'),
    // Service tier: requested (normalized/raw from the final outgoing request) and
    // actual (normalized/raw provider-reported; null when the provider reported none)
    requestedServiceTier: text('requested_service_tier'),
    requestedServiceTierRaw: text('requested_service_tier_raw'),
    serviceTier: text('service_tier'),
    serviceTierRaw: text('service_tier_raw'),
    tokensInput: integer('tokens_input'),
    tokensOutput: integer('tokens_output'),
    tokensReasoning: integer('tokens_reasoning'),
    tokensCached: integer('tokens_cached'),
    tokensCacheWrite: integer('tokens_cache_write'),
    costInput: real('cost_input'),
    costOutput: real('cost_output'),
    costCached: real('cost_cached'),
    costCacheWrite: real('cost_cache_write'),
    costTotal: real('cost_total'),
    costSource: text('cost_source'),
    costMetadata: text('cost_metadata'),
    startTime: bigint('start_time', { mode: 'number' }).notNull(),
    durationMs: bigint('duration_ms', { mode: 'number' }),
    ttftMs: real('ttft_ms'),
    tokensPerSec: real('tokens_per_sec'),
    isStreamed: integer('is_streamed').notNull().default(0),
    isPassthrough: integer('is_passthrough').notNull().default(0),
    isRaw: integer('is_raw').notNull().default(0),
    requestMethod: text('request_method'),
    requestPath: text('request_path'),
    responseStatus: text('response_status'),
    tokensEstimated: integer('tokens_estimated').notNull().default(0),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    // Request metadata
    toolsDefined: integer('tools_defined'),
    messageCount: integer('message_count'),
    parallelToolCallsEnabled: integer('parallel_tool_calls_enabled'),
    // Response metadata
    toolCallsCount: integer('tool_calls_count'),
    // JSON array of tool names the model called, in call order.
    toolNames: text('tool_names'),
    finishReason: text('finish_reason'),
    // Vision Fallthrough metadata
    isVisionFallthrough: integer('is_vision_fallthrough').notNull().default(0),
    isDescriptorRequest: integer('is_descriptor_request').notNull().default(0),
    visionFallthroughModel: text('vision_fallthrough_model'),
    // Energy tracking (provider-measured energy only, e.g. Neuralwatt SSE comments; synthetic estimates removed)
    kwhUsed: real('kwh_used'),
    // Provider-reported cost (actual cost from provider, e.g. from SSE `: cost` comments)
    providerReportedCost: real('provider_reported_cost'),
    responseBytes: bigint('response_bytes', { mode: 'number' }),
    semanticBytes: bigint('semantic_bytes', { mode: 'number' }),
  },
  (table) => ({
    dateIdx: index('idx_request_usage_date').on(table.date),
    providerIdx: index('idx_request_usage_provider').on(table.provider),
    requestIdIdx: index('idx_request_usage_request_id').on(table.requestId),
    clientRequestIdIdx: index('idx_request_usage_client_request_id').on(table.clientRequestId),
    apiKeyIdx: index('idx_request_usage_api_key').on(table.apiKey, table.startTime),
    sessionIdIdx: index('idx_request_usage_session_id').on(table.sessionId, table.startTime),
  })
);
