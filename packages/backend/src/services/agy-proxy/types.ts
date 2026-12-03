/** Shared contracts for the agy (Antigravity) watch-only TLS proxy. See docs/AGY.md. */

export interface AgyProxySettings {
  enabled: boolean;
  host: string;
  port: number;
  /** Relay CONNECTs outside the Google allowlist as opaque TCP, for `passthroughAllowedClients` only. */
  passthroughEnabled: boolean;
  /** Client IPs or CIDR ranges allowed to use pass-through. Empty means nobody. */
  passthroughAllowedClients: string[];
}

export const AGY_PROXY_DEFAULT_SETTINGS: AgyProxySettings = {
  enabled: false,
  host: '0.0.0.0',
  port: 8899,
  passthroughEnabled: false,
  passthroughAllowedClients: [],
};

/** Keys in the system settings store (ConfigService.getSetting/setSetting). */
export const AGY_SETTING_KEYS = {
  enabled: 'agyProxy.enabled',
  host: 'agyProxy.host',
  port: 'agyProxy.port',
  passthroughEnabled: 'agyProxy.passthroughEnabled',
  passthroughAllowedClients: 'agyProxy.passthroughAllowedClients',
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
