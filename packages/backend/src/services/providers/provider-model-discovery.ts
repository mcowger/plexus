import { createHash } from 'node:crypto';

import { getProviderTypes, type ProviderConfig } from '../../config';
import { logger } from '../../utils/logger';
import { OAuthAuthManager } from '../oauth/oauth-auth-manager';
import { buildCodexModelsUrl, buildCodexOAuthHeaders } from '../oauth/oauth-native-request';
import {
  STENCIL_JUDGE_MODELS,
  STENCIL_ORIGIN,
  STENCIL_PROVIDER_ID,
  stencilApiType,
  stencilHeaders,
} from '../oauth/stencil';
import { getCatalogModels } from '../pi-ai/catalog';
import bundledCodexModelEfforts from './codex-model-efforts.json';

export interface CodexReasoningCapabilities {
  supportedEfforts: readonly string[];
  defaultEffort?: string;
  supportsEffortUpdates: boolean;
  multiAgentEffort?: string;
}

export interface DiscoveredModel {
  id: string;
  name?: string;
  context_length?: number;
  created?: number;
  object?: string;
  owned_by?: string;
  description?: string;
  /** USD per million tokens. */
  pricing?: {
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
  };
  /**
   * Modality hint for the target form — image and decisions models cannot
   * serve chat.
   */
  type?: 'text' | 'image' | 'decisions';
  /** Target protocols this model can be reached through (e.g. `codex-images`). */
  access_via?: string[];
  /**
   * The upstream's own listing hint: `hide` models work but are not advertised
   * in the Codex CLI picker. Entries the upstream marks `none` are dropped.
   */
  visibility?: 'list' | 'hide';
  codexReasoning?: CodexReasoningCapabilities;
}

const ANTHROPIC_API_HOST = 'api.anthropic.com';

function isAnthropicApiUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === ANTHROPIC_API_HOST;
  } catch {
    return false;
  }
}

export function validateUrlSafety(url: string): { valid: boolean; error?: string } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { valid: false, error: 'Invalid URL format' };
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { valid: false, error: 'Only http and https URLs are allowed' };
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname === '0.0.0.0'
  ) {
    return { valid: false, error: 'Cannot fetch from localhost' };
  }

  if (
    hostname === '169.254.169.254' ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata.azure.internal'
  ) {
    return { valid: false, error: 'Cannot fetch from cloud metadata endpoints' };
  }

  logger.debug(`Fetch request to: ${hostname}`);
  return { valid: true };
}

export function normalizeModelsResponse(data: any): { data: DiscoveredModel[] } {
  if (data && Array.isArray(data.data)) {
    return { data: data.data };
  }

  if (data && Array.isArray(data.models)) {
    const convertedModels = data.models.map((model: any) => {
      if (typeof model === 'string') {
        return { id: model, object: 'model', created: Date.now(), owned_by: 'ollama' };
      }
      return {
        id: model.name || model.id || model.model,
        object: 'model',
        created: model.modified_at
          ? new Date(model.modified_at).getTime() / 1000
          : Date.now() / 1000,
        owned_by: 'ollama',
        ...model,
      };
    });
    return { data: convertedModels };
  }

  if (data && !data.data && !data.models) {
    logger.warn('Unknown models response format, wrapping in data array');
    return { data: [data] };
  }

  return { data: [] };
}

export async function fetchModelsFromUrl(
  url: string,
  apiKey?: string
): Promise<{ data: DiscoveredModel[] }> {
  const urlValidation = validateUrlSafety(url);
  if (!urlValidation.valid) {
    throw new Error(urlValidation.error || 'Invalid URL');
  }

  const requestHeaders: Record<string, string> = { Accept: 'application/json' };
  if (apiKey) {
    if (isAnthropicApiUrl(url)) {
      requestHeaders['x-api-key'] = apiKey;
      requestHeaders['anthropic-version'] = '2023-06-01';
    } else {
      requestHeaders.Authorization = `Bearer ${apiKey}`;
    }
  }

  logger.debug(`Fetching models from ${url}`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: requestHeaders,
      signal: controller.signal,
      redirect: 'manual',
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Unknown error');
      const error = new Error(`Provider returned ${response.status}: ${response.statusText}`);
      (error as any).statusCode = response.status;
      (error as any).details = errorText.substring(0, 500);
      throw error;
    }

    return normalizeModelsResponse(await response.json());
  } finally {
    clearTimeout(timeoutId);
  }
}

