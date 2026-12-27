import {
  INDEFINITE_COOLDOWN_MS,
  makeModelScopeCooldownKey,
  resolveMeterModelScope,
} from '@plexus/shared';
/* eslint-disable @typescript-eslint/no-misused-promises */
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';

import type { QuotaConfig } from '../../config';
import { getCurrentDialect, getDatabase, getSchema } from '../../db/client';
import type { Meter, MeterCheckResult } from '../../types/meter';
import { logger } from '../../utils/logger';
import { toDbTimestampMs } from '../../utils/normalize';
import { getUsageRetentionDays } from '../observability/usage-storage';
import { CooldownManager } from '../runtime/cooldown-manager';
import {
  createMeterContext,
  getCheckerDefinition,
  loadAllCheckers,
  loadCustomCheckers,
} from './checker-registry';
import { getProjectionWindow, projectUtilization } from './projection';

const DEFAULT_EXHAUSTION_THRESHOLD = 99;
const MAX_STALE_QUOTA_CHECK_INTERVALS = 2;
const MILLISECONDS_PER_MINUTE = 60 * 1000;
const QUOTA_DB_QUERY_TIMEOUT_MS = 15_000;
const CHECKER_RUN_MIN_INTERVAL_MS: Readonly<Record<string, number>> = {
  // Pooled Claude providers otherwise poll the same Anthropic endpoint on the
  // same interval phase, creating a burst on every scheduler tick.
  'claude-code': 15 * 1000,
};

function toMs(val: unknown): number {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return val;
  if (typeof val === 'string') return new Date(val).getTime();
  return 0;
}

function toIso(val: unknown): string {
  return new Date(toMs(val)).toISOString();
}

// Snapshot rows from one check come back in index (meter-key) order, so apply
// the checker's declared order. The sort is stable for unlisted keys.
function orderMeters(meters: Meter[], order: readonly string[]): Meter[] {
  const rank = (key: string) => {
    const index = order.indexOf(key);
    return index < 0 ? order.length : index;
  };
  return [...meters].sort((a, b) => rank(a.key) - rank(b.key));
}

function withQuotaDbQueryTimeout<T>(query: PromiseLike<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve(query),
    new Promise<never>((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error('Database query timeout')),
        QUOTA_DB_QUERY_TIMEOUT_MS
      );
    }),
  ]).finally(() => {
    if (timeout !== undefined) clearTimeout(timeout);
  });
}

export class QuotaScheduler {
  private static instance: QuotaScheduler;
  private configs: Map<string, QuotaConfig> = new Map();
  private intervals: Map<string, ReturnType<typeof setInterval>> = new Map();
  private checkerRunTails: Map<string, Promise<void>> = new Map();
  private lastCheckerRunAt: Map<string, number> = new Map();
  private ownedModelScopesByChecker: Map<string, Set<string>> = new Map();
  private retentionInterval: ReturnType<typeof setInterval> | null = null;
  /** In-flight initial sweep, awaited by stopRetentionJob() so it cannot outlive the caller. */
  private retentionSweep: Promise<unknown> | null = null;
  private checkersLoaded = false;
  private db: ReturnType<typeof getDatabase> | null = null;
  private schema: ReturnType<typeof getSchema> | null = null;

  private constructor() {}

  static getInstance(): QuotaScheduler {
    if (!QuotaScheduler.instance) {
      QuotaScheduler.instance = new QuotaScheduler();
    }
    return QuotaScheduler.instance;
  }

  private ensureDb() {
    if (!this.db) {
      this.db = getDatabase();
      this.schema = getSchema();
    }
    return { db: this.db, schema: this.schema! };
  }

