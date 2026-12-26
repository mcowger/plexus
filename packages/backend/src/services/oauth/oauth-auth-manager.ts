import type { OAuthAuth, OAuthCredential, OAuthCredentials } from '@earendil-works/pi-ai';

import { logger } from '../../utils/logger';
import { ConfigService } from '../configuration/config-service';
import { CooldownManager } from '../runtime/cooldown-manager';
import { OAuthAuthenticationError } from './oauth-auth-error';
import { recordOAuthEvent } from './oauth-events';
import { getOAuthProviderAuth, LEGACY_ACCOUNT_ID, type OAuthProvider } from './oauth-providers';
const REFRESH_RETRY_BACKOFF_INITIAL_MS = 60 * 1000;
const REFRESH_RETRY_BACKOFF_MAX_MS = 15 * 60 * 1000;
const ROTATION_TIMEOUT_MS = 30_000;
const PERSISTENCE_RETRY_MS = 60_000;

// Only allow known diagnostic categories across the log and history boundaries.
function refreshFailureReason(error: unknown): string {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    const message = error.message;
    if (/\binvalid_grant\b/i.test(message)) return 'invalid_grant';
    if (/\binvalid_refresh_token\b/i.test(message)) return 'invalid_refresh_token';
    if (message.startsWith('OAuth: refresh returned incomplete credentials'))
      return 'incomplete_credentials';
    const status = message.match(/(?:HTTP |status=)(\d{3})\b/i)?.[1];
    if (status) return `http_${status}`;
    const code = 'code' in error ? String(error.code) : '';
    const diagnostic = `${error.name} ${code} ${message}`;
    if (/ENOTFOUND|EAI_AGAIN|DNSException/i.test(diagnostic)) return 'dns_error';
    if (/ETIMEDOUT|timeout|timed out/i.test(diagnostic)) return 'timeout';
    if (/TLS|SSL|certificate|CERT_/i.test(diagnostic)) return 'tls_error';
    if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH/i.test(diagnostic))
      return 'connection_error';
  }
  return 'refresh_error';
}

// Anthropic rate-limits its shared OAuth token endpoint independently of the
// account being refreshed. Keep pooled-seat rotations out of the same burst.
const PROVIDER_REFRESH_MIN_INTERVAL_MS: Readonly<Record<string, number>> = {
  anthropic: 30 * 1000,
};

function waitForDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Request aborted', 'AbortError'));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason ?? new DOMException('Request aborted', 'AbortError'));
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForPromise<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Request aborted', 'AbortError'));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('Request aborted', 'AbortError'));
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      }
    );
  });
}

export const DEFAULT_OAUTH_EXPIRY_BUFFER_MS = 60 * 1000;

export interface GetApiKeyOptions {
  refreshIfOlderThanMs?: number;
  refreshIfExpiringWithinMs?: number;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}

export class OAuthAuthManager {
  private static instance: OAuthAuthManager;
  // In-memory cache for fast lookups
  private authData: Record<string, { accounts: Record<string, OAuthCredentials> }> = {};
  private initPromise: Promise<void>;
  private readonly lastRefreshAt = new Map<string, number>();
  private readonly pendingWrites = new Map<string, number>();
  private storageTail = Promise.resolve();

  // Serialize DB snapshots and writes, never the upstream token request.
  private withStorage<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.storageTail.then(operation);
    this.storageTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  private readonly refreshPromises = new Map<string, Promise<OAuthCredentials>>();
  private readonly providerRefreshTails = new Map<string, Promise<void>>();
  private readonly lastProviderRefreshAttemptAt = new Map<string, number>();
  private readonly refreshBackoffs = new Map<
    string,
    { consecutiveFailures: number; retryAt: number }
  >();

  private constructor() {
    this.initPromise = this.reload();
  }

  static getInstance(): OAuthAuthManager {
    if (!this.instance) {
      this.instance = new OAuthAuthManager();
    }
    return this.instance;
  }

