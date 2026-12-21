/**
 * Dynamic pi-ai model catalog.
 *
 * pi-ai ships a static, compile-time catalog, so historically every newly
 * released model required a pi-ai version bump. pi.dev serves per-provider
 * catalog overlays built from the same source, and pi-ai's createProvider()
 * owns the overlay machinery (baseline+overlay merge, store restore/persist,
 * inflight dedup). This module supplies the two things pi-ai does not:
 *
 *  - fetchPiDevCatalog: the pi.dev protocol client (URL, user agent,
 *    response parsing, 404/501 handling).
 *  - scheduling: refresh always restores the persisted overlay first, then
 *    only hits the network when the stored check is older than 4h (or
 *    forced). Overlays persist to <db dir>/models-store.json so restarts
 *    and offline boots keep the last-known catalog.
 *
 * After initModelCatalog() runs at startup, getCatalogModel/getCatalogModels
 * resolve models released between pi-ai versions at runtime. The pi.dev
 * endpoint is unauthenticated, so refresh calls provider.refreshModels()
 * directly rather than pi-ai's credential-gated Models.refresh().
 */

import { mkdir, rename } from 'node:fs/promises';
import path from 'node:path';

import { createProvider } from '@earendil-works/pi-ai';
import type {
  AnyModel,
  Api,
  ClassifierApi,
  ClassifierModel,
  ImageApi,
  ImageModel,
  Model,
  ModelsPublication,
  ModelsStore,
  ModelsStoreEntry,
  ModelType,
  ModelTypeMap,
  MutableModels,
  Provider,
  ProviderStreams,
} from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';

import { fetchWithSession } from '../../utils/fetch-sessions';
import { logger } from '../../utils/logger';

const DEFAULT_CATALOG_BASE_URL = 'https://pi.dev';
const CATALOG_USER_AGENT = 'plexus-gateway';

/** Matches pi's own throttle for configured-provider catalog checks. */
export const REMOTE_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;

/**
 * How often to look for stale overlays. Must be well below the throttle above:
 * checkedAt is stamped after the fetch completes, so a timer with the same
 * period fires just before the entry goes stale and skips a whole cycle.
 */
const STALENESS_CHECK_INTERVAL_MS = 15 * 60 * 1000;

/** Providers that manage their own catalog lifecycle (e.g. Radius gateways). */
const SELF_REFRESHING_PROVIDERS = new Set(['radius']);

// ─── pi.dev protocol client ─────────────────────────────────────────────────

/** pi.dev answers model-ID keyed objects; tolerate array/{models:[]} shapes too. */
function parseCatalog(providerId: string, value: unknown): AnyModel[] {
  const entries = Array.isArray(value)
    ? value
    : typeof value === 'object' &&
        value !== null &&
        'models' in value &&
        Array.isArray(value.models)
      ? value.models
      : typeof value === 'object' && value !== null
        ? Object.values(value)
        : undefined;
  if (!entries) throw new Error(`Invalid model catalog for provider "${providerId}"`);
  // Preserve every model type: pi-ai 0.99 catalogs carry chat, image, and
  // classifier entries. Plexus routes images (/v1/images) and decisions
  // (/v1/decisions) through the media dispatcher, so dropping non-chat
  // entries here would lose overlay data.
  return (entries as AnyModel[])
    .filter(
      (entry): entry is AnyModel => typeof entry === 'object' && entry !== null && 'id' in entry
    )
    .map((model) => ({ ...model, provider: providerId }) as AnyModel);
}

/**
 * Fetch a provider's catalog overlay from pi.dev. 404/501 means no overlay is
 * published for the provider — keep whatever the store already holds.
 */