  async initialize(quotaConfigs: QuotaConfig[]): Promise<void> {
    if (!this.checkersLoaded) {
      await loadAllCheckers();
      this.checkersLoaded = true;
    } else {
      await loadCustomCheckers();
    }

    for (const config of quotaConfigs) {
      if (!config.enabled) {
        logger.info(`Quota checker '${config.id}' is disabled, skipping`);
        continue;
      }
      if (!getCheckerDefinition(config.type)) {
        logger.error(`Unknown quota checker type '${config.type}' for checker '${config.id}'`);
        continue;
      }
      this.configs.set(config.id, config);
      logger.info(
        `Registered quota checker '${config.id}' (${config.type}) for provider '${config.provider}'`
      );
    }

    for (const [id, config] of this.configs) {
      if (this.intervals.has(id)) continue;
      const intervalMs = config.intervalMinutes * 60 * 1000;
      const intervalId = setInterval(() => this.runCheckNow(id), intervalMs);
      this.intervals.set(id, intervalId);
      logger.info(`Scheduled quota checker '${id}' to run every ${config.intervalMinutes} minutes`);
      this.runCheckNow(id).catch((error) => {
        logger.error(`Initial quota check failed for '${id}': ${error}`);
      });
    }

    // Prune meter snapshots older than PLEXUS_USAGE_RETENTION_DAYS (default
    // 365 days) once a day. Guarded so repeated initialize() calls reuse the
    // existing timer.
    if (!this.retentionInterval) {
      this.startRetentionJob();
    }
  }