  static resetForTesting(): void {
    this.instance = undefined as unknown as OAuthAuthManager;
  }

  async initialize(): Promise<void> {
    await this.initPromise;
  }

  private async loadFromDatabaseAsync(): Promise<void> {
    try {
      const configService = ConfigService.getInstance();
      const providers = await configService.getAllOAuthProviders();
      const newAuthData: Record<string, { accounts: Record<string, OAuthCredentials> }> = {};
      const timestamps = new Map<string, number>();

      for (const { providerType, accountId } of providers) {
        const creds = await configService.getOAuthCredentials(providerType, accountId);
        if (creds) {
          if (!newAuthData[providerType]) {
            newAuthData[providerType] = { accounts: {} };
          }
          logger.debug(
            `OAuth: Loading ${providerType}/${accountId} from DB — ` +
              `access=${creds.accessToken ? `present(${creds.accessToken.length} chars)` : 'MISSING'}, ` +
              `refresh=${creds.refreshToken ? `present(${creds.refreshToken.length} chars)` : 'MISSING'}, ` +
              `expires=${creds.expiresAt} (${creds.expiresAt > Date.now() ? 'valid' : 'EXPIRED'})`
          );
          const key = `${providerType}/${accountId}`;
          const cached = this.authData[providerType]?.accounts[accountId];
          const unchanged =
            cached &&
            cached.access === creds.accessToken &&
            cached.refresh === creds.refreshToken &&
            cached.expires === creds.expiresAt &&
            cached.enterpriseUrl === creds.enterpriseUrl;
          newAuthData[providerType].accounts[accountId] = unchanged
            ? cached
            : ({
                type: 'oauth',
                access: creds.accessToken,
                refresh: creds.refreshToken,
                enterpriseUrl: creds.enterpriseUrl,
                expires: creds.expiresAt,
              } as OAuthCredentials);
          timestamps.set(
            key,
            creds.updatedAt ?? (unchanged ? this.lastRefreshAt.get(key) : undefined) ?? Date.now()
          );
        } else {
          logger.warn(`OAuth: No credentials found in DB for ${providerType}/${accountId}`);
        }
      }

      // A rotated refresh token may already have invalidated the stored one.
      for (const key of this.pendingWrites.keys()) {
        const separator = key.indexOf('/');
        const provider = key.slice(0, separator);
        const id = key.slice(separator + 1);
        (newAuthData[provider] ??= { accounts: {} }).accounts[id] =
          this.authData[provider]!.accounts[id]!;
        timestamps.set(key, this.lastRefreshAt.get(key)!);
      }
      this.lastRefreshAt.clear();
      for (const [key, at] of timestamps) this.lastRefreshAt.set(key, at);
      this.authData = newAuthData;

      const totalAccounts = Object.values(newAuthData).reduce(
        (sum, p) => sum + Object.keys(p.accounts).length,
        0
      );
      if (totalAccounts > 0) {
        logger.debug(`OAuth: Loaded ${totalAccounts} credential(s) from database`);
      }
    } catch (error: any) {
      // If the oauth_credentials table doesn't exist yet (e.g. pre-migration or test environment),
      // treat as empty — don't crash startup.
      if (error?.message?.includes('no such table')) {
        logger.debug('OAuth: oauth_credentials table not yet available, starting with empty state');
        return;
      }
      logger.error('OAuth: Failed to load from database:', error);
      throw error;
    }
  }

