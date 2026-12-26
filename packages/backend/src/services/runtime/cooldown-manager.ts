import {
  cooldownMatchesModel,
  isModelScopeCooldownKey,
  isQuotaCooldownExempt,
} from '@plexus/shared';
import { and, desc, eq, lt, sql } from 'drizzle-orm';

import { getConfig } from '../../config';
import { getDatabase, getSchema } from '../../db/client';
import { DEADLINE_EXPIRED_PATTERNS } from '../../utils/constants';
import { logger } from '../../utils/logger';
import { DebugManager } from '../observability/debug-manager';
import { getCurrentRequestId } from '../observability/request-context';

export interface Target {
  provider: string;
  model: string;
}

interface CooldownEntry {
  expiry: number;
  consecutiveFailures: number;
  lastError?: string;
}

interface OAuthCooldownEntry {
  providerType: string;
  accountId: string;
  retryAt: number;
}

// Storage-only provider value for OAuth auth rows; their model column holds the
// [providerType, accountId] pair, so they never collide with provider cooldowns.
const OAUTH_COOLDOWN_PROVIDER = '@oauth-auth';
const OAUTH_COOLDOWN_REASON = 'OAuth authentication unavailable';

// Auth failures that used to be recorded as ordinary target cooldowns.
const LEGACY_OAUTH_AUTH_ERROR =
  /OAuth: (Not authenticated for provider |refresh for \S+ is backed off |could not derive an API key for provider |refresh returned incomplete credentials for )|\btoken refresh request failed\b|\binvalid_grant\b/i;

export class CooldownManager {
  private static instance: CooldownManager;
  private cooldowns: Map<string, CooldownEntry> = new Map();
  private oauthCooldowns: Map<string, OAuthCooldownEntry> = new Map();
  private db: ReturnType<typeof getDatabase> | null = null;
  private schema: any = null;

  private constructor() {}

  public static getInstance(): CooldownManager {
    if (!CooldownManager.instance) {
      CooldownManager.instance = new CooldownManager();
    }
    return CooldownManager.instance;
  }

  /** For testing only */
  public static resetForTesting(): void {
    CooldownManager.instance = undefined as any;
  }

  private ensureDb() {
    if (!this.db) {
      this.db = getDatabase();
      this.schema = getSchema();
    }
    return this.db;
  }

  public async loadFromStorage() {
    try {
      const db = this.ensureDb();
      const now = Date.now();

      await db
        .delete(this.schema.providerCooldowns)
        .where(lt(this.schema.providerCooldowns.expiry, now));

      const rows = await db
        .select()
        .from(this.schema.providerCooldowns)
        .where(sql`${this.schema.providerCooldowns.expiry} >= ${now}`);

      this.cooldowns.clear();
      for (const row of rows) {
        if (row.provider === OAUTH_COOLDOWN_PROVIDER) {
          // A value set in memory during startup is newer than the stored one.
          if (!this.oauthCooldowns.has(row.model)) {
            const [providerType, accountId] = JSON.parse(row.model) as [string, string];
            this.oauthCooldowns.set(row.model, {
              providerType,
              accountId,
              retryAt: row.expiry,
            });
          }
          continue;
        }
        const key = CooldownManager.makeCooldownKey(row.provider, row.model || '');
        this.cooldowns.set(key, {
          expiry: row.expiry,
          consecutiveFailures: row.consecutiveFailures || 0,
          lastError: row.lastError ?? undefined,
        });
      }
      logger.debug(`Loaded ${this.cooldowns.size} active cooldowns from storage`);
      await this.pruneDisabledProviders();
    } catch (e) {
      logger.error('Failed to load cooldowns from storage', e);
    }
  }

  private static makeCooldownKey(provider: string, model: string): string {
    return `${provider}:${model}`;
  }

  private static parseCooldownKey(key: string): {
    provider: string;
    model: string;
  } {
    const sep = key.indexOf(':');
    if (sep === -1) return { provider: key, model: '' };
    return { provider: key.slice(0, sep), model: key.slice(sep + 1) };
  }

  /** The OAuth account a configured provider authenticates with, if it is an OAuth provider. */
  private getOAuthKey(provider: string): string | undefined {
    try {
      const config = getConfig().providers?.[provider];
      if (!config) return undefined;
      const baseUrl = config.api_base_url;
      if (
        !config.oauth_provider &&
        !(typeof baseUrl === 'string' && baseUrl.startsWith('oauth://'))
      ) {
        return undefined;
      }
      return JSON.stringify([
        config.oauth_provider || provider,
        config.oauth_account?.trim() || provider,
      ]);
    } catch {
      return undefined;
    }
  }