  async runCheckNow(checkerId: string): Promise<MeterCheckResult | null> {
    const config = this.configs.get(checkerId);
    if (!config) {
      logger.warn(`Quota checker '${checkerId}' not found`);
      return null;
    }

    const def = getCheckerDefinition(config.type);
    if (!def) {
      logger.warn(`No checker definition for type '${config.type}'`);
      return null;
    }

    logger.debug(`Running quota check for '${checkerId}'`);
    let checkedAt = new Date().toISOString();
    let result: MeterCheckResult;

    try {
      const ctx = createMeterContext(checkerId, config.provider, config.options);
      const meters = await this.runCheckerWithSpacing(config.type, () => {
        // Record when the queued check actually starts, rather than when it was
        // enqueued, so history and staleness calculations remain accurate.
        checkedAt = new Date().toISOString();
        return def.check(ctx);
      });
      result = {
        checkerId,
        checkerType: config.type,
        provider: config.provider,
        checkedAt,
        success: true,
        meters,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = {
        checkerId,
        checkerType: config.type,
        provider: config.provider,
        checkedAt,
        success: false,
        error: message,
        meters: [],
      };
    }

    if (!result.success) {
      logger.warn(`Quota check failed for '${checkerId}': ${result.error ?? 'unknown error'}`);
    }

    await this.persistResult(result);
    await this.applyCooldownsFromResult(result, config);

    return result;
  }

  private async runCheckerWithSpacing<T>(
    checkerType: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const minIntervalMs = CHECKER_RUN_MIN_INTERVAL_MS[checkerType] ?? 0;
    if (minIntervalMs === 0) return operation();

    const previous = this.checkerRunTails.get(checkerType) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.checkerRunTails.set(checkerType, tail);

    await previous;
    try {
      const lastRunAt = this.lastCheckerRunAt.get(checkerType) ?? 0;
      const delayMs = Math.max(0, minIntervalMs - (Date.now() - lastRunAt));
      if (delayMs > 0) {
        logger.debug(
          `Spacing '${checkerType}' quota check by ${Math.round(delayMs / 1000)}s ` +
            `to avoid a shared-endpoint burst.`
        );
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
      this.lastCheckerRunAt.set(checkerType, Date.now());
      return await operation();
    } finally {
      release?.();
      if (this.checkerRunTails.get(checkerType) === tail) {
        this.checkerRunTails.delete(checkerType);
      }
    }
  }

  getExhaustionThreshold(config: QuotaConfig): number {
    if (
      typeof config.options.maxUtilizationPercent === 'number' &&
      config.options.maxUtilizationPercent > 0
    ) {
      return config.options.maxUtilizationPercent;
    }
    if (
      config.options.allow100PercentUtilization === true ||
      config.options.allow_100_percent_utilization === true
    ) {
      return 100;
    }
    return DEFAULT_EXHAUSTION_THRESHOLD;
  }

  private async applyCooldownsFromResult(
    result: MeterCheckResult,
    config: QuotaConfig
  ): Promise<void> {
    if (!result.success || result.meters.length === 0) return;

    const exhaustionThreshold = this.getExhaustionThreshold(config);
    const cooldownManager = CooldownManager.getInstance();
    const provider = result.provider;
    const now = Date.now();

    const reportedScopeKeys = new Set<string>();
    const exhaustedByTarget = new Map<
      string,
      { latestResetMs: number | null; meterLabel: string }
    >();

    for (const meter of result.meters) {
      const modelScope = resolveMeterModelScope(meter);
      const isModelScoped = modelScope !== undefined || meter.scope === 'model';
      const scopeKey = modelScope ? makeModelScopeCooldownKey(modelScope) : null;
      if (scopeKey) {
        reportedScopeKeys.add(scopeKey);
      }

      const util = meter.utilizationPercent;
      const meterThreshold = meter.exhaustionThreshold ?? exhaustionThreshold;
      const utilExhausted = typeof util === 'number' && util >= meterThreshold;
      const statusExhausted =
        meter.status === 'exhausted' && meter.exhaustionThreshold === undefined;

      if (utilExhausted || statusExhausted) {
        if (isModelScoped && !scopeKey) {
          logger.warn(
            `Skipping cooldown for exhausted model-scoped meter '${meter.key}' on provider '${provider}' because its model scope could not be normalized.`
          );
          continue;
        }
        const targetModel = scopeKey ?? '';
        const parsedResetMs = meter.resetsAt ? new Date(meter.resetsAt).getTime() : null;
        const validFutureResetMs =
          parsedResetMs !== null && Number.isFinite(parsedResetMs) && parsedResetMs > now
            ? parsedResetMs
            : null;

        const existing = exhaustedByTarget.get(targetModel);
        if (!existing) {
          exhaustedByTarget.set(targetModel, {
            latestResetMs: validFutureResetMs,
            meterLabel: meter.label,
          });
        } else if (
          validFutureResetMs !== null &&
          (existing.latestResetMs === null || validFutureResetMs > existing.latestResetMs)
        ) {
          existing.latestResetMs = validFutureResetMs;
          existing.meterLabel = meter.label;
        }
      }
    }

    for (const [targetModel, { latestResetMs, meterLabel }] of exhaustedByTarget) {
      const durationMs =
        latestResetMs !== null ? Math.max(0, latestResetMs - Date.now()) : INDEFINITE_COOLDOWN_MS;

      const applied = await cooldownManager.markProviderFailure(
        provider,
        targetModel,
        durationMs,
        `quota exhausted (threshold: ${exhaustionThreshold}%) — ${meterLabel}`
      );
      if (applied) {
        const scopeDesc = targetModel === '' ? 'provider-wide' : `model-scoped (${targetModel})`;
        logger.info(
          `Provider '${provider}' quota exhausted` +
            ` (meter: ${meterLabel}, threshold: ${exhaustionThreshold}%, checker: ${result.checkerId}).` +
            (latestResetMs !== null
              ? ` Injecting ${scopeDesc} cooldown for ${Math.round(durationMs / 1000)}s.`
              : ` Injecting ${scopeDesc} indefinite cooldown until reset/balance recovery.`)
        );
      }
    }

    const owned = this.ownedModelScopesByChecker.get(result.checkerId) ?? new Set<string>();
    for (const scopeKey of reportedScopeKeys) {
      owned.add(scopeKey);
    }
    for (const targetModel of exhaustedByTarget.keys()) {
      if (targetModel !== '') {
        owned.add(targetModel);
      }
    }
    if (owned.size > 0) {
      this.ownedModelScopesByChecker.set(result.checkerId, owned);
    }

    const strictestThreshold = this.getStrictestThresholdForProvider(provider);
    const allProviderScopeKeys = cooldownManager.getModelScopeCooldownKeys(provider);
    const eligibleScopeKeys =
      this.countCheckersForProvider(provider) <= 1
        ? allProviderScopeKeys
        : allProviderScopeKeys.filter((k) => reportedScopeKeys.has(k) || owned.has(k));

    const hasUnexhaustedProviderWide = !exhaustedByTarget.has('');
    const unexhaustedScopeKeys = eligibleScopeKeys.filter((k) => !exhaustedByTarget.has(k));

    if (exhaustionThreshold <= strictestThreshold) {
      if (hasUnexhaustedProviderWide) {
        await cooldownManager.markProviderSuccess(provider, '');
      }
      for (const scopeKey of unexhaustedScopeKeys) {
        await cooldownManager.markProviderSuccess(provider, scopeKey);
        owned.delete(scopeKey);
      }
      if (owned.size === 0) {
        this.ownedModelScopesByChecker.delete(result.checkerId);
      }
    } else if (hasUnexhaustedProviderWide || unexhaustedScopeKeys.length > 0) {
      logger.debug(
        `Checker '${result.checkerId}' sees provider '${provider}' as healthy, ` +
          `but a stricter checker (threshold: ${strictestThreshold}%) may have set the cooldown. Keeping it.`
      );
    }
  }

  private countCheckersForProvider(provider: string): number {
    let count = 0;
    for (const config of this.configs.values()) {
      if (config.provider === provider) count += 1;
    }
    return count;
  }

  private getStrictestThresholdForProvider(provider: string): number {
    let strictest = 100;
    let found = false;
    for (const [, config] of this.configs) {
      if (config.provider !== provider) continue;
      found = true;
      const threshold = this.getExhaustionThreshold(config);
      if (threshold < strictest) {
        strictest = threshold;
      }
    }
    return found ? strictest : DEFAULT_EXHAUSTION_THRESHOLD;
  }

  private async persistResult(result: MeterCheckResult): Promise<void> {
    const { db, schema } = this.ensureDb();
    const dialect = getCurrentDialect();
    const checkedAt = toDbTimestampMs(new Date(result.checkedAt), dialect);
    const createdAt = toDbTimestampMs(Date.now(), dialect);

    const sentinelValues = result.success
      ? {
          meterKey: '_empty',
          kind: 'allowance',
          unit: '',
          label: 'No meters',
          utilizationState: 'not_applicable',
          utilizationPercent: null,
          status: 'ok',
          success: true,
          errorMessage: null,
        }
      : {
          meterKey: '_error',
          kind: 'allowance',
          unit: '',
          label: 'Quota check failed',
          utilizationState: 'unknown',
          utilizationPercent: null,
          status: 'ok',
          success: false,
          errorMessage: result.error ?? 'Unknown quota check error',
        };

    if (!result.success || result.meters.length === 0) {
      try {
        await db.insert(schema.meterSnapshots).values({
          checkerId: result.checkerId,
          checkerType: result.checkerType,
          provider: result.provider,
          checkedAt,
          createdAt,
          ...sentinelValues,
        });
      } catch (error) {
        logger.error(`Failed to persist quota result for '${result.checkerId}': ${error}`);
      }
      return;
    }

    for (const meter of result.meters) {
      try {
        const util = meter.utilizationPercent;
        const utilizationState =
          util === 'unknown'
            ? 'unknown'
            : util === 'not_applicable'
              ? 'not_applicable'
              : 'reported';
        const utilizationPercent = typeof util === 'number' ? util : null;
        const resetsAt = meter.resetsAt ? toDbTimestampMs(new Date(meter.resetsAt), dialect) : null;

        await db.insert(schema.meterSnapshots).values({
          checkerId: result.checkerId,
          checkerType: result.checkerType,
          provider: result.provider,
          meterKey: meter.key,
          kind: meter.kind,
          unit: meter.unit,
          label: meter.label,
          group: meter.group ?? null,
          scope: meter.scope ?? null,
          exhaustionThreshold: meter.exhaustionThreshold ?? null,
          modelScope: meter.modelScope ?? null,
          limit: meter.limit ?? null,
          used: meter.used ?? null,
          remaining: meter.remaining ?? null,
          utilizationState,
          utilizationPercent,
          status: meter.status,
          periodValue: meter.periodValue ?? null,
          periodUnit: meter.periodUnit ?? null,
          periodCycle: meter.periodCycle ?? null,
          resetsAt,
          success: true,
          errorMessage: null,
          checkedAt,
          createdAt,
        });
      } catch (error) {
        logger.error(`Failed to persist meter '${meter.key}' for '${result.checkerId}': ${error}`);
      }
    }
  }

  getCheckerIds(): string[] {
    return Array.from(this.configs.keys());
  }

  isInitialized(): boolean {
    return this.checkersLoaded;
  }

  async getLatestQuota(checkerId: string): Promise<MeterCheckResult | null> {
    try {
      const { db, schema } = this.ensureDb();
      const config = this.configs.get(checkerId);

      const queryPromise = db
        .select()
        .from(schema.meterSnapshots)
        .where(eq(schema.meterSnapshots.checkerId, checkerId))
        .orderBy(desc(schema.meterSnapshots.checkedAt))
        .limit(200);

      const rows = (await withQuotaDbQueryTimeout(queryPromise)) as any[];
      if (rows.length === 0) return null;

      const latestMs = toMs(rows[0].checkedAt);
      const latestRows = rows.filter((r: any) => toMs(r.checkedAt) === latestMs);
      const errorRow = latestRows.find((r: any) => !r.success);
      let resultRows = latestRows;

      if (errorRow) {
        const successfulRows = (await withQuotaDbQueryTimeout(
          db
            .select()
            .from(schema.meterSnapshots)
            .where(
              and(
                eq(schema.meterSnapshots.checkerId, checkerId),
                eq(schema.meterSnapshots.success, true)
              )
            )
            .orderBy(desc(schema.meterSnapshots.checkedAt))
            .limit(200)
        )) as any[];

        if (successfulRows.length === 0) {
          return {
            checkerId,
            checkerType: config?.type ?? errorRow.checkerType,
            provider: config?.provider ?? errorRow.provider,
            checkedAt: toIso(errorRow.checkedAt),
            success: false,
            error: errorRow.errorMessage ?? 'Unknown error',
            meters: [],
          };
        }

        const priorSuccessMs = toMs(successfulRows[0].checkedAt);
        resultRows = successfulRows.filter((row) => toMs(row.checkedAt) === priorSuccessMs);
      }

      const meterRows = resultRows.filter(
        (row: any) => row.meterKey !== '_empty' && row.meterKey !== '_error'
      );
      const meters: Meter[] = meterRows.map((row: any) => {
        const util: Meter['utilizationPercent'] =
          row.utilizationState === 'unknown'
            ? 'unknown'
            : row.utilizationState === 'not_applicable'
              ? 'not_applicable'
              : (row.utilizationPercent ?? 0);
        return {
          key: row.meterKey,
          label: row.label,
          kind: row.kind,
          unit: row.unit,
          group: row.group ?? undefined,
          scope: row.scope ?? undefined,
          exhaustionThreshold: row.exhaustionThreshold ?? undefined,
          modelScope: row.modelScope ?? undefined,
          limit: row.limit ?? undefined,
          used: row.used ?? undefined,
          remaining: row.remaining ?? undefined,
          utilizationPercent: util,
          status: row.status,
          periodValue: row.periodValue ?? undefined,
          periodUnit: row.periodUnit ?? undefined,
          periodCycle: row.periodCycle ?? undefined,
          resetsAt: row.resetsAt ? toIso(row.resetsAt) : undefined,
        };
      });

      const firstRow = resultRows[0];
      const checkerType = config?.type ?? firstRow.checkerType;
      const meterOrder = getCheckerDefinition(checkerType)?.meterOrder;
      return {
        checkerId,
        checkerType,
        provider: config?.provider ?? firstRow.provider,
        checkedAt: toIso(firstRow.checkedAt),
        success: true,
        ...(errorRow
          ? {
              stale: true,
              error: errorRow.errorMessage ?? 'Unknown error',
            }
          : {}),
        meters: meterOrder ? orderMeters(meters, meterOrder) : meters,
      };
    } catch (error) {
      logger.error(`Failed to get latest quota for '${checkerId}': ${error}`);
      throw error;
    }
  }

  /**
   * Adds usage projections for display. Kept out of `getLatestQuota` so routing
   * does not pay for the history reads.
   */
  async withProjections(result: MeterCheckResult): Promise<MeterCheckResult> {
    if (!result.success || result.stale) return result;

    const { db, schema } = this.ensureDb();
    const dialect = getCurrentDialect();
    const checkedAtMs = Date.parse(result.checkedAt);
    const meters = await Promise.all(
      result.meters.map(async (meter) => {
        const window = getProjectionWindow(meter, checkedAtMs);
        if (!window) return meter;

        try {
          const rows = (await withQuotaDbQueryTimeout(
            db
              .select({
                checkedAt: schema.meterSnapshots.checkedAt,
                percent: schema.meterSnapshots.utilizationPercent,
              })
              .from(schema.meterSnapshots)
              .where(
                and(
                  eq(schema.meterSnapshots.checkerId, result.checkerId),
                  eq(schema.meterSnapshots.meterKey, meter.key),
                  eq(schema.meterSnapshots.success, true),
                  gte(
                    schema.meterSnapshots.checkedAt,
                    toDbTimestampMs(window.sampleSinceMs, dialect) as any
                  )
                )
              )
              .orderBy(schema.meterSnapshots.checkedAt)
          )) as { checkedAt: unknown; percent: number | null }[];

          const samples = rows.flatMap((row) =>
            row.percent === null ? [] : [{ checkedAtMs: toMs(row.checkedAt), percent: row.percent }]
          );
          const projection = projectUtilization(window, samples);
          return projection ? { ...meter, projection } : meter;
        } catch (error) {
          logger.warn(`Failed to project meter '${meter.key}' for '${result.checkerId}': ${error}`);
          return meter;
        }
      })
    );

    return { ...result, meters };
  }

  async getLatestQuotaForProvider(provider: string): Promise<MeterCheckResult | null> {
    const config = Array.from(this.configs.values()).find(
      (candidate) => candidate.provider === provider
    );
    if (!config) return null;

    const latest = await this.getLatestQuota(config.id);
    if (!latest) return null;
    // Stale snapshots remain visible in management, but must not influence routing.
    if (latest.stale) return null;

    const checkedAtMs = Date.parse(latest.checkedAt);
    const maxAgeMs =
      config.intervalMinutes * MAX_STALE_QUOTA_CHECK_INTERVALS * MILLISECONDS_PER_MINUTE;
    if (!Number.isFinite(checkedAtMs) || Date.now() - checkedAtMs > maxAgeMs) {
      return null;
    }

    return latest;
  }

  async getQuotaHistory(checkerId: string, meterKey?: string, since?: number): Promise<any[]> {
    try {
      const { db, schema } = this.ensureDb();
      const dialect = getCurrentDialect();
      const conditions = [eq(schema.meterSnapshots.checkerId, checkerId)];

      if (meterKey) {
        conditions.push(eq(schema.meterSnapshots.meterKey, meterKey));
      }
      if (since) {
        conditions.push(
          gte(schema.meterSnapshots.checkedAt, toDbTimestampMs(since, dialect) as any)
        );
      }

      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Database query timeout')), 15000);
      });

      const queryPromise = db
        .select()
        .from(schema.meterSnapshots)
        .where(and(...conditions))
        .orderBy(desc(schema.meterSnapshots.checkedAt))
        .limit(1000);

      return (await Promise.race([queryPromise, timeoutPromise])) as any[];
    } catch (error) {
      logger.error(`Failed to get quota history for '${checkerId}': ${error}`);
      throw error;
    }
  }