  private async saveToDatabase(
    provider: OAuthProvider,
    accountId: string,
    credentials: OAuthCredentials,
    lastLoginAt?: number
  ): Promise<void> {
    try {
      const configService = ConfigService.getInstance();
      logger.debug(
        `OAuth: Saving ${provider}/${accountId} to DB — ` +
          `access=${credentials.access ? `present(${credentials.access.length} chars)` : 'MISSING'}, ` +
          `refresh=${credentials.refresh ? `present(${credentials.refresh.length} chars)` : 'MISSING'}, ` +
          `expires=${credentials.expires}`
      );
      await configService.setOAuthCredentials(provider, accountId, {
        accessToken: credentials.access,
        refreshToken: credentials.refresh,
        enterpriseUrl: credentials.enterpriseUrl as string | undefined,
        expiresAt: credentials.expires,
        lastLoginAt,
      });
    } catch (error: any) {
      logger.error(`OAuth: Failed to save credentials for ${provider}/${accountId}`);
      await recordOAuthEvent(provider, accountId, 'persistence_failed', {
        expiresAt: credentials.expires,
      });
      throw error;
    }
  }

  private async persistRotation(
    provider: OAuthProvider,
    accountId: string,
    credentials: OAuthCredentials
  ): Promise<void> {
    const key = `${provider}/${accountId}`;
    try {
      await this.saveToDatabase(provider, accountId, credentials);
    } catch {
      this.pendingWrites.set(key, Date.now() + PERSISTENCE_RETRY_MS);
      return;
    }
    const recovered = this.pendingWrites.delete(key);
    await recordOAuthEvent(provider, accountId, recovered ? 'persistence_recovered' : 'refresh', {
      expiresAt: credentials.expires,
    });
  }

  private resolveAccountId(provider: OAuthProvider, accountId?: string | null): string | null {
    const trimmed = accountId?.trim();
    if (trimmed) {
      return trimmed;
    }

    const providerRecord = this.authData[provider];
    if (!providerRecord) {
      return null;
    }

    if (providerRecord.accounts[LEGACY_ACCOUNT_ID]) {
      return LEGACY_ACCOUNT_ID;
    }

    const accountIds = Object.keys(providerRecord.accounts);
    if (accountIds.length === 1) {
      return accountIds[0] ?? null;
    }

    return null;
  }

  async setCredentials(
    provider: OAuthProvider,
    accountId: string,
    credentials: OAuthCredentials
  ): Promise<void> {
    if (!accountId?.trim()) {
      throw new Error('OAuth: accountId is required to store credentials');
    }

    // A completed login must survive a restart before the account becomes
    // visible in memory (and before the session reports success).
    await this.withStorage(async () => {
      await this.saveToDatabase(provider, accountId, credentials, Date.now());

      if (!this.authData[provider]) {
        this.authData[provider] = { accounts: {} };
      }

      this.authData[provider].accounts[accountId] = {
        type: 'oauth',
        ...credentials,
      } as OAuthCredentials;
      const refreshKey = `${provider}/${accountId}`;
      this.lastRefreshAt.set(refreshKey, Date.now());
      this.pendingWrites.delete(refreshKey);
      this.refreshBackoffs.delete(refreshKey);
      this.refreshPromises.delete(refreshKey);
      await CooldownManager.getInstance().clearOAuthCooldown(provider, accountId);
      await recordOAuthEvent(provider, accountId, 'login', { expiresAt: credentials.expires });
    });
  }

