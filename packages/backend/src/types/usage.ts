export interface UsageRecord {
  requestId: string;
  clientRequestId?: string | null;
  sessionId?: string | null;
  agentSessionId?: string | null;
  date: string; // ISO string
  sourceIp: string | null;
  apiKey: string | null;
  attribution: string | null;
  incomingApiType: string;
  provider: string | null;
  attemptCount: number;
  retryHistory?: string | null;
  incomingModelAlias: string | null;
  canonicalModelName: string | null;
  selectedModelName: string | null;
  finalAttemptProvider: string | null;
  finalAttemptModel: string | null;
  upstreamModel?: string | null;
  allAttemptedProviders: string | null;
  outgoingApiType: string | null;
  reasoningEffort?: string | null;
  // Service tier metadata. request* captures the FINAL provider-bound request;
  // serviceTier* captures only what the provider actually reported (never inferred
  // from the request). Raw fields preserve the provider's exact spelling.
  requestedServiceTier?: string | null;
  requestedServiceTierRaw?: string | null;
  serviceTier?: string | null;
  serviceTierRaw?: string | null;
  tokensInput: number | null;
  tokensOutput: number | null;
  tokensReasoning: number | null;
  tokensCached: number | null;
  tokensCacheWrite?: number | null;
  costInput: number | null;
  costOutput: number | null;
  costCached: number | null;
  costCacheWrite?: number | null;
  costTotal: number | null;
  costSource: string | null;
  costMetadata: string | null;
  startTime: number; // timestamp
  durationMs: number;
  isStreamed: boolean;
  responseStatus: string; // "success", "error", or "HTTP <code"
  ttftMs?: number | null;
  tokensPerSec?: number | null;
  hasDebug?: boolean;
  hasError?: boolean;
  isPassthrough?: boolean;
  isRaw?: boolean;
  requestMethod?: string | null;
  requestPath?: string | null;
  tokensEstimated?: number; // 0 = actual usage from provider, 1 = estimated
  createdAt?: number;
  // Request metadata
  toolsDefined?: number | null;
  messageCount?: number | null;
  parallelToolCallsEnabled?: boolean | null;
  // Response metadata
  toolCallsCount?: number | null;
  toolNames?: string | null; // JSON array of tool names, in call order
  finishReason?: string | null;
  // Vision Fallthrough metadata
  isVisionFallthrough?: boolean;
  isDescriptorRequest?: boolean;
  visionFallthroughModel?: string | null;
  // Energy estimation
  kwhUsed?: number | null;
  // Provider-reported cost (from SSE `: cost` comments or response payload)
  // When present, costTotal/costInput/costOutput are overridden with actual values
  providerReportedCost?: number | null;
  responseBytes?: number | null;
  semanticBytes?: number | null;
}