  private getConfiguredProviders(): string[] {
    try {
      return Object.keys(getConfig().providers ?? {});
    } catch {
      return [];
    }
  }

  /**
   * Blocks every provider using this OAuth account until `retryAt`, including
   * quota-exempt models. Independent of quota and request-failure cooldowns.
   */
  public async setOAuthCooldown(
    providerType: string,
    accountId: string,
    retryAt: number
  ): Promise<void> {
    const key = JSON.stringify([providerType, accountId]);
    if (this.oauthCooldowns.get(key)?.retryAt === retryAt) return;
    this.oauthCooldowns.set(key, { providerType, accountId, retryAt });
    logger.warn(
      `OAuth ${providerType} account '${accountId}' unavailable until ${new Date(retryAt).toISOString()}`
    );

    try {
      const db = this.ensureDb();
      await db
        .insert(this.schema.providerCooldowns)
        .values({
          provider: OAUTH_COOLDOWN_PROVIDER,
          model: key,
          expiry: retryAt,
          consecutiveFailures: 0,
          createdAt: Date.now(),
          lastError: OAUTH_COOLDOWN_REASON,
        })
        .onConflictDoUpdate({
          target: [this.schema.providerCooldowns.provider, this.schema.providerCooldowns.model],
          set: { expiry: retryAt },
        });
    } catch (e) {
      logger.error(
        `Failed to persist OAuth cooldown for ${providerType} account '${accountId}'`,
        e
      );
    }
  }

  /**
   * Lifts the auth cooldown after recovery, along with target cooldowns that
   * older releases recorded for the same auth failure. Other cooldowns remain.
   */
  public async clearOAuthCooldown(providerType: string, accountId: string): Promise<void> {
    const oauthKey = JSON.stringify([providerType, accountId]);
    await this.deleteOAuthCooldown(oauthKey);

    for (const [key, entry] of this.cooldowns) {
      if (!entry.lastError || !LEGACY_OAUTH_AUTH_ERROR.test(entry.lastError)) continue;
      const { provider, model } = CooldownManager.parseCooldownKey(key);
      if (this.getOAuthKey(provider) === oauthKey) await this.clearCooldownEntry(provider, model);
    }
  }

  private async deleteOAuthCooldown(key: string): Promise<void> {
    if (!this.oauthCooldowns.delete(key)) return;
    try {
      const db = this.ensureDb();
      await db
        .delete(this.schema.providerCooldowns)
        .where(
          and(
            eq(this.schema.providerCooldowns.provider, OAUTH_COOLDOWN_PROVIDER),
            eq(this.schema.providerCooldowns.model, key)
          )
        );
    } catch (e) {
      logger.error('Failed to clear OAuth cooldown', e);
    }
  }

  private async clearCooldownEntry(provider: string, model: string): Promise<void> {
    this.cooldowns.delete(CooldownManager.makeCooldownKey(provider, model));
    try {
      const db = this.ensureDb();
      await db
        .delete(this.schema.providerCooldowns)
        .where(
          and(
            eq(this.schema.providerCooldowns.provider, provider),
            eq(this.schema.providerCooldowns.model, model)
          )
        );
    } catch (e) {
      logger.error(`Failed to delete cooldowns for ${provider}:${model}`, e);
    }
  }

  public getModelScopeCooldownKeys(provider: string): string[] {
    const scopeKeys: string[] = [];
    for (const key of this.cooldowns.keys()) {
      const parsed = CooldownManager.parseCooldownKey(key);
      if (parsed.provider === provider && isModelScopeCooldownKey(parsed.model)) {
        scopeKeys.push(parsed.model);
      }
    }
    return scopeKeys;
  }

  private isCooldownDisabledForProvider(provider: string): boolean {
    try {
      const config = getConfig();
      return config.providers?.[provider]?.disable_cooldown === true;
    } catch {
      return false;
    }
  }

  public isQuotaCooldownExemptTarget(provider: string, model: string | undefined): boolean {
    try {
      return isQuotaCooldownExempt(getConfig().providers?.[provider]?.models, model);
    } catch {
      return false;
    }
  }