  async getApiKey(
    provider: OAuthProvider,
    accountId?: string | null,
    options: GetApiKeyOptions = {}
  ): Promise<string> {
    const providerRecord = this.authData[provider];
    if (!providerRecord) {
      throw new OAuthAuthenticationError(
        `OAuth: Not authenticated for provider '${provider}'. Please run OAuth login for this provider.`,
        0
      );
    }

    const resolvedAccountId = this.resolveAccountId(provider, accountId);
    if (!resolvedAccountId) {
      throw new OAuthAuthenticationError(
        `OAuth: accountId is required to resolve credentials for provider '${provider}'.`,
        0
      );
    }

    const credentials = providerRecord.accounts?.[resolvedAccountId];
    if (!credentials) {
      throw new OAuthAuthenticationError(
        `OAuth: Not authenticated for provider '${provider}' and account '${resolvedAccountId}'. ` +
          `Please run OAuth login for this account.`,
        0
      );
    }

    const descriptor = getOAuthProviderAuth(provider);
    if (!descriptor) {
      throw new Error(`OAuth: provider '${provider}' does not support OAuth login.`);
    }

    const refreshKey = `${provider}/${resolvedAccountId}`;
    const repairAt = this.pendingWrites.get(refreshKey);
    if (repairAt !== undefined && Date.now() >= repairAt) {
      // Claim the retry before yielding so concurrent requests keep using the rotated token.
      this.pendingWrites.set(refreshKey, Infinity);
      void this.withStorage(async () => {
        if (this.getCredentials(provider, resolvedAccountId) === credentials) {
          await this.persistRotation(provider, resolvedAccountId, credentials);
        }
      });
    }
    const now = Date.now();
    let current = credentials;
    const lastRefresh = this.lastRefreshAt.get(refreshKey);
    const expiryBufferMs =
      options.refreshIfExpiringWithinMs !== undefined
        ? Math.max(0, options.refreshIfExpiringWithinMs)
        : DEFAULT_OAUTH_EXPIRY_BUFFER_MS;
    const isExpiredOrExpiring = current.expires - expiryBufferMs <= now;
    const refreshRequested =
      options.forceRefresh === true ||
      isExpiredOrExpiring ||
      (options.refreshIfOlderThanMs !== undefined &&
        (lastRefresh === undefined || now - lastRefresh >= options.refreshIfOlderThanMs));

    if (refreshRequested) {
      const signal = options.signal ?? new AbortController().signal;
      const backoff = this.refreshBackoffs.get(refreshKey);
      if (backoff && backoff.retryAt > now) {
        if (options.forceRefresh || current.expires <= now) {
          await CooldownManager.getInstance().setOAuthCooldown(
            provider,
            resolvedAccountId,
            backoff.retryAt
          );
          throw new OAuthAuthenticationError(
            `OAuth: refresh for ${provider}/${resolvedAccountId} is backed off until ` +
              `${new Date(backoff.retryAt).toISOString()} after a previous failure.`,
            backoff.retryAt
          );
        }
        logger.warn(
          `OAuth: Skipping proactive refresh for ${provider}/${resolvedAccountId} during ` +
            `refresh backoff; continuing with the still-valid access token.`
        );
      } else {
        try {
          let refreshPromise = this.refreshPromises.get(refreshKey);
          if (!refreshPromise) {
            refreshPromise = this.refreshCredentials(
              provider,
              resolvedAccountId,
              descriptor.oauth.refresh,
              current,
              refreshKey,
              signal
            );
            this.refreshPromises.set(refreshKey, refreshPromise);
            const release = () => {
              if (this.refreshPromises.get(refreshKey) === refreshPromise) {
                this.refreshPromises.delete(refreshKey);
              }
            };
            void refreshPromise.then(release, release);
          }
          current = await waitForPromise(refreshPromise, signal);
        } catch (error) {
          // Cancellation belongs to the caller and must not be converted into a
          // successful auth lookup using the old token.
          if (signal.aborted) throw error;

          // Proactive rotation is best-effort. If the access token is still
          // valid, keep serving instead of turning a transient token-endpoint
          // failure into an immediate provider outage.
          if (options.forceRefresh || current.expires <= Date.now()) {
            if (
              error instanceof OAuthAuthenticationError &&
              this.refreshBackoffs.get(refreshKey)?.retryAt === error.retryAt
            ) {
              await CooldownManager.getInstance().setOAuthCooldown(
                provider,
                resolvedAccountId,
                error.retryAt
              );
            }
            throw error;
          }
          logger.warn(
            `OAuth: Proactive refresh failed for ${provider}/${resolvedAccountId}; ` +
              `continuing with the still-valid access token.`
          );
        }
      }
    } else {
      logger.debug(
        `OAuth: getApiKey for ${provider}/${resolvedAccountId} — token was NOT refreshed (not expired).`
      );
    }

    const auth = await descriptor.oauth.toAuth({ ...current, type: 'oauth' } as OAuthCredential);
    if (!auth.apiKey) {
      throw new OAuthAuthenticationError(
        `OAuth: could not derive an API key for provider '${provider}' and account '${resolvedAccountId}'.`,
        0
      );
    }

    return auth.apiKey;
  }

