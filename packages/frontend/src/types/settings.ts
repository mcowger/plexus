import type { PiAiQuirks, ProviderCacheKeyInjection, ResponsesExtension } from '@plexus/shared';

export * from './quota';

/**
 * Shape of the principal returned by GET /v0/management/auth/verify.
 * Admins get just { role: 'admin' }; api-key users get the key metadata so
 * the frontend can render a scoped view without a follow-up call.
 */
export type Principal =
  | { role: 'admin' }
  | {
      role: 'limited';
      keyName: string;
      allowedProviders: string[];
      allowedModels: string[];
      excludedProviders: string[];
      excludedModels: string[];
      quotaName?: string | null;
      comment?: string | null;
    };

export interface CompactionSettings {
  enabled?: boolean;
  strategy?: 'native' | 'headroom';
  triggerRatio?: number;
  absoluteTriggerTokens?: number | null;
  minTokens?: number;
  protectRecent?: number;
  native?: { maxArrayItems?: number; maxStringChars?: number };
  headroom?: { baseUrl?: string; apiKey?: string; targetRatio?: number | null; timeoutMs?: number };
}

export interface Provider {
  id: string;
  name: string;
  type: string | string[];
  apiBaseUrl?: string | Record<string, string>;
  apiKey: string;
  oauthProvider?: string;
  oauthAccount?: string;
  enabled: boolean;
  allowedKeys?: string[];
  disableCooldown?: boolean;
  stallCooldown?: boolean;
  allow100PercentUtilization?: boolean;
  useClaudeMasking?: boolean;
  messagesBearerAuth?: boolean;
  geminiThinkingEnabled?: boolean;
  discount?: number;
  headers?: Record<string, string>;
  extraBody?: Record<string, any>;
  models?: string[] | Record<string, any>;
  quotaChecker?: {
    type?: string;
    enabled: boolean;
    intervalMinutes: number;
    options?: Record<string, unknown>;
  };
  modelAutosync?: {
    enabled: boolean;
    intervalMinutes: number;
  };
  adapter?: any[];
  timeoutMs?: number;
  maxConcurrency?: number | null;
  auto_compat?: boolean;
  cacheKeyInjection?: ProviderCacheKeyInjection;
  /** Responses extensions accepted verbatim; undefined uses the default. */
  responsesExtensions?: ResponsesExtension[];
  // Per-provider stall detection overrides
  stallTtfbMs?: number | null;
  stallTtfbBytes?: number | null;
  stallMinBps?: number | null;
  stallWindowMs?: number | null;
  stallGracePeriodMs?: number | null;
  pi_ai_provider?: string;
  pi_ai_quirks?: PiAiQuirks;
  compaction?: CompactionSettings;
  rawPassthrough?: {
    enabled: boolean;
    baseUrl: string;
    auth: 'bearer' | 'x-api-key' | 'x-goog-api-key';
  };
}

export interface LoggingLevelState {
  level: string;
  startupLevel: string;
  supportedLevels: string[];
  ephemeral: boolean;
}

export interface ModuleFilterState {
  modules: string[];
}

export interface InferenceError {
  id: number;
  requestId: string;
  date: string;
  errorMessage: string;
  errorStack?: string;
  details?:
    | string
    | {
        apiType?: string;
        provider?: string;
        targetModel?: string;
        targetApiType?: string;
        url?: string;
        headers?: Record<string, string>;
        statusCode?: number;
        providerResponse?: string;
      };
  createdAt: number;
}

export interface Cooldown {
  provider: string;
  model: string;
  accountId?: string | null;
  expiry: number;
  timeRemainingMs: number;
  consecutiveFailures?: number;
  lastError?: string;
}

/**
 * Per-key default service tier. Mirrors the backend `<alias>@<tier>` suffix
 * vocabulary (see packages/backend/src/services/routing/service-tier-suffix.ts).
 */
export type KeyDefaultServiceTier =
  'auto' | 'default' | 'standard' | 'flex' | 'priority' | 'fast' | 'ultrafast';

export interface KeyConfig {
  key: string; // The user-facing alias/name for the key (e.g. 'my-app')
  secret: string; // The actual sk-uuid
  comment?: string;
  // Zero or more quota-definition names assigned to this key (non-stacking:
  // when empty, the system's `default_quotas` fallback applies instead).
  // The deprecated single `quota` field is still accepted by the backend on
  // write, but responses only ever emit `quotas` — this type follows suit.
  quotas?: string[];
  allowedModels?: string[];
  allowedProviders?: string[];
  excludedModels?: string[];
  excludedProviders?: string[];
  allowRawPassthrough?: boolean;
  allowedIps?: string[];
  // Default service tier applied when the client does not request one.
  // Undefined means "Provider default" (no key-level override).
  defaultServiceTier?: KeyDefaultServiceTier;
  expiresInMinutes?: number;
  expiresAt?: number;
  disabledAt?: number;
}

export interface OAuthProviderInfo {
  id: string;
  name: string;
  usesCallbackServer: boolean;
}

export interface OAuthAuthInfo {
  url: string;
  instructions?: string;
}

export interface OAuthPrompt {
  message: string;
  placeholder?: string;
  allowEmpty?: boolean;
}

export interface OAuthSelectOption {
  id: string;
  label: string;
  description?: string;
}

export interface OAuthSelect {
  message: string;
  options: OAuthSelectOption[];
}

export interface OAuthManualCode {
  message: string;
  placeholder?: string;
}

export interface OAuthSession {
  id: string;
  providerId: string;
  accountId: string;
  status: string;
  authInfo?: OAuthAuthInfo;
  prompt?: OAuthPrompt;
  select?: OAuthSelect;
  manualCode?: OAuthManualCode;
  progress: string[];
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface OAuthCredentialStatus {
  ready: boolean;
  /** When the credential was first stored (epoch ms). */
  connectedAt?: number;
  /** When the credential was last saved by login or token refresh (epoch ms). */
  refreshedAt?: number;
  /** When the current access token expires (epoch ms). */
  expiresAt?: number;
}

/**
 * A model entry returned by `GET /v0/management/oauth/models`. Codex is the one
 * OAuth provider whose list is account-scoped and fetched live, so entries can
 * carry a modality hint, the protocols they are reachable through, and the
 * upstream's own listing hint (`hide` models work but are not advertised).
 */
export interface OAuthDiscoveredModel {
  id: string;
  name?: string;
  context_length?: number;
  description?: string;
  pricing?: {
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
  };
  type?: 'text' | 'image' | 'decisions';
  access_via?: string[];
  visibility?: 'list' | 'hide';
}

export interface OAuthProviderModelsResult {
  models: OAuthDiscoveredModel[];
  /** `catalog` means the live Codex lookup was unavailable and we fell back. */
  source: 'codex-backend' | 'catalog';
  /** Present only on a fallback — a warning, not a hard error. */
  warning?: string;
}

export interface AgyProxySettingsDto {
  enabled: boolean;
  host: string;
  port: number;
  passthroughEnabled: boolean;
  passthroughAllowedClients: string[];
}

export interface AgyProxyCaInfo {
  fingerprintSha256: string;
  createdAt: string;
  expiresAt: string;
}

export interface AgyProxyStatus {
  settings: AgyProxySettingsDto;
  running: boolean;
  ca: AgyProxyCaInfo | null;
}