async function fetchPiDevCatalog(
  providerId: string,
  options: {
    stored?: Readonly<ModelsStoreEntry>;
    signal: AbortSignal;
    catalogBaseUrl?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<readonly AnyModel[]> {
  const catalogBaseUrl = options.catalogBaseUrl ?? DEFAULT_CATALOG_BASE_URL;
  const fetchImpl = options.fetchImpl ?? fetchWithSession;
  const url = new URL(`/api/models/providers/${encodeURIComponent(providerId)}`, catalogBaseUrl);
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json', 'User-Agent': CATALOG_USER_AGENT },
    signal: options.signal,
  });
  if (response.status === 404 || response.status === 501) {
    return options.stored?.models ?? [];
  }
  if (!response.ok) {
    throw new Error(`Model catalog request failed for ${providerId}: ${response.status}`);
  }
  return parseCatalog(providerId, await response.json());
}

/**
 * Rebuild a static built-in provider through pi-ai's createProvider() with a
 * pi.dev fetchModels overlay. Streams delegate to the original provider, so
 * dispatch behaviour is identical to the built-in catalog.
 */
export function withRemoteCatalog(
  provider: Provider,
  options: { catalogBaseUrl?: string; fetchImpl?: typeof fetch } = {}
): Provider {
  const streams: ProviderStreams = {
    stream: provider.stream as unknown as ProviderStreams['stream'],
    streamSimple: provider.streamSimple as unknown as ProviderStreams['streamSimple'],
  };
  const wrapped = createProvider({
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    headers: provider.headers,
    auth: provider.auth,
    // Baseline must include every type: provider.getModels() is chat-only in
    // pi-ai 0.99, while Plexus also serves image models and (via the media
    // dispatcher) decisions.
    models: provider.getAllModels?.() ?? provider.getModels(),
    filterModels: provider.filterModels,
    filterAllModels: provider.filterAllModels,
    fetchModels: (context) =>
      fetchPiDevCatalog(provider.id, {
        ...options,
        stored: context.stored,
        signal: context.signal,
      }),
    api: streams,
  }) as Provider;
  // createProvider takes images/classifiers as implementation maps, while the
  // Provider instance exposes bound generateImages/classify methods. Forward
  // the originals so the wrapper doesn't drop non-chat dispatch capability.
  if (typeof provider.generateImages === 'function') {
    (wrapped as Provider).generateImages = provider.generateImages.bind(provider);
  }
  if (typeof provider.classify === 'function') {
    (wrapped as Provider).classify = provider.classify.bind(provider);
  }
  return wrapped;
}

// ─── Stores ─────────────────────────────────────────────────────────────────

/** In-memory ModelsStore (fallback when no persistent path is resolvable). */
export class MemoryModelsStore implements ModelsStore {
  private readonly entries = new Map<string, ModelsStoreEntry>();

  async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
    const entry = this.entries.get(providerId);
    return entry ? structuredClone(entry) : undefined;
  }

  async write(providerId: string, entry: ModelsStoreEntry): Promise<void> {
    this.entries.set(providerId, structuredClone(entry));
  }

  async delete(providerId: string): Promise<void> {
    this.entries.delete(providerId);
  }
}

/**
 * File-backed ModelsStore: one JSON object keyed by provider ID. Writes are
 * atomic (tmp + rename) and serialized so concurrent provider refreshes
 * cannot interleave.
 */