  async forceRefresh(
    provider: OAuthProvider,
    accountId?: string | null,
    signal?: AbortSignal
  ): Promise<string> {
    return this.getApiKey(provider, accountId, { forceRefresh: true, signal });
  }

  async getBaseUrl(
    provider: OAuthProvider,
    accountId?: string | null
  ): Promise<string | undefined> {
    const credentials = this.getCredentials(provider, accountId);
    if (!credentials) return undefined;
    const descriptor = getOAuthProviderAuth(provider);
    if (!descriptor) throw new Error(`OAuth: unknown provider '${provider}'.`);
    const auth = await descriptor.oauth.toAuth({
      ...credentials,
      type: 'oauth',
    } as OAuthCredential);
    return auth.baseUrl;
  }

  private async refreshCredentials(
    provider: OAuthProvider,
    accountId: string,
    refresh: OAuthAuth['refresh'],
    credentials: OAuthCredentials,
    refreshKey: string,
    signal: AbortSignal
  ): Promise<OAuthCredentials> {
    let started = false;
    try {
      const refreshed = await this.runProviderRefresh(
        provider,
        () => {
          // Once sent, rotation belongs to the account, not the initiating request.
          started = true;
          return refresh(
            { ...credentials, type: 'oauth' } as OAuthCredential,
            AbortSignal.timeout(ROTATION_TIMEOUT_MS)
          );
        },
        signal
      );
      if (!refreshed.access || !Number.isFinite(refreshed.expires)) {
        throw new Error(
          `OAuth: refresh returned incomplete credentials for ${provider}/${accountId}`
        );
      }
      const current = {
        ...refreshed,
        refresh: refreshed.refresh || credentials.refresh,
      } as OAuthCredentials;
      logger.debug(
        `OAuth: getApiKey for ${provider}/${accountId} — token WAS refreshed. ` +
          `new_refresh=${current.refresh ? `present(${current.refresh.length} chars)` : 'MISSING'}`
      );
      return this.withStorage(async () => {
        const active = this.getCredentials(provider, accountId);
        if (!active)
          throw new OAuthAuthenticationError('OAuth credentials removed during refresh', 0);
        if (active !== credentials) return active;
        this.authData[provider]!.accounts[accountId] = current;
        this.lastRefreshAt.set(refreshKey, Date.now());
        this.refreshBackoffs.delete(refreshKey);
        await this.persistRotation(provider, accountId, current);
        await CooldownManager.getInstance().clearOAuthCooldown(provider, accountId);
        return current;
      });
    } catch (error) {
      if (!started && signal.aborted) throw error;
      const active = this.getCredentials(provider, accountId);
      if (!active)
        throw new OAuthAuthenticationError('OAuth credentials removed during refresh', 0);
      if (active !== credentials) return active;

      const previousFailures = this.refreshBackoffs.get(refreshKey)?.consecutiveFailures ?? 0;
      const consecutiveFailures = previousFailures + 1;
      const delayMs = Math.min(
        REFRESH_RETRY_BACKOFF_INITIAL_MS * 2 ** (consecutiveFailures - 1),
        REFRESH_RETRY_BACKOFF_MAX_MS
      );
      const retryAt = Date.now() + delayMs;
      this.refreshBackoffs.set(refreshKey, { consecutiveFailures, retryAt });
      const reason = refreshFailureReason(error);
      await recordOAuthEvent(provider, accountId, 'refresh_failed', {
        retryAt,
        reason,
        expiresAt: credentials.expires,
      });
      logger.warn(
        `OAuth: Refresh failed for ${provider}/${accountId} (${reason}); backing off for ` +
          `${Math.round(delayMs / 1000)}s before another token-endpoint attempt.`
      );
      throw new OAuthAuthenticationError(
        `OAuth: refresh failed for ${provider}/${accountId}: ${reason.replace(/^http_/, 'HTTP ')}`,
        retryAt
      );
    }
  }