  private isStallCooldownEnabledForProvider(provider: string): boolean {
    try {
      const config = getConfig();
      if (config.providers?.[provider]?.stall_cooldown === true) return true;
      return config.stall?.stallCooldown === true;
    } catch {
      return false;
    }
  }

  public async markProviderStallFailure(
    provider: string,
    model: string,
    lastError?: string
  ): Promise<void> {
    if (!this.isStallCooldownEnabledForProvider(provider)) {
      logger.debug(
        `Skipping stall cooldown for provider '${provider}' model '${model}' (stall_cooldown not enabled)`
      );
      return;
    }
    await this.markProviderFailure(provider, model, undefined, lastError);
  }

  public async pruneDisabledProviders(): Promise<void> {
    let providers: string[];
    try {
      providers = Object.entries(getConfig().providers ?? {})
        .filter(([, config]) => config.disable_cooldown === true)
        .map(([provider]) => provider);
    } catch {
      return;
    }

    for (const key of this.cooldowns.keys()) {
      const { provider } = CooldownManager.parseCooldownKey(key);
      if (providers.includes(provider)) this.cooldowns.delete(key);
    }

    try {
      const db = this.ensureDb();
      for (const provider of providers) {
        await db
          .delete(this.schema.providerCooldowns)
          .where(eq(this.schema.providerCooldowns.provider, provider));
      }
    } catch (e) {
      logger.error('Failed to prune disabled provider cooldowns from DB', e);
    }
  }

  /** For testing only */
  public static resetInstance(): void {
    CooldownManager.instance = undefined as any;
  }

  /**
   * Calculate exponential backoff duration using formula:
   * C(n) = min(C_max, C_0 * 2^n)
   *
   * Where:
   * - n = consecutive failures (0-indexed, so first failure is n=0)
   * - C_0 = initial cooldown in milliseconds
   * - C_max = max cooldown in milliseconds
   */
  private calculateCooldownDuration(consecutiveFailures: number): number {
    try {
      const config = getConfig();
      const cooldownConfig = config.cooldown;
      const initialMinutes = cooldownConfig?.initialMinutes ?? 2;
      const maxMinutes = cooldownConfig?.maxMinutes ?? 300;

      const initialMs = initialMinutes * 60 * 1000;
      const maxMs = maxMinutes * 60 * 1000;

      // C(n) = min(C_max, C_0 * 2^n)
      const exponentialMs = initialMs * Math.pow(2, consecutiveFailures);
      const durationMs = Math.min(maxMs, exponentialMs);

      return durationMs;
    } catch (e) {
      // Fallback if config not loaded yet
      const initialMs = 2 * 60 * 1000; // 2 minutes
      const maxMs = 300 * 60 * 1000; // 5 hours
      const exponentialMs = initialMs * Math.pow(2, consecutiveFailures);
      return Math.min(maxMs, exponentialMs);
    }
  }

  public async markProviderFailure(
    provider: string,
    model: string,
    durationMs?: number,
    lastError?: string
  ): Promise<boolean> {
    if (this.isCooldownDisabledForProvider(provider)) {
      logger.debug(
        `Skipping cooldown for provider '${provider}' model '${model}' (disable_cooldown=true)`
      );
      return false;
    }

    if (
      lastError &&
      DEADLINE_EXPIRED_PATTERNS.some((p) => lastError.toLowerCase().includes(p.toLowerCase()))
    ) {
      logger.debug(
        `Skipping cooldown for provider '${provider}' model '${model}' (deadline expired error)`
      );
      return false;
    }

    const key = CooldownManager.makeCooldownKey(provider, model);
    const existingEntry = this.cooldowns.get(key);
    const consecutiveFailures = (existingEntry?.consecutiveFailures || 0) + 1;

    // Calculate duration using exponential backoff if not provided (e.g., from 429 parser)
    const duration = durationMs || this.calculateCooldownDuration(consecutiveFailures - 1);
    const expiry = Date.now() + duration;

    this.cooldowns.set(key, { expiry, consecutiveFailures, lastError });

    // In capture-on-error mode, persist the triggering request's debug trace.
    // Resolved from the async-local context since this path has no requestId;
    // no-op when the mode is off or outside a request context (e.g. probes).
    DebugManager.getInstance().markForcePersist(getCurrentRequestId());

    logger.warn(
      `Provider '${provider}' model '${model}' placed on cooldown for ${duration / 1000}s ` +
        `(failure #${consecutiveFailures}) until ${new Date(expiry).toISOString()}`
    );

    try {
      const db = this.ensureDb();
      await db
        .insert(this.schema.providerCooldowns)
        .values({
          provider,
          model,
          expiry,
          consecutiveFailures,
          createdAt: Date.now(),
          lastError: lastError ?? null,
        })
        .onConflictDoUpdate({
          target: [this.schema.providerCooldowns.provider, this.schema.providerCooldowns.model],
          set: {
            expiry,
            consecutiveFailures,
            lastError: lastError ?? null,
          },
        });
    } catch (e) {
      logger.error(`Failed to persist cooldown for ${provider}:${model}`, e);
    }
    // Configuration can change while the persistence operation is in flight.
    if (this.isCooldownDisabledForProvider(provider)) {
      await this.pruneDisabledProviders();
      return false;
    }
    return true;
  }

