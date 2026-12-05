import type { Pricing } from '../../config';

/** Shared contracts for the agy (Antigravity) watch-only TLS proxy. See docs/AGY.md. */

/** Prices requests whose model name matches `pattern` (a regular expression, unanchored). */
export interface AgyPricingRule {
  pattern: string;
  pricing: Pricing;
}

export interface AgyProxySettings {
  enabled: boolean;
  host: string;
  port: number;
  /** Relay CONNECTs outside the Google allowlist as opaque TCP, for `passthroughAllowedClients` only. */
  passthroughEnabled: boolean;
  /** Client IPs or CIDR ranges allowed to use pass-through. Empty means nobody. */
  passthroughAllowedClients: string[];
  /** Ordered; the first rule matching the requested model name prices the request. No match means zero cost. */
  pricing: AgyPricingRule[];
}

/**
 * OpenRouter list prices less the effective Google AI Pro discount. Carbon, Neon and Hydrogen
 * draw on one quota charged at list price (wokey.ai/antigravity-limits): about $92 of list-price
 * usage per week, $400 per month, against the $19.99 fee, so the effective rate is 5% of list
 * (1 - 19.99/400 = 0.95), assuming the quota is fully used. realapipricing.com's Pro Neon
 * measurement agrees (94.15%). Every model uses it, including those with no measurement of
 * their own. Reasoning tokens are billed at the output rate by the recorder.
 */
const POOL_DISCOUNT = 0.95;

const openRouter = (slug: string): Pricing => ({
  source: 'openrouter',
  slug,
  discount: POOL_DISCOUNT,
});

export const AGY_DEFAULT_PRICING: AgyPricingRule[] = [
  {
    pattern: '^(gemini-4-neon|gemini-pro-orchestrator-neon)(-|$)',
    pricing: openRouter('google/gemini-4-neon'),
  },
  { pattern: '^gemini-4-carbon(-|$)', pricing: openRouter('google/gemini-4-carbon') },
  {
    pattern: '^(gemini-3\\.8-flash|gemini-flash-worker-agy)(-|$)',
    pricing: openRouter('google/gemini-3.8-flash'),
  },
  { pattern: '^gemini-3\\.5-flash-lite(-|$)', pricing: openRouter('google/gemini-3.5-flash-lite') },
  { pattern: '.*', pricing: openRouter('google/gemini-4-hydrogen') },
];

export const AGY_PROXY_DEFAULT_SETTINGS: AgyProxySettings = {
  enabled: false,
  host: '0.0.0.0',
  port: 8899,
  passthroughEnabled: false,
  passthroughAllowedClients: [],
  pricing: AGY_DEFAULT_PRICING,
};

/** Keys in the system settings store (ConfigService.getSetting/setSetting). */
export const AGY_SETTING_KEYS = {
  enabled: 'agyProxy.enabled',
  host: 'agyProxy.host',
  port: 'agyProxy.port',
  passthroughEnabled: 'agyProxy.passthroughEnabled',
  passthroughAllowedClients: 'agyProxy.passthroughAllowedClients',
  pricing: 'agyProxy.pricing',
  caKeyPem: 'agyProxy.ca.keyPem',
  caCertPem: 'agyProxy.ca.certPem',
} as const;

/** Provider slug recorded for proxied traffic. */
export const AGY_PROVIDER_SLUG = 'antigravity';
/** Value recorded as apiKey for proxied traffic. */
export const AGY_API_KEY_LABEL = '[Passthru]';

export interface CaInfo {
  fingerprintSha256: string;
  createdAt: string; // ISO
  expiresAt: string; // ISO
}

/** Minimal key/value store the proxy uses for the CA; backed by ConfigService. */
export interface AgySettingsStore {
  get<T>(key: string, defaultValue: T): Promise<T>;
  set(key: string, value: unknown): Promise<void>;
}

export interface ProxiedRequestInfo {
  host: string; // upstream hostname, no port
  method: string;
  /** Path including query string, e.g. /v1internal:streamGenerateContent?alt=sse */
  path: string;
  headers: Headers;
  sourceIp: string | null;
}

/**
 * Per-request observer. The proxy core feeds it copies of the bytes it forwards
 * unchanged. It must never throw into the forwarding path (core wraps calls in try/catch).
 */
export interface RequestRecording {
  /** Called once with the complete request body after it has been fully read. */
  onRequestBody(body: Uint8Array): void;
  onResponseHead(status: number, headers: Headers): void;
  onResponseChunk(chunk: Uint8Array): void;
  /** Response stream ended normally. */
  finish(): Promise<void>;
  /** Client aborted ('cancelled') or upstream/transport failed ('error'). */
  fail(kind: 'cancelled' | 'error', error?: unknown): Promise<void>;
}

/** Returns null when the request is not inference traffic (forward only, no recording). */
export type BeginRecording = (info: ProxiedRequestInfo) => RequestRecording | null;

export interface AgyProxyServiceApi {
  start(settings: AgyProxySettings): Promise<void>;
  /** Applies the pass-through policy of a running service without restarting its listener. */
  configure(settings: AgyProxySettings): void;
  stop(): Promise<void>;
  isRunning(): boolean;
  getCaInfo(): Promise<CaInfo>;
  /** Public CA certificate, PEM. Never the key. */
  getCaCertPem(): Promise<string>;
  /** Generates a new CA, replaces all per-host servers. */
  rotateCa(): Promise<CaInfo>;
}