  private async runProviderRefresh<T>(
    provider: OAuthProvider,
    operation: () => Promise<T>,
    signal: AbortSignal
  ): Promise<T> {
    const previous = this.providerRefreshTails.get(provider) ?? Promise.resolve();
    const refresh = (async () => {
      await previous;
      if (signal.aborted) {
        throw signal.reason ?? new DOMException('Request aborted', 'AbortError');
      }
      const minIntervalMs = PROVIDER_REFRESH_MIN_INTERVAL_MS[provider] ?? 0;
      const lastAttemptAt = this.lastProviderRefreshAttemptAt.get(provider) ?? 0;
      const delayMs = Math.max(0, minIntervalMs - (Date.now() - lastAttemptAt));
      if (delayMs > 0) {
        logger.info(
          `OAuth: Spacing pooled ${provider} credential refresh by ` +
            `${Math.round(delayMs / 1000)}s.`
        );
        await waitForDelay(delayMs, signal);
      }
      this.lastProviderRefreshAttemptAt.set(provider, Date.now());
      return await operation();
    })();
    const tail = refresh.then(
      () => undefined,
      () => undefined
    );
    this.providerRefreshTails.set(provider, tail);
    void tail.then(() => {
      if (this.providerRefreshTails.get(provider) === tail) {
        this.providerRefreshTails.delete(provider);
      }
    });

    return refresh;
  }

  getCredentials(provider: OAuthProvider, accountId?: string | null): OAuthCredentials | null {
    const resolvedAccountId = this.resolveAccountId(provider, accountId);
    if (!resolvedAccountId) {
      return null;
    }
    return this.authData[provider]?.accounts?.[resolvedAccountId] ?? null;
  }

  hasProvider(provider: OAuthProvider, accountId?: string | null): boolean {
    if (accountId?.trim()) {
      return !!this.authData[provider]?.accounts?.[accountId.trim()];
    }

    const providerRecord = this.authData[provider];
    return !!providerRecord && Object.keys(providerRecord.accounts).length > 0;
  }

  async deleteCredentials(provider: OAuthProvider, accountId: string): Promise<boolean> {
    if (!accountId?.trim()) {
      return false;
    }

    const providerRecord = this.authData[provider];
    if (!providerRecord?.accounts?.[accountId]) {
      return false;
    }

    return this.withStorage(async () => {
      try {
        await ConfigService.getInstance().deleteOAuthCredentials(provider, accountId);
      } catch (error: any) {
        if (!error?.message?.includes('no such table')) {
          throw error;
        }
      }

      const removed = this.evictCredentials(provider, accountId);
      if (removed) await recordOAuthEvent(provider, accountId, 'deleted');
      return removed;
    });
  }

  /**
   * Memory-only eviction for credentials whose database row is already gone
   * (e.g. provider cascade-delete). Never touches persistence, so post-commit
   * cleanup cannot fail the request.
   */
  evictCredentials(provider: OAuthProvider, accountId: string): boolean {
    const id = accountId?.trim();
    if (!id) {
      return false;
    }

    const providerRecord = this.authData[provider];
    if (!providerRecord?.accounts?.[id]) {
      return false;
    }

    delete providerRecord.accounts[id];
    const refreshKey = `${provider}/${id}`;
    this.lastRefreshAt.delete(refreshKey);
    this.pendingWrites.delete(refreshKey);
    this.refreshPromises.delete(refreshKey);
    this.refreshBackoffs.delete(refreshKey);
    if (Object.keys(providerRecord.accounts).length === 0) {
      delete this.authData[provider];
    }

    return true;
  }

  async reload(): Promise<void> {
    await this.withStorage(() => this.loadFromDatabaseAsync());
  }
}