  public async markProviderSuccess(provider: string, model: string): Promise<void> {
    const key = CooldownManager.makeCooldownKey(provider, model);
    const existingEntry = this.cooldowns.get(key);

    if (!existingEntry) {
      // No cooldown entry, nothing to reset
      return;
    }

    // Reset consecutive failures to 0 and remove the entry entirely
    this.cooldowns.delete(key);

    if (existingEntry.consecutiveFailures > 0) {
      logger.info(
        `Provider '${provider}' model '${model}' succeeded - resetting failure count (was ${existingEntry.consecutiveFailures})`
      );
    }

    try {
      const db = this.ensureDb();
      await db
        .delete(this.schema.providerCooldowns)
        .where(
          and(
            eq(this.schema.providerCooldowns.provider, provider),
            eq(this.schema.providerCooldowns.model, model)
          )
        );
    } catch (e) {
      logger.error(`Failed to clear cooldown for ${provider}:${model}`, e);
    }
  }

  private getEntryState(
    provider: string,
    model: string
  ): { state: 'healthy' } | { state: 'cooling_down' } | { state: 'expired'; entry: CooldownEntry } {
    const key = CooldownManager.makeCooldownKey(provider, model);
    const entry = this.cooldowns.get(key);
    if (!entry || entry.expiry === 0) return { state: 'healthy' };
    if (Date.now() > entry.expiry) return { state: 'expired', entry };
    return { state: 'cooling_down' };
  }

  private async clearExpiredEntry(
    provider: string,
    model: string,
    entry: CooldownEntry
  ): Promise<void> {
    const key = CooldownManager.makeCooldownKey(provider, model);
    // Cooldown just expired — keep the failure count so the next failure escalates correctly,
    // but mark expiry as 0 so we stop treating it as actively cooling down.
    this.cooldowns.set(key, {
      expiry: 0,
      consecutiveFailures: entry.consecutiveFailures,
    });

    try {
      const db = this.ensureDb();
      await db
        .delete(this.schema.providerCooldowns)
        .where(
          and(
            eq(this.schema.providerCooldowns.provider, provider),
            eq(this.schema.providerCooldowns.model, model)
          )
        );
    } catch (e) {
      logger.error(`Failed to remove expired cooldown for ${provider}:${model}`, e);
    }

    logger.info(`Provider '${provider}' model '${model}' cooldown expired, marking as healthy`);
  }

  public async isProviderHealthy(provider: string, model: string): Promise<boolean> {
    const oauthKey = this.oauthCooldowns.size > 0 ? this.getOAuthKey(provider) : undefined;
    const oauth = oauthKey ? this.oauthCooldowns.get(oauthKey) : undefined;
    if (oauth && !this.isCooldownDisabledForProvider(provider)) {
      if (Date.now() < oauth.retryAt) return false;
      await this.deleteOAuthCooldown(oauthKey!);
    }

    // Quota-exempt models ignore quota cooldowns (provider-wide and model-scoped)
    // but still honor their own request-failure cooldown.
    const quotaExempt = this.isQuotaCooldownExemptTarget(provider, model);

    // First check for a provider-wide cooldown (keyed with empty model string).
    // This is set by the quota scheduler when a shared/unscoped meter detects utilization at or
    // above its threshold, and blocks all non-exempt models under the provider until the quota
    // window resets.
    if (model !== '' && !quotaExempt) {
      const providerWide = this.getEntryState(provider, '');
      if (providerWide.state === 'cooling_down') {
        logger.debug(
          `Provider '${provider}' model '${model}' blocked by provider-wide quota cooldown`
        );
        return false;
      }
      if (providerWide.state === 'expired') {
        await this.clearExpiredEntry(provider, '', providerWide.entry);
      }
    }

    if (model !== '' && !quotaExempt && !isModelScopeCooldownKey(model)) {
      for (const scopeModelKey of this.getModelScopeCooldownKeys(provider)) {
        if (!cooldownMatchesModel(scopeModelKey, model)) continue;
        const scoped = this.getEntryState(provider, scopeModelKey);
        if (scoped.state === 'cooling_down') {
          logger.debug(
            `Provider '${provider}' model '${model}' blocked by model-scoped quota cooldown '${scopeModelKey}'`
          );
          return false;
        }
        if (scoped.state === 'expired') {
          await this.clearExpiredEntry(provider, scopeModelKey, scoped.entry);
        }
      }
    }

    const target = this.getEntryState(provider, model);
    if (target.state === 'healthy') return true;
    if (target.state === 'cooling_down') return false;

    await this.clearExpiredEntry(provider, model, target.entry);
    return true;
  }