// ─── Muse OAuth: live model discovery ─────────────────────────────────────

/**
 * Static fallback when the Muse model list is unreachable. Mirrors the Muse
 * family from pi-ai's native `meta` provider catalog (keep in sync when the
 * bundled pi-ai version adds or drops models).
 */
export const MUSE_STATIC_MODELS: readonly DiscoveredModel[] = [
  'muse-spark-1.1',
  'muse-spark-1.2',
  'muse-spark-1.2-contributor',
  'muse-spark-1.3',
  'muse-spark-1.3-contributor',
  'muse-wonder-1.0',
].map((id) => ({ id, name: id }));

const MUSE_MODELS_URL = 'https://api.meta.ai/v1/models';
const MUSE_MODELS_TIMEOUT_MS = 15_000;

/**
 * List the muse-spark models the signed-in Meta account may use.
 *
 * Meta exposes a standard OpenAI-style `GET /v1/models`, but it requires
 * the subscription-minted key (resolved through the stored login, like
 * inference) plus the `x-api-version` header — which the generic
 * `fetchModelsFromUrl` cannot send, hence this dedicated path (the same
 * reason Codex has `listCodexOAuthModels`).
 *
 * Best-effort: every failure degrades to the static catalog with a warning
 * the UI can show, so a Fetch Models click never comes back empty because
 * the account is logged out.
 */