  /**
   * Delete `meter_snapshots` rows older than `ttlDays`. Returns the deletion
   * count. Latest-snapshot reads (`getLatestQuota`) are unaffected; history
   * queries beyond the TTL return fewer rows.
   */
  async cleanupOldSnapshots(
    ttlDays: number = getUsageRetentionDays()
  ): Promise<{ deletedSnapshots: number }> {
    try {
      const { db, schema } = this.ensureDb();
      const dialect = getCurrentDialect();
      const cutoffMs = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
      const cutoff = toDbTimestampMs(cutoffMs, dialect) as any;
      const condition = lt(schema.meterSnapshots.checkedAt, cutoff);

      const rows = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(schema.meterSnapshots)
        .where(condition);
      const deletedSnapshots = Number(rows[0]?.count ?? 0);

      if (deletedSnapshots > 0) {
        await db.delete(schema.meterSnapshots).where(condition);
        logger.debug(
          `Quota retention cleanup: deleted ${deletedSnapshots} meter snapshots older than ${ttlDays} days`
        );
      }

      return { deletedSnapshots };
    } catch (error) {
      logger.error('Failed to clean up old meter snapshots', error);
      throw error;
    }
  }

  /**
   * Start the scheduled retention job that prunes meter snapshots older than
   * `ttlDays`. Runs an initial sweep immediately, then repeats every
   * `intervalHours`.
   */
  startRetentionJob(intervalHours: number = 24, ttlDays: number = getUsageRetentionDays()): void {
    if (this.retentionInterval) {
      logger.warn('Quota retention job already running');
      return;
    }

    // Run initial cleanup. Tracked so stopRetentionJob() can wait for it: an
    // in-flight sweep must not outlive a caller that closes the database.
    this.retentionSweep = this.cleanupOldSnapshots(ttlDays).catch((err) =>
      logger.error('Initial quota retention cleanup failed:', err)
    );

    // Schedule periodic cleanup
    this.retentionInterval = setInterval(
      async () => {
        try {
          const result = await this.cleanupOldSnapshots(ttlDays);
          if (result.deletedSnapshots > 0) {
            logger.debug(
              `Scheduled quota retention cleanup: deleted ${result.deletedSnapshots} meter snapshots`
            );
          }
        } catch (err) {
          logger.error('Scheduled quota retention cleanup failed:', err);
        }
      },
      intervalHours * 60 * 60 * 1000
    );

    logger.debug(`Quota retention job started (every ${intervalHours}h, TTL ${ttlDays} days)`);
  }