export class FileModelsStore implements ModelsStore {
  private entries: Record<string, ModelsStoreEntry> | undefined;
  private loading: Promise<Record<string, ModelsStoreEntry>> | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
    const entry = (await this.load())[providerId];
    return entry ? structuredClone(entry) : undefined;
  }

  async write(providerId: string, entry: ModelsStoreEntry): Promise<void> {
    (await this.load())[providerId] = entry;
    await this.persist();
  }

  async delete(providerId: string): Promise<void> {
    delete (await this.load())[providerId];
    await this.persist();
  }

  private load(): Promise<Record<string, ModelsStoreEntry>> {
    this.loading ??= (async () => {
      try {
        const file = Bun.file(this.filePath);
        this.entries = (await file.exists())
          ? ((await file.json()) as Record<string, ModelsStoreEntry>)
          : {};
      } catch (error) {
        logger.warn(`Model catalog store unreadable, starting empty: ${error}`);
        this.entries = {};
      }
      return this.entries!;
    })();
    return this.loading;
  }

  private persist(): Promise<void> {
    // Recover the chain from a previous rejection: without the catch, one
    // transient failure would leave this.writing rejected and every later
    // write/delete would silently skip its persistence callback. Each caller
    // still receives their own rejection via the returned promise.
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.tmp`;
        await Bun.write(tmp, JSON.stringify(this.entries));
        await rename(tmp, this.filePath);
      });
    return this.writing;
  }
}

/**
 * Default store location: models-store.json next to the SQLite database.
 * Returns undefined for postgres / in-memory databases (caller falls back to
 * the in-memory store). Path resolution mirrors db/client.ts resolvePath.
 */
export function defaultModelsStorePath(
  databaseUrl: string | undefined = process.env.DATABASE_URL
): string | undefined {
  if (!databaseUrl?.startsWith('sqlite://')) return undefined;
  const connStr = databaseUrl.replace('sqlite://', '');
  if (
    connStr === ':memory:' ||
    connStr === 'memory:' ||
    connStr === ':memory:/' ||
    connStr === 'memory:/'
  ) {
    return undefined;
  }
  const dbPath = path.isAbsolute(connStr)
    ? connStr
    : connStr.startsWith('./')
      ? path.resolve(process.cwd(), connStr)
      : path.join(path.resolve(process.cwd(), '../../'), connStr);
  return path.join(path.dirname(dbPath), 'models-store.json');
}

// ─── Catalog ────────────────────────────────────────────────────────────────

export interface ModelCatalogDeps {
  models: MutableModels;
  store: ModelsStore;
  fetchImpl?: typeof fetch;
  catalogBaseUrl?: string;
  now?: () => number;
  /** How often to check for stale providers. Defaults to 15 minutes. */
  refreshIntervalMs?: number;
}

export interface CatalogRefreshResult {
  /** Providers whose refreshModels completed (cache restore counts). */
  refreshed: number;
  /** Per-provider error messages for failed refreshes. */
  errors: Record<string, string>;
}

export interface ModelCatalog {
  /**
   * Wrap static providers with the remote overlay and restore the persisted
   * catalog from the store. When allowNetwork is not false, also kicks off a
   * background pi.dev refresh and schedules periodic re-refreshes (errors
   * are logged, never thrown).
   */
  init(options?: { allowNetwork?: boolean }): Promise<void>;
  /** Stop the periodic re-refresh scheduled by init. */
  dispose(): void;
  /**
   * Restore every provider's persisted overlay, then fetch stale providers
   * from pi.dev (throttled to REMOTE_CATALOG_REFRESH_INTERVAL_MS unless
   * forced).
   */
  refresh(options?: {
    force?: boolean;
    allowNetwork?: boolean;
    signal?: AbortSignal;
  }): Promise<CatalogRefreshResult>;
  /** Sync read of the merged catalog. Returns null for unknown pairs. */
  getModel(provider: string, id: string): Model<Api> | null;
  /** Sync read of the merged catalog, one provider or all. */
  getModels(provider?: string): readonly Model<Api>[];
  /** Sync read of every model type (chat, image, classifier), one provider or all. */
  getAllModels(provider?: string): readonly AnyModel[];
  /** Sync read of one model type, one provider or all. */
  getModelsOfType<TType extends ModelType>(
    type: TType,
    provider?: string
  ): readonly ModelTypeMap[TType][];
}

export function createModelCatalog(deps: ModelCatalogDeps): ModelCatalog {
  const { models, store } = deps;
  const now = deps.now ?? Date.now;
  let wrapped = false;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  const refreshGenerations = new Map<string, number>();
  // checkedAt is only stored on success; this throttles retries of failures.
  const failedAt = new Map<string, number>();

  async function refreshProvider(
    provider: Provider,
    options: {
      allowNetwork: boolean;
      force?: boolean;
      signal: AbortSignal;
      generation: number;
    }
  ): Promise<void> {
    const stored = await store.read(provider.id, { signal: options.signal });
    await provider.refreshModels?.({
      stored: stored ? structuredClone(stored) : undefined,
      allowNetwork: options.allowNetwork,
      force: options.allowNetwork ? options.force : undefined,
      signal: options.signal,
      publish: async (publication: ModelsPublication): Promise<boolean> => {
        if (options.signal.aborted || refreshGenerations.get(provider.id) !== options.generation) {
          return false;
        }
        if (publication.persist === null) {
          await store.delete(provider.id, { signal: options.signal });
        } else if (publication.persist !== undefined) {
          await store.write(provider.id, publication.persist, { signal: options.signal });
        }
        if (options.signal.aborted || refreshGenerations.get(provider.id) !== options.generation) {
          return false;
        }
        publication.update?.();
        return true;
      },
    });
  }

  function wrapProviders(): void {
    if (wrapped) return;
    wrapped = true;
    for (const provider of models.getProviders()) {
      if (SELF_REFRESHING_PROVIDERS.has(provider.id)) continue;
      // createProvider() only exposes refreshModels when the provider was
      // built with its own fetchModels — i.e. it already has a dynamic
      // catalog source. Wrapping it would silently replace its native
      // refresh with ours, so leave already-dynamic providers alone.
      if (typeof provider.refreshModels === 'function') continue;
      if (typeof provider.getModels !== 'function') continue;
      models.setProvider(withRemoteCatalog(provider, deps));
    }
  }

  async function refresh(
    options: { force?: boolean; allowNetwork?: boolean; signal?: AbortSignal } = {}
  ): Promise<CatalogRefreshResult> {
    wrapProviders();
    const allowNetwork = options.allowNetwork ?? true;
    const signal = options.signal ?? new AbortController().signal;
    const errors: Record<string, string> = {};
    let refreshed = 0;
    await Promise.all(
      models.getProviders().map(async (provider) => {
        // Self-refreshing providers manage their own catalog lifecycle
        // (own store, own cadence) — don't drive their refresh here.
        if (SELF_REFRESHING_PROVIDERS.has(provider.id)) return;
        if (typeof provider.refreshModels !== 'function') return;
        const generation = (refreshGenerations.get(provider.id) ?? 0) + 1;
        refreshGenerations.set(provider.id, generation);
        try {
          // Always restore the persisted overlay first.
          await refreshProvider(provider, {
            allowNetwork: false,
            signal,
            generation,
          });
          if (allowNetwork && !signal.aborted) {
            const stored = await store.read(provider.id, { signal });
            const checkedAt = failedAt.get(provider.id) ?? stored?.checkedAt;
            const stale =
              options.force === true ||
              checkedAt === undefined ||
              now() - checkedAt >= REMOTE_CATALOG_REFRESH_INTERVAL_MS;
            if (stale) {
              try {
                await refreshProvider(provider, {
                  allowNetwork: true,
                  force: options.force,
                  signal,
                  generation,
                });
                failedAt.delete(provider.id);
              } catch (error) {
                failedAt.set(provider.id, now());
                throw error;
              }
            }
          }
          refreshed++;
        } catch (error) {
          errors[provider.id] = error instanceof Error ? error.message : String(error);
        }
      })
    );
    return { refreshed, errors };
  }

  function logRefreshOutcome(promise: Promise<CatalogRefreshResult>): void {
    void promise
      .then((result) => {
        const errorCount = Object.keys(result.errors).length;
        if (errorCount > 0) {
          logger.warn(
            `Model catalog refresh completed with ${errorCount} provider error(s): ` +
              Object.entries(result.errors)
                .map(([id, message]) => `${id}: ${message}`)
                .join('; ')
          );
        } else {
          logger.debug(`Model catalog refresh completed (${result.refreshed} providers)`);
        }
      })
      .catch((error) => logger.warn(`Model catalog refresh failed: ${error}`));
  }

  return {
    async init(options: { allowNetwork?: boolean } = {}) {
      wrapProviders();
      // Restore the persisted overlay before serving reads (no network).
      await refresh({ allowNetwork: false });
      if (options.allowNetwork ?? true) {
        logRefreshOutcome(refresh());
        // Models published after startup would otherwise need a restart. The
        // 4h throttle in refresh() still bounds how often pi.dev is hit.
        refreshTimer ??= setInterval(
          () => logRefreshOutcome(refresh()),
          deps.refreshIntervalMs ?? STALENESS_CHECK_INTERVAL_MS
        );
        refreshTimer.unref?.();
      }
    },
    dispose(): void {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = undefined;
      }
    },
    refresh,
    getModel(provider: string, id: string): Model<Api> | null {
      try {
        return models.getModel(provider, id) ?? null;
      } catch {
        return null;
      }
    },
    getModels(provider?: string): readonly Model<Api>[] {
      try {
        return models.getModels(provider);
      } catch {
        return [];
      }
    },
    getAllModels(provider?: string): readonly AnyModel[] {
      try {
        return models.getAllModels(provider);
      } catch {
        return [];
      }
    },
    getModelsOfType<TType extends ModelType>(
      type: TType,
      provider?: string
    ): readonly ModelTypeMap[TType][] {
      try {
        return models.getModelsOfType(type, provider);
      } catch {
        return [];
      }
    },
  };
}

// ─── Singleton + module-level API ───────────────────────────────────────────

let singleton: ModelCatalog | undefined;

export function getModelCatalog(): ModelCatalog {
  singleton ??= createModelCatalog({
    models: builtinModels(),
    store: createDefaultStore(),
  });
  return singleton;
}

export function resetModelCatalogForTesting(): void {
  singleton?.dispose();
  singleton = undefined;
}

function createDefaultStore(): ModelsStore {
  const storePath = defaultModelsStorePath();
  return storePath ? new FileModelsStore(storePath) : new MemoryModelsStore();
}

/** Catalog-aware replacement for pi-ai's static getBuiltinModel. */
export function getCatalogModel(provider: string, modelId: string): Model<Api> | null {
  return getModelCatalog().getModel(provider, modelId);
}

/** Catalog-aware replacement for pi-ai's static getBuiltinModels. */
export function getCatalogModels(provider?: string): readonly Model<Api>[] {
  return getModelCatalog().getModels(provider);
}

/** Catalog-aware read of every model type (chat, image, classifier). */
export function getCatalogAllModels(provider?: string): readonly AnyModel[] {
  return getModelCatalog().getAllModels(provider);
}

/** Catalog-aware read of one model type. */
export function getCatalogModelsOfType<TType extends ModelType>(
  type: TType,
  provider?: string
): readonly ModelTypeMap[TType][] {
  return getModelCatalog().getModelsOfType(type, provider);
}

/** Convenience: image models only. */
export function getCatalogImageModels(provider?: string): readonly ImageModel<ImageApi>[] {
  return getCatalogModelsOfType('image', provider);
}

/** Convenience: classifier models only. */
export function getCatalogClassifierModels(
  provider?: string
): readonly ClassifierModel<ClassifierApi>[] {
  return getCatalogModelsOfType('classifier', provider);
}

/**
 * Startup hook: restore the persisted overlay, then refresh from pi.dev in
 * the background. Set PLEXUS_MODEL_CATALOG_REFRESH=false to disable the
 * network refresh (the persisted overlay still loads).
 */
export async function initModelCatalog(options: { allowNetwork?: boolean } = {}): Promise<void> {
  const allowNetwork = options.allowNetwork ?? process.env.PLEXUS_MODEL_CATALOG_REFRESH !== 'false';
  await getModelCatalog().init({ allowNetwork });
}