export async function listMuseOAuthModels(oauthAccountId?: string | null): Promise<{
  models: DiscoveredModel[];
  source: 'muse-backend' | 'catalog';
  warning?: string;
}> {
  try {
    const apiKey = await OAuthAuthManager.getInstance().getApiKey('meta', oauthAccountId);

    const response = await fetch(MUSE_MODELS_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'x-api-version': '1.0.0',
      },
      signal: AbortSignal.timeout(MUSE_MODELS_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`Muse model list returned ${response.status} ${response.statusText}`);
    }

    const { data } = normalizeModelsResponse(await response.json());
    const ids = data
      .map((model) => model.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (ids.length === 0) {
      throw new Error('Muse model list response had no model ids');
    }
    return {
      models: [...ids].sort((a, b) => a.localeCompare(b)).map((id) => ({ id, name: id })),
      source: 'muse-backend',
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(`Muse model discovery failed (${reason}); falling back to the static catalog.`);
    return {
      models: [...MUSE_STATIC_MODELS],
      source: 'catalog',
      warning:
        `Could not reach the Muse model list (${reason}); showing the static catalog. ` +
        "Log in with OAuth to see your account's models.",
    };
  }
}

// ─── Stencil OAuth: live model discovery ────────────────────────────────────

const STENCIL_MODELS_TIMEOUT_MS = 15_000;

/** One row of Stencil's `GET /v1/models` (only the fields we consume). */
interface StencilModelRecord {
  id: string;
  name?: string;
  available?: boolean;
  capabilities?: string[];
  contextWindow?: number;
  poolTier?: string;
  listPrice?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

function mapStencilPricing(price: StencilModelRecord['listPrice']): DiscoveredModel['pricing'] {
  if (!price) return undefined;
  return {
    prompt: price.input?.toString(),
    completion: price.output?.toString(),
    input_cache_read: price.cacheRead?.toString(),
    input_cache_write: price.cacheWrite?.toString(),
  };
}

/**
 * List the models the signed-in Stencil account may use. There is no static
 * catalog to degrade to, so failures propagate to the caller.
 *
 * `/v1/models` does not list the decision judges; they are seeded when the
 * usable roster has a non-free model (i.e. the account holds a pass).
 */
export async function listStencilOAuthModels(
  oauthAccountId?: string | null
): Promise<DiscoveredModel[]> {
  const apiKey = await OAuthAuthManager.getInstance().getApiKey(
    STENCIL_PROVIDER_ID,
    oauthAccountId
  );

  const response = await fetch(`${STENCIL_ORIGIN}/v1/models`, {
    method: 'GET',
    headers: { Accept: 'application/json', ...stencilHeaders(apiKey) },
    signal: AbortSignal.timeout(STENCIL_MODELS_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Stencil model list returned ${response.status} ${response.statusText}`);
  }

  const body = (await response.json()) as { data?: StencilModelRecord[] };
  if (!Array.isArray(body?.data)) {
    throw new Error('Stencil model list response had no data array');
  }
  const usable = body.data.filter(
    (row) => row.available !== false && row.capabilities?.includes('streaming')
  );

  const models: DiscoveredModel[] = usable.map((row) => ({
    id: row.id,
    name: row.name,
    context_length: row.contextWindow,
    pricing: mapStencilPricing(row.listPrice),
    access_via: [stencilApiType(row.id)],
  }));

  if (usable.some((row) => row.poolTier !== 'free')) {
    models.push(
      ...STENCIL_JUDGE_MODELS.map((id) => ({
        id,
        name: id,
        type: 'decisions' as const,
        access_via: ['systemone'],
      }))
    );
  }
  return models;
}

export function getOAuthProviderModels(providerId: string): DiscoveredModel[] {
  return getCatalogModels(providerId).map((model) => ({
    id: model.id,
    name: model.name,
    context_length: model.contextWindow,
    pricing: model.cost
      ? {
          prompt: model.cost.input.toString(),
          completion: model.cost.output.toString(),
        }
      : undefined,
  }));
}

// ─── Codex OAuth: live model discovery ──────────────────────────────────────

/** Codex image models: real, usable, and never present in the backend list. */
export const CODEX_IMAGE_MODELS: readonly DiscoveredModel[] = [
  'gpt-image-2',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
].map((id) => ({
  id,
  name: id,
  description: 'Codex Images (ChatGPT OAuth)',
  type: 'image' as const,
  access_via: ['codex-images'],
}));

const CODEX_MODELS_TIMEOUT_MS = 2_000;
const CODEX_MODELS_TTL_MS = 5 * 60_000;
const CODEX_MODELS_FAILURE_TTL_MS = 15_000;
const CODEX_MODELS_CACHE_LIMIT = 128;

/** One record of `GET /codex/models` (only the fields we consume). */
interface CodexModelRecord {
  slug?: unknown;
  display_name?: unknown;
  description?: unknown;
  visibility?: unknown;
  priority?: unknown;
  context_window?: unknown;
  supported_reasoning_levels?: unknown;
  default_reasoning_level?: unknown;
  supports_reasoning_effort_updates?: unknown;
  multi_agent_reasoning_effort?: unknown;
}

function isEffort(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseCodexReasoning(record: CodexModelRecord): CodexReasoningCapabilities | undefined {
  if (!Array.isArray(record.supported_reasoning_levels)) return undefined;
  const supportedEfforts: string[] = [];
  for (const level of record.supported_reasoning_levels) {
    if (!isEffort(level?.effort)) return undefined;
    supportedEfforts.push(level.effort);
  }
  const { default_reasoning_level: defaultEffort, multi_agent_reasoning_effort: multiAgentEffort } =
    record;
  return {
    supportedEfforts,
    ...(isEffort(defaultEffort) ? { defaultEffort } : {}),
    supportsEffortUpdates: record.supports_reasoning_effort_updates === true,
    ...(isEffort(multiAgentEffort) ? { multiAgentEffort } : {}),
  };
}

function mapCodexModelRecords(records: CodexModelRecord[]): DiscoveredModel[] {
  return records
    .filter(
      (record): record is CodexModelRecord & { slug: string } =>
        typeof record?.slug === 'string' && record.slug.length > 0 && record.visibility !== 'none'
    )
    .sort((a, b) => {
      const priority = (record: CodexModelRecord) =>
        typeof record.priority === 'number' ? record.priority : 0;
      return priority(b) - priority(a) || a.slug.localeCompare(b.slug);
    })
    .map((record) => {
      const codexReasoning = parseCodexReasoning(record);
      return {
        id: record.slug,
        ...(typeof record.display_name === 'string' ? { name: record.display_name } : {}),
        ...(typeof record.description === 'string' ? { description: record.description } : {}),
        ...(typeof record.context_window === 'number'
          ? { context_length: record.context_window }
          : {}),
        ...(record.visibility === 'list' || record.visibility === 'hide'
          ? { visibility: record.visibility }
          : {}),
        ...(codexReasoning ? { codexReasoning } : {}),
      };
    });
}

/** Append the curated image models, never shadowing an id the list already has. */
function withCodexImageModels(models: DiscoveredModel[]): DiscoveredModel[] {
  const seen = new Set(models.map((model) => model.id));
  return [...models, ...CODEX_IMAGE_MODELS.filter((model) => !seen.has(model.id))];
}

interface CodexModelDiscovery {
  models: DiscoveredModel[];
  source: 'codex-backend' | 'catalog';
  warning?: string;
}

interface CodexCatalogCacheEntry {
  models?: DiscoveredModel[];
  freshUntil?: number;
  retryAfter?: number;
}

const codexCatalogCache = new Map<string, CodexCatalogCacheEntry>();
const codexCatalogInFlight = new Map<string, Promise<CodexCatalogCacheEntry>>();
const bundledCodexModels = mapCodexModelRecords(bundledCodexModelEfforts.models);
const bundledCodexReasoning = new Map(
  bundledCodexModels.map((model) => [model.id, model.codexReasoning])
);

/** Mapping fallback only; this does not attest that the model is available. */
export function getBundledCodexReasoning(modelId: string): CodexReasoningCapabilities | undefined {
  return bundledCodexReasoning.get(modelId);
}

export function resetCodexModelDiscoveryForTesting(): void {
  codexCatalogCache.clear();
  codexCatalogInFlight.clear();
}

function rememberCodexCatalog(key: string, entry: CodexCatalogCacheEntry): void {
  codexCatalogCache.delete(key);
  codexCatalogCache.set(key, entry);
  if (codexCatalogCache.size > CODEX_MODELS_CACHE_LIMIT) {
    const oldest = codexCatalogCache.keys().next();
    if (!oldest.done) codexCatalogCache.delete(oldest.value);
  }
}

async function fetchCodexCatalog(url: string, headers: Record<string, string>) {
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(CODEX_MODELS_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error('Codex model list request failed');
  const body = (await response.json()) as { models?: unknown } | null;
  if (
    !Array.isArray(body?.models) ||
    (body.models.length > 0 &&
      !body.models.some((record) => typeof record?.slug === 'string' && record.slug.length > 0))
  ) {
    throw new Error('Invalid Codex model list response');
  }
  return withCodexImageModels(mapCodexModelRecords(body.models));
}

function codexFallback(includeBundledModels: boolean): CodexModelDiscovery {
  const models = getOAuthProviderModels('openai-codex').map((model) => {
    const codexReasoning = getBundledCodexReasoning(model.id);
    return codexReasoning ? { ...model, codexReasoning } : model;
  });
  if (includeBundledModels) {
    const seen = new Set(models.map((model) => model.id));
    models.push(...bundledCodexModels.filter((model) => !seen.has(model.id)));
  }
  return {
    models: withCodexImageModels(models),
    source: 'catalog',
    warning:
      'Could not reach the Codex model list; showing the static catalog. ' +
      "Log in with OAuth to see your account's models.",
  };
}

function codexCatalogCacheKey(token: string, workspace: string | undefined, url: string): string {
  // These are server-managed OAuth credentials, not caller-supplied JWTs. Read
  // the claims for cache partitioning only; the backend authenticates requests.
  if (workspace) {
    const parts = token.split('.');
    if (parts.length === 3 && parts[1]) {
      try {
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
          sub?: unknown;
          iss?: unknown;
        } | null;
        if (typeof claims?.sub === 'string' && claims.sub.trim()) {
          const issuer = typeof claims.iss === 'string' ? claims.iss : null;
          return JSON.stringify(['principal', issuer, claims.sub, workspace, url]);
        }
      } catch {
        // Malformed claims cannot establish a stable identity.
      }
    }
  }
  return JSON.stringify([
    'bearer',
    createHash('sha256').update(token).digest('hex'),
    workspace,
    url,
  ]);
}

/** Live listings are scoped to the OAuth principal, workspace and client version. */
export async function listCodexOAuthModels(
  oauthAccountId?: string | null,
  options?: { token?: string; forceRefresh?: boolean }
): Promise<CodexModelDiscovery> {
  const fallback = () => codexFallback(options?.token !== undefined);
  let token: string;
  try {
    token =
      options?.token ??
      (await OAuthAuthManager.getInstance().getApiKey('openai-codex', oauthAccountId));
    if (!token) return fallback();
  } catch {
    // No credential means no safe way to associate an older listing with this request.
    return fallback();
  }

  const url = buildCodexModelsUrl();
  const headers = buildCodexOAuthHeaders(token);
  const key = codexCatalogCacheKey(token, headers['chatgpt-account-id'], url);
  let entry = codexCatalogCache.get(key);
  const now = Date.now();
  let pending = codexCatalogInFlight.get(key);
  // Force refresh bypasses freshness, not the outage throttle or an active request.
  if (
    !pending &&
    !(entry?.retryAfter && now < entry.retryAfter) &&
    (options?.forceRefresh || !entry?.freshUntil || now >= entry.freshUntil)
  ) {
    const lastGood = entry?.models;
    const refresh = fetchCodexCatalog(url, headers).then(
      (models): CodexCatalogCacheEntry => ({
        models,
        freshUntil: Date.now() + CODEX_MODELS_TTL_MS,
      }),
      (): CodexCatalogCacheEntry => {
        logger.warn('Could not refresh the Codex model list.');
        return { models: lastGood, retryAfter: Date.now() + CODEX_MODELS_FAILURE_TTL_MS };
      }
    );
    pending = refresh.then((result) => {
      if (codexCatalogInFlight.get(key) === pending) {
        codexCatalogInFlight.delete(key);
        rememberCodexCatalog(key, result);
      }
      return result;
    });
    codexCatalogInFlight.set(key, pending);
  }

  if (pending) entry = await pending;
  if (!entry?.models) return fallback();
  return {
    models: entry.models,
    source: 'codex-backend',
    ...(entry.retryAfter
      ? { warning: 'Could not refresh the Codex model list; showing the last successful list.' }
      : {}),
  };
}

export function deriveModelsUrl(provider: ProviderConfig): string | null {
  if (typeof provider.api_base_url === 'string') {
    const types = getProviderTypes(provider);
    if (types.length === 1 && (types[0] === 'chat' || types[0] === 'messages')) {
      return `${provider.api_base_url.replace(/\/(?:chat\/completions|messages)\/?$/, '')}/models`;
    }
    return null;
  }

  const apiBaseUrl = provider.api_base_url as Record<string, string>;
  if (apiBaseUrl.ollama) return 'https://ollama.com/api/tags';
  if (apiBaseUrl.chat) {
    return `${apiBaseUrl.chat.replace(/\/(?:chat\/completions|messages)\/?$/, '')}/models`;
  }
  if (apiBaseUrl.messages) {
    return `${apiBaseUrl.messages.replace(/\/(?:chat\/completions|messages)\/?$/, '')}/models`;
  }
  return null;
}

export async function discoverProviderModels(provider: ProviderConfig): Promise<DiscoveredModel[]> {
  if (provider.oauth_provider) {
    if (provider.oauth_provider === 'openai-codex') {
      return (await listCodexOAuthModels(provider.oauth_account)).models;
    }
    if (provider.oauth_provider === 'meta') {
      return (await listMuseOAuthModels(provider.oauth_account)).models;
    }
    if (provider.oauth_provider === STENCIL_PROVIDER_ID) {
      return listStencilOAuthModels(provider.oauth_account);
    }
    return getOAuthProviderModels(provider.oauth_provider);
  }

  const modelsUrl = deriveModelsUrl(provider);
  if (!modelsUrl) return [];

  const apiKey = modelsUrl === 'https://ollama.com/api/tags' ? undefined : provider.api_key;
  const result = await fetchModelsFromUrl(modelsUrl, apiKey);
  return result.data;
}

/**
 * Bare model ids for model autosync.
 *
 * Autosync inserts what it is given as plain text targets (no `modelType`, empty
 * `accessVia`), so image models must never reach it: a bare `gpt-image-2` row
 * would be dispatched to `/codex/responses` as a chat model, earn a cooldown on
 * the upstream rejection, and claim the id an admin needs for the correctly
 * typed image target. Decision judges would likewise become chat targets. Only
 * text-capable models survive the filter.
 */
export async function discoverProviderModelIds(provider: ProviderConfig): Promise<string[]> {
  const models = await discoverProviderModels(provider);
  return Array.from(
    new Set(
      models
        .filter((model) => model.type !== 'image' && model.type !== 'decisions')
        .map((model) => model.id)
        .filter((id): id is string => typeof id === 'string')
    )
  ).sort((a, b) => a.localeCompare(b));
}