  public async filterHealthyTargets(targets: Target[]): Promise<Target[]> {
    const healthyTargets: Target[] = [];

    for (const target of targets) {
      const isHealthy = await this.isProviderHealthy(target.provider, target.model);
      if (isHealthy) {
        healthyTargets.push(target);
      }
    }

    return healthyTargets;
  }

  public async removeCooldowns(targets: Target[]): Promise<Target[]> {
    return this.filterHealthyTargets(targets);
  }

  public getCooldowns(): {
    provider: string;
    model: string;
    expiry: number;
    timeRemainingMs: number;
    consecutiveFailures: number;
    lastError?: string;
    kind?: 'oauth_auth';
  }[] {
    const now = Date.now();
    let providerConfig: Record<string, any> = {};
    try {
      providerConfig = getConfig().providers ?? {};
    } catch {
      // ignore — treat all providers as enabled
    }

    const results: ReturnType<CooldownManager['getCooldowns']> = [];
    for (const [key, entry] of this.cooldowns.entries()) {
      if (entry.expiry > now) {
        const { provider, model } = CooldownManager.parseCooldownKey(key);
        if (!provider || providerConfig[provider]?.disable_cooldown === true) {
          continue;
        }
        results.push({
          provider,
          model,
          expiry: entry.expiry,
          timeRemainingMs: entry.expiry - now,
          consecutiveFailures: entry.consecutiveFailures,
          lastError: entry.lastError,
        });
      }
    }
    if (this.oauthCooldowns.size > 0) {
      for (const provider of this.getConfiguredProviders()) {
        if (providerConfig[provider]?.disable_cooldown === true) continue;
        const oauthKey = this.getOAuthKey(provider);
        const oauth = oauthKey ? this.oauthCooldowns.get(oauthKey) : undefined;
        if (!oauth || oauth.retryAt <= now) continue;
        results.push({
          provider,
          model: '',
          expiry: oauth.retryAt,
          timeRemainingMs: oauth.retryAt - now,
          consecutiveFailures: 0,
          lastError: OAUTH_COOLDOWN_REASON,
          kind: 'oauth_auth',
        });
      }
    }
    return results;
  }

  public async clearCooldown(provider?: string, model?: string): Promise<void> {
    if (provider && model) {
      logger.info(`Manually cleared cooldown for provider '${provider}' model '${model}'`);
      await this.clearCooldownEntry(provider, model);
    } else if (provider) {
      const oauthKey = this.getOAuthKey(provider);
      const keysToDelete = Array.from(this.cooldowns.keys()).filter((key) =>
        key.startsWith(`${provider}:`)
      );
      keysToDelete.forEach((key) => this.cooldowns.delete(key));
      logger.info(
        `Manually cleared all cooldowns for provider '${provider}' (${keysToDelete.length} total)`
      );
      try {
        const db = this.ensureDb();
        await db
          .delete(this.schema.providerCooldowns)
          .where(eq(this.schema.providerCooldowns.provider, provider));
      } catch (e) {
        logger.error(`Failed to delete cooldowns for ${provider}`, e);
      }
      if (oauthKey) await this.deleteOAuthCooldown(oauthKey);
    } else {
      this.cooldowns.clear();
      this.oauthCooldowns.clear();
      logger.info('Manually cleared all cooldowns');
      try {
        const db = this.ensureDb();
        await db.delete(this.schema.providerCooldowns);
      } catch (e) {
        logger.error('Failed to delete all cooldowns', e);
      }
    }
  }
}