  /**
   * Stop the retention job.
   */
  async stopRetentionJob(): Promise<void> {
    if (this.retentionInterval) {
      clearInterval(this.retentionInterval);
      this.retentionInterval = null;
      logger.debug('Quota retention job stopped');
    }
    const sweep = this.retentionSweep;
    this.retentionSweep = null;
    await sweep;
  }

  async stop(): Promise<void> {
    await this.stopRetentionJob();
    for (const [id, intervalId] of this.intervals) {
      clearInterval(intervalId);
      logger.info(`Stopped quota checker '${id}'`);
    }
    this.intervals.clear();
    this.configs.clear();
    this.checkerRunTails.clear();
    this.lastCheckerRunAt.clear();
    this.ownedModelScopesByChecker.clear();
  }

  async reload(quotaConfigs: QuotaConfig[]): Promise<void> {
    if (!this.checkersLoaded) {
      await loadAllCheckers();
      this.checkersLoaded = true;
    } else {
      await loadCustomCheckers();
    }

    const existingIds = new Set(this.configs.keys());
    const activeConfigs = quotaConfigs.filter((c) => c.enabled && getCheckerDefinition(c.type));
    const activeIds = new Set(activeConfigs.map((c) => c.id));

    for (const id of existingIds) {
      if (!activeIds.has(id)) {
        const intervalId = this.intervals.get(id);
        if (intervalId) {
          clearInterval(intervalId);
          this.intervals.delete(id);
        }
        this.configs.delete(id);
        this.ownedModelScopesByChecker.delete(id);
        logger.info(`Removed quota checker '${id}' on reload`);
      }
    }

    for (const config of activeConfigs) {
      if (!getCheckerDefinition(config.type)) {
        logger.error(`Unknown quota checker type '${config.type}' for checker '${config.id}'`);
        continue;
      }

      const existingConfig = this.configs.get(config.id);
      const intervalChanged = existingConfig?.intervalMinutes !== config.intervalMinutes;
      if (existingConfig && existingConfig.provider !== config.provider) {
        this.ownedModelScopesByChecker.delete(config.id);
      }

      this.configs.set(config.id, config);

      if (existingConfig && !intervalChanged) {
        logger.debug(`Updated quota checker '${config.id}' on reload`);
        continue;
      }

      if (existingConfig && intervalChanged) {
        const intervalId = this.intervals.get(config.id);
        if (intervalId) clearInterval(intervalId);
        this.intervals.delete(config.id);
        logger.info(
          `Rescheduled quota checker '${config.id}' from ${existingConfig.intervalMinutes} to ${config.intervalMinutes} minutes`
        );
      } else {
        logger.info(
          `Registered quota checker '${config.id}' (${config.type}) for provider '${config.provider}'`
        );
      }

      if (this.intervals.has(config.id)) continue;

      logger.info(
        `Scheduled quota checker '${config.id}' to run every ${config.intervalMinutes} minutes`
      );

      const intervalMs = config.intervalMinutes * 60 * 1000;
      const intervalId = setInterval(() => this.runCheckNow(config.id), intervalMs);
      this.intervals.set(config.id, intervalId);

      if (!existingConfig) {
        this.runCheckNow(config.id).catch((error) => {
          logger.error(`Initial quota check failed for '${config.id}' on reload: ${error}`);
        });
      }
    }
  }
}
