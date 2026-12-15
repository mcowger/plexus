import { EventEmitter } from 'node:events';

import { and, asc, desc, eq, getTableName, gte, isNotNull, like, lt, lte, sql } from 'drizzle-orm';

import { getDatabase, getSchema } from '../../db/client';
import { NewRequestUsage } from '../../db/types';
import { UsageRecord } from '../../types/usage';
import { logger } from '../../utils/logger';
import type { StallInspector } from '../inspectors/stall-inspector';
import {
  BytesPerTokenCalibrator,
  type BytesPerTokenResolution,
  type BytesPerTokenSource,
  type CalibrationLookupContext,
} from './bytes-per-token-calibrator';
import { DebugLogRecord, DebugManager } from './debug-manager';
import { getCurrentKeyName } from './request-context';
import { recordStage } from './runtime-metrics';

export interface InFlightCalibrationMeta {
  provider?: string | null;
  model?: string | null;
  incomingApiType?: string | null;
  outgoingApiType?: string | null;
  isPassthrough?: boolean;
}

export interface ProgressUpdate {
  requestId: string;
  apiKey: string | null;
  isStreamed: boolean;
  bytesReceived: number;
  bytesPerSec: number | null;
  semanticBytesReceived: number;
  semanticBytesPerSec: number | null;
  bytesPerToken: number;
  bytesPerTokenSource: BytesPerTokenSource;
  state: 'DISPATCHED' | 'GRACE_PERIOD' | 'MONITORING' | 'THROUGHPUT_STALLED';
  elapsedMs: number;
}

// ModelArchitecture is now imported from @plexus/shared

export interface UsageFilters {
  requestId?: string;
  clientRequestId?: string;
  sessionId?: string;
  startDate?: string;
  endDate?: string;
  apiKey?: string;
  /**
   * How to match the `apiKey` filter. Defaults to 'like' (substring match) for
   * back-compat. Limited-role users should always force 'exact' to scope
   * their view to their own key.
   */
  apiKeyMatch?: 'exact' | 'like';
  incomingApiType?: string;
  provider?: string;
  incomingModelAlias?: string;
  selectedModelName?: string;
  outgoingApiType?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
  responseStatus?: string;
}

export interface SessionFilters {
  apiKey?: string;
  /** Same semantics as UsageFilters.apiKeyMatch; limited users are forced to 'exact'. */
  apiKeyMatch?: 'exact' | 'like';
  /** Epoch ms bounds on the session's last request. */
  activeAfter?: number;
  activeBefore?: number;
}

/** Aggregate columns arrive as number, string or bigint depending on the SQL dialect. */
type DbCount = number | string | bigint;

interface SessionAggregateRow {
  sessionId: string | null;
  apiKey: string | null;
  requests: DbCount;
  agents: DbCount;
  startTime: DbCount;
  endTime: DbCount;
  costTotal: DbCount;
  tokens: DbCount;
  toolCalls: DbCount;
}

export interface SessionSummary {
  sessionId: string;
  apiKey: string | null;
  requests: number;
  /** Distinct sub-agent ids seen in the session, not counting the root agent. */
  agents: number;
  startTime: number;
  endTime: number;
  costTotal: number;
  tokens: number;
  toolCalls: number;
}

export interface PaginationOptions {
  limit: number;
  offset: number;
  sortBy?: UsageSortField;
  sortDir?: UsageSortDirection;
}

export type UsageSortField =
  'date' | 'apiKey' | 'provider' | 'incomingModelAlias' | 'costTotal' | 'durationMs';

export type UsageSortDirection = 'asc' | 'desc';

/**
 * Default retention for observability and quota-history tables
 * (`request_usage`, `debug_logs`, `inference_errors`, `mcp_request_usage`,
 * `mcp_debug_logs`, `meter_snapshots`): rows older than this are pruned by
 * the scheduled cleanup jobs. Overridden by the
 * `PLEXUS_USAGE_RETENTION_DAYS` environment variable.
 */
export const DEFAULT_USAGE_RETENTION_DAYS = 365;

/**
 * Minimum retention that keeps monthly user-quota windows intact. Values
 * below this still apply (operator's choice) but trigger a warning, because
 * `QuotaEnforcer` recomputes usage from `request_usage` over windows up to
 * ~31 days (monthly) or longer (rolling durations) — pruning inside an
 * active window undercounts usage and over-grants quota.
 */
export const MIN_RECOMMENDED_RETENTION_DAYS = 31;

export function getUsageRetentionDays(): number {
  const envValue = process.env.PLEXUS_USAGE_RETENTION_DAYS;
  const parsed = envValue ? parseInt(envValue, 10) : DEFAULT_USAGE_RETENTION_DAYS;

  if (Number.isNaN(parsed) || parsed < 1) {
    return DEFAULT_USAGE_RETENTION_DAYS;
  }

  if (parsed < MIN_RECOMMENDED_RETENTION_DAYS) {
    logger.warn(
      `PLEXUS_USAGE_RETENTION_DAYS=${parsed} is below the recommended minimum of ` +
        `${MIN_RECOMMENDED_RETENTION_DAYS} days: user-quota recompute reads up to a monthly ` +
        `window back from request_usage, so shorter retention can undercount usage and over-grant quota.`
    );
  }

  return parsed;
}

export class UsageStorageService extends EventEmitter {
  private db: ReturnType<typeof getDatabase> | null = null;
  private schema: any = null;
  private readonly defaultPerformanceRetentionLimit = 100;
  private cleanupInterval: ReturnType<typeof setInterval> | null = null;
  /** In-flight initial sweep, awaited by the matching stop() so it cannot outlive the caller. */
  private initialSweep: Promise<unknown> | null = null;
  private telemetryQueue: Promise<void> = Promise.resolve();
  private calibrator = new BytesPerTokenCalibrator();
  private inFlightRegistry = new Map<
    string,
    {
      inspector: StallInspector;
      apiKey: string | null;
      isStreamed: boolean;
      meta: InFlightCalibrationMeta;
    }
  >();

  registerInFlight(
    requestId: string,
    inspector: StallInspector,
    apiKey: string | null,
    isStreamed = false,
    meta: InFlightCalibrationMeta = {}
  ): void {
    this.inFlightRegistry.set(requestId, {
      inspector,
      apiKey,
      isStreamed,
      meta: { ...meta },
    });
  }

  deregisterInFlight(requestId: string): void {
    this.inFlightRegistry.delete(requestId);
  }

  private updateInFlightMeta(record: Partial<UsageRecord>): void {
    if (!record.requestId) return;
    const entry = this.inFlightRegistry.get(record.requestId);
    if (!entry) return;

    const provider = record.finalAttemptProvider ?? record.provider;
    if (provider !== undefined) {
      entry.meta.provider = provider;
    }

    const model = record.finalAttemptModel ?? record.selectedModelName;
    if (model !== undefined) {
      entry.meta.model = model;
    }

    if (record.incomingApiType !== undefined) {
      entry.meta.incomingApiType = record.incomingApiType;
    }
    if (record.outgoingApiType !== undefined) {
      entry.meta.outgoingApiType = record.outgoingApiType;
    }
    if (record.isPassthrough !== undefined) {
      entry.meta.isPassthrough = record.isPassthrough;
    }
  }

  getProgressUpdates(): ProgressUpdate[] {
    const updates: ProgressUpdate[] = [];
    for (const [requestId, { inspector, apiKey, isStreamed, meta }] of this.inFlightRegistry) {
      try {
        const stats = inspector.getStats();
        const { bytesPerToken, source } = this.calibrator.resolve({
          ...meta,
          isStreamed,
        });
        updates.push({
          requestId,
          apiKey,
          isStreamed,
          ...stats,
          bytesPerToken,
          bytesPerTokenSource: source,
        });
      } catch {
        // Inspector may have been destroyed; skip it
      }
    }
    return updates;
  }

  startCalibrationJob(intervalMs?: number): void {
    this.calibrator.start(intervalMs);
  }

  stopCalibrationJob(): Promise<void> {
    return this.calibrator.stop();
  }

  refreshCalibration(): Promise<void> {
    return this.calibrator.refresh();
  }

  resolveBytesPerToken(ctx: CalibrationLookupContext): BytesPerTokenResolution {
    return this.calibrator.resolve(ctx);
  }

  constructor(connectionString?: string) {
    super();
  }

  private ensureDb() {
    if (!this.db) {
      this.db = getDatabase();
      this.schema = getSchema();
    }
    return this.db;
  }

  getDb() {
    return this.ensureDb();
  }

  /**
   * Start the scheduled retention job that prunes `request_usage`,
   * `debug_logs`, and `inference_errors` rows older than `ttlDays`.
   * Runs an initial sweep immediately, then repeats every `intervalHours`.
   */
  startCleanupJob(intervalHours: number = 24, ttlDays: number = getUsageRetentionDays()): void {
    if (this.cleanupInterval) {
      logger.warn('Usage retention cleanup job already running');
      return;
    }

    // Run initial cleanup
    this.initialSweep = this.cleanupOldRecords(ttlDays).catch((err) =>
      logger.error('Initial usage retention cleanup failed:', err)
    );

    // Schedule periodic cleanup
    this.cleanupInterval = setInterval(
      async () => {
        try {
          const result = await this.cleanupOldRecords(ttlDays);
          const total = result.deletedUsage + result.deletedDebugLogs + result.deletedErrors;
          if (total > 0) {
            logger.debug(
              `Scheduled usage retention cleanup: deleted ${result.deletedUsage} usage logs, ` +
                `${result.deletedDebugLogs} debug logs, ${result.deletedErrors} error logs`
            );
          }
        } catch (err) {
          logger.error('Scheduled usage retention cleanup failed:', err);
        }
      },
      intervalHours * 60 * 60 * 1000
    );

    logger.debug(
      `Usage retention cleanup job started (every ${intervalHours}h, TTL ${ttlDays} days)`
    );
  }

  /**
   * Stop the retention cleanup job.
   */
  async stopCleanupJob(): Promise<void> {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
      logger.debug('Usage retention cleanup job stopped');
    }
    const sweep = this.initialSweep;
    this.initialSweep = null;
    await sweep;
  }

  /**
   * Delete `request_usage`, `debug_logs`, and `inference_errors` rows older
   * than `ttlDays`. Returns per-table deletion counts.
   */
  async cleanupOldRecords(
    ttlDays: number = getUsageRetentionDays()
  ): Promise<{ deletedUsage: number; deletedDebugLogs: number; deletedErrors: number }> {
    const cutoffMs = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
    const cutoffIso = new Date(cutoffMs).toISOString();
    const db = this.ensureDb();
    const schema = this.schema!;

    const countOlder = async (table: any, condition: any): Promise<number> => {
      const rows = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(table)
        .where(condition);
      return Number(rows[0]?.count ?? 0);
    };

    const usageCondition = lte(schema.requestUsage.date, cutoffIso);
    const debugCondition = lt(schema.debugLogs.createdAt, cutoffMs);
    const errorCondition = lte(schema.inferenceErrors.date, cutoffIso);

    const [usageCount, debugCount, errorCount] = await Promise.all([
      countOlder(schema.requestUsage, usageCondition),
      countOlder(schema.debugLogs, debugCondition),
      countOlder(schema.inferenceErrors, errorCondition),
    ]);

    await Promise.all([
      usageCount > 0 ? db.delete(schema.requestUsage).where(usageCondition) : null,
      debugCount > 0 ? db.delete(schema.debugLogs).where(debugCondition) : null,
      errorCount > 0 ? db.delete(schema.inferenceErrors).where(errorCondition) : null,
    ]);

    if (usageCount > 0 || debugCount > 0 || errorCount > 0) {
      logger.debug(
        `Usage retention cleanup: deleted ${usageCount} usage logs, ` +
          `${debugCount} debug logs, ${errorCount} error logs older than ${ttlDays} days`
      );
    }

    return { deletedUsage: usageCount, deletedDebugLogs: debugCount, deletedErrors: errorCount };
  }

  private getPerformanceRetentionLimit(): number {
    const envValue = process.env.PLEXUS_PROVIDER_PERFORMANCE_RETENTION_LIMIT;
    const parsed = envValue ? parseInt(envValue, 10) : this.defaultPerformanceRetentionLimit;

    if (Number.isNaN(parsed) || parsed < 1) {
      return this.defaultPerformanceRetentionLimit;
    }

    return parsed;
  }

  async saveRequest(record: NewRequestUsage | UsageRecord) {
    try {
      const isStreamedValue =
        typeof record.isStreamed === 'boolean' ? (record.isStreamed ? 1 : 0) : record.isStreamed;
      const isPassthroughValue =
        typeof record.isPassthrough === 'boolean'
          ? record.isPassthrough
            ? 1
            : 0
          : record.isPassthrough;
      const isRawValue = typeof record.isRaw === 'boolean' ? (record.isRaw ? 1 : 0) : record.isRaw;
      const parallelToolCallsValue =
        typeof record.parallelToolCallsEnabled === 'boolean'
          ? record.parallelToolCallsEnabled
            ? 1
            : 0
          : record.parallelToolCallsEnabled;

      const isVisionFallthroughValue =
        typeof record.isVisionFallthrough === 'boolean'
          ? record.isVisionFallthrough
            ? 1
            : 0
          : record.isVisionFallthrough;
      const isDescriptorRequestValue =
        typeof record.isDescriptorRequest === 'boolean'
          ? record.isDescriptorRequest
            ? 1
            : 0
          : record.isDescriptorRequest;

      // Prepare values for insert/update
      const values = {
        ...record,
        isStreamed: isStreamedValue,
        isPassthrough: isPassthroughValue,
        isRaw: isRawValue,
        parallelToolCallsEnabled: parallelToolCallsValue,
        isVisionFallthrough: isVisionFallthroughValue,
        isDescriptorRequest: isDescriptorRequestValue,
        createdAt: record.createdAt || Date.now(),
      };

      // Use upsert: insert new record or update existing one based on requestId
      await this.ensureDb().insert(this.schema.requestUsage).values(values).onConflictDoUpdate({
        target: this.schema.requestUsage.requestId,
        set: values,
      });

      logger.debug(`Usage record saved for request ${record.requestId}`);
      // Emit both 'created' and 'completed' for backward compatibility
      this.emit('created', record);
      this.emit('completed', record);
    } catch (error) {
      logger.error('Failed to save usage record', error);
    }
  }

  emitStartedAsync(record: Partial<UsageRecord>): void {
    this.enqueueTelemetryTask(() => this.emitStarted(record));
  }

  emitUpdatedAsync(record: Partial<UsageRecord>): void {
    this.updateInFlightMeta(record);
    this.enqueueTelemetryTask(() => this.emitUpdated(record));
  }

  private enqueueTelemetryTask(task: () => Promise<void>): void {
    this.telemetryQueue = this.telemetryQueue
      .then(async () => {
        await task();
      })
      .catch((error) => {
        logger.error('Telemetry queue task failed', error);
      });
  }

  /**
   * Emit a 'started' event when a request arrives and insert a pending record to DB.
   * This allows the frontend to show in-flight requests immediately.
   * The record is inserted with durationMs=null to indicate it's still in-flight.
   */
  async emitStarted(record: Partial<UsageRecord>): Promise<void> {
    try {
      // Insert pending record with durationMs=null to indicate in-flight status
      await this.ensureDb()
        .insert(this.schema.requestUsage)
        .values({
          requestId: record.requestId!,
          clientRequestId: record.clientRequestId || null,
          sessionId: record.sessionId || null,
          agentSessionId: record.agentSessionId || null,
          date: record.date || new Date().toISOString(),
          sourceIp: record.sourceIp || null,
          apiKey: record.apiKey || null,
          attribution: record.attribution || null,
          incomingApiType: record.incomingApiType || null,
          provider: record.provider || null,
          incomingModelAlias: record.incomingModelAlias || null,
          canonicalModelName: record.canonicalModelName || null,
          selectedModelName: record.selectedModelName || null,
          outgoingApiType: record.outgoingApiType || null,
          reasoningEffort: record.reasoningEffort || null,
          startTime: record.startTime || Date.now(),
          durationMs: null, // null indicates pending/in-flight
          responseStatus: 'pending',
          isStreamed: record.isStreamed ? 1 : 0,
          isPassthrough: record.isPassthrough ? 1 : 0,
          isRaw: record.isRaw ? 1 : 0,
          requestMethod: record.requestMethod || null,
          requestPath: record.requestPath || null,
          createdAt: Date.now(),
        });
    } catch (error) {
      logger.error('Failed to insert pending usage record', error);
    }

    const eventData = {
      ...record,
      responseStatus: 'pending',
    };
    this.emit('started', eventData);
  }

  /**
   * Emit an 'updated' event with partial data as more information becomes available.
   * Also updates the pending DB record with provider/model info so the concurrency
   * endpoint can group in-flight requests by provider.
   */
  async emitUpdated(record: Partial<UsageRecord>): Promise<void> {
    this.updateInFlightMeta(record);
    // Update the pending record in DB if we have provider/model info
    if (
      record.requestId &&
      (record.provider || record.canonicalModelName || record.reasoningEffort !== undefined)
    ) {
      try {
        const updateSet: Record<string, unknown> = {};
        if (record.provider) updateSet.provider = record.provider;
        if (record.canonicalModelName) updateSet.canonicalModelName = record.canonicalModelName;
        if (record.selectedModelName) updateSet.selectedModelName = record.selectedModelName;
        if (record.reasoningEffort !== undefined)
          updateSet.reasoningEffort = record.reasoningEffort;
        if (record.requestedServiceTier !== undefined)
          updateSet.requestedServiceTier = record.requestedServiceTier;
        if (record.requestedServiceTierRaw !== undefined)
          updateSet.requestedServiceTierRaw = record.requestedServiceTierRaw;
        if (record.serviceTier !== undefined) updateSet.serviceTier = record.serviceTier;
        if (record.serviceTierRaw !== undefined) updateSet.serviceTierRaw = record.serviceTierRaw;
        if (record.incomingModelAlias) updateSet.incomingModelAlias = record.incomingModelAlias;
        if (record.apiKey) updateSet.apiKey = record.apiKey;
        if (record.attribution !== undefined) updateSet.attribution = record.attribution;

        await this.ensureDb()
          .update(this.schema.requestUsage)
          .set(updateSet)
          .where(eq(this.schema.requestUsage.requestId, record.requestId));
      } catch (error) {
        logger.error('Failed to update pending usage record', error);
      }
    }
    this.emit('updated', record);
  }

  async saveDebugLog(record: DebugLogRecord) {
    let rawRequest: string | null = null;
    let transformedRequest: string | null = null;
    let rawResponse: string | null = null;
    let transformedResponse: string | null = null;
    let rawResponseSnapshot: string | null = null;
    let transformedResponseSnapshot: string | null = null;
    let requestHeaders: string | null = null;
    let responseHeaders: string | null = null;
    let serializedBytes = 0;

    try {
      const serialize = (data: unknown): string | null => {
        if (!data) return null;
        if (typeof data === 'string') return data;
        return JSON.stringify(data);
      };

      const serializeStartedAt = performance.now();
      try {
        rawRequest = serialize(record.rawRequest);
        transformedRequest = serialize(record.transformedRequest);
        rawResponse = serialize(record.rawResponse);
        transformedResponse = serialize(record.transformedResponse);
        rawResponseSnapshot = serialize(record.rawResponseSnapshot);
        transformedResponseSnapshot = serialize(record.transformedResponseSnapshot);
        requestHeaders = serialize(record.requestHeaders);
        responseHeaders = serialize(record.responseHeaders);
      } finally {
        const elapsedMs = performance.now() - serializeStartedAt;
        serializedBytes =
          Buffer.byteLength(rawRequest ?? '') +
          Buffer.byteLength(transformedRequest ?? '') +
          Buffer.byteLength(rawResponse ?? '') +
          Buffer.byteLength(transformedResponse ?? '') +
          Buffer.byteLength(rawResponseSnapshot ?? '') +
          Buffer.byteLength(transformedResponseSnapshot ?? '') +
          Buffer.byteLength(requestHeaders ?? '') +
          Buffer.byteLength(responseHeaders ?? '');
        recordStage('debug_serialize', elapsedMs, serializedBytes);
      }

      const insertStartedAt = performance.now();
      try {
        await this.ensureDb()
          .insert(this.schema.debugLogs)
          .values({
            requestId: record.requestId,
            apiKey: record.apiKey ?? null,
            rawRequest,
            transformedRequest,
            rawResponse,
            transformedResponse,
            rawResponseSnapshot,
            transformedResponseSnapshot,
            requestHeaders,
            responseHeaders,
            responseStatus: record.responseStatus ?? null,
            createdAt: record.createdAt || Date.now(),
          });
      } finally {
        recordStage('debug_insert', performance.now() - insertStartedAt, serializedBytes);
      }

      logger.debug(`Debug log saved for request ${record.requestId}`);
    } catch (error) {
      logger.error('Failed to save debug log', error);
    }
  }

  private normalizeErrorDetails(details: unknown): string | null {
    if (!details) return null;
    if (typeof details === 'string') return details;

    const normalized =
      details && typeof details === 'object'
        ? {
            ...(details as Record<string, unknown>),
            ...('providerResponse' in (details as Record<string, unknown>) &&
            (details as Record<string, unknown>).providerResponse != null &&
            typeof (details as Record<string, unknown>).providerResponse !== 'string'
              ? {
                  providerResponse: JSON.stringify(
                    (details as Record<string, unknown>).providerResponse,
                    null,
                    2
                  ),
                }
              : {}),
          }
        : details;

    return JSON.stringify(normalized);
  }

  async saveError(requestId: string, error: any, details?: any, apiKey?: string | null) {
    try {
      // Resolve the owning key name in preference order:
      //   1. Explicit caller-supplied apiKey (most accurate).
      //   2. AsyncLocalStorage request context (keyName seeded by v1 auth
      //      middleware) — this catches error paths we haven't threaded
      //      apiKey through manually, without any DB round-trip.
      //   3. DB lookup on request_usage by requestId — last-resort fallback,
      //      which can miss attribution if the request_usage row hasn't been
      //      written yet (it's inserted via emitStartedAsync, which runs
      //      concurrently with the error path).
      let effectiveApiKey = apiKey ?? null;
      if (!effectiveApiKey) {
        const ctxKeyName = getCurrentKeyName();
        if (ctxKeyName) effectiveApiKey = ctxKeyName;
      }
      if (!effectiveApiKey) {
        try {
          const rows = await this.ensureDb()
            .select({ apiKey: this.schema.requestUsage.apiKey })
            .from(this.schema.requestUsage)
            .where(eq(this.schema.requestUsage.requestId, requestId))
            .limit(1);
          if (rows[0]?.apiKey) effectiveApiKey = rows[0].apiKey;
        } catch {
          // Best-effort; null apiKey is acceptable fallback.
        }
      }

      let errorMessage = '';
      let errorStack: string | null = null;
      let serializedDetails: string | null = null;
      let serializedBytes = 0;
      const serializeStartedAt = performance.now();
      try {
        errorMessage = error.message || String(error);
        errorStack = error.stack || null;
        serializedDetails = this.normalizeErrorDetails(details);
      } finally {
        const elapsedMs = performance.now() - serializeStartedAt;
        serializedBytes =
          Buffer.byteLength(errorMessage) +
          Buffer.byteLength(errorStack ?? '') +
          Buffer.byteLength(serializedDetails ?? '');
        recordStage('error_serialize', elapsedMs, serializedBytes);
      }

      const insertStartedAt = performance.now();
      try {
        await this.ensureDb().insert(this.schema.inferenceErrors).values({
          requestId,
          date: new Date().toISOString(),
          apiKey: effectiveApiKey,
          errorMessage,
          errorStack,
          details: serializedDetails,
          createdAt: Date.now(),
        });
      } finally {
        recordStage('error_insert', performance.now() - insertStartedAt, serializedBytes);
      }

      logger.debug(`Inference error saved for request ${requestId}`);

      // In capture-on-error mode, persist this request's debug trace even if
      // debug capture isn't otherwise enabled. No-op when the mode is off.
      DebugManager.getInstance().markForcePersist(requestId);
    } catch (e) {
      logger.error('Failed to save inference error', e);
    }
  }

  async getErrors(
    limit: number = 50,
    offset: number = 0,
    apiKey?: string
  ): Promise<{ data: any[]; total: number }> {
    try {
      const db = this.ensureDb();
      const where = apiKey ? eq(this.schema.inferenceErrors.apiKey, apiKey) : undefined;
      const query = db
        .select()
        .from(this.schema.inferenceErrors)
        .orderBy(desc(this.schema.inferenceErrors.createdAt))
        .limit(limit)
        .offset(offset);
      const [data, countRows] = await Promise.all([
        where ? query.where(where) : query,
        db
          .select({ count: sql<number>`COUNT(*)` })
          .from(this.schema.inferenceErrors)
          .where(where),
      ]);
      return { data, total: Number(countRows[0]?.count ?? 0) };
    } catch (error) {
      logger.error('Failed to get inference errors', error);
      return { data: [], total: 0 };
    }
  }

  async getErrorOwner(requestId: string): Promise<string | null> {
    try {
      const rows = await this.ensureDb()
        .select({ apiKey: this.schema.inferenceErrors.apiKey })
        .from(this.schema.inferenceErrors)
        .where(eq(this.schema.inferenceErrors.requestId, requestId))
        .limit(1);
      return rows[0]?.apiKey ?? null;
    } catch (error) {
      logger.error(`Failed to look up error owner for ${requestId}`, error);
      return null;
    }
  }

  async getDebugLogOwner(requestId: string): Promise<string | null> {
    try {
      const rows = await this.ensureDb()
        .select({ apiKey: this.schema.debugLogs.apiKey })
        .from(this.schema.debugLogs)
        .where(eq(this.schema.debugLogs.requestId, requestId))
        .limit(1);
      return rows[0]?.apiKey ?? null;
    } catch (error) {
      logger.error(`Failed to look up debug log owner for ${requestId}`, error);
      return null;
    }
  }

  async deleteError(requestId: string): Promise<boolean> {
    try {
      await this.ensureDb()
        .delete(this.schema.inferenceErrors)
        .where(eq(this.schema.inferenceErrors.requestId, requestId));
      return true;
    } catch (error) {
      logger.error(`Failed to delete error log for ${requestId}`, error);
      return false;
    }
  }

  async deleteAllErrors(beforeDate?: Date): Promise<boolean> {
    try {
      if (beforeDate) {
        await this.ensureDb()
          .delete(this.schema.inferenceErrors)
          .where(lte(this.schema.inferenceErrors.date, beforeDate.toISOString()));
        logger.debug(`Deleted error logs older than ${beforeDate.toISOString()}`);
      } else {
        await this.ensureDb().delete(this.schema.inferenceErrors);
        logger.debug('Deleted all error logs');
      }
      return true;
    } catch (error) {
      logger.error('Failed to delete all error logs', error);
      return false;
    }
  }

  async getDebugLogs(
    limit: number = 50,
    offset: number = 0,
    apiKey?: string
  ): Promise<{
    data: { requestId: string; createdAt: number; responseStatus: number | null }[];
    total: number;
  }> {
    try {
      const db = this.ensureDb();
      const where = apiKey ? eq(this.schema.debugLogs.apiKey, apiKey) : undefined;
      const query = db
        .select({
          requestId: this.schema.debugLogs.requestId,
          createdAt: this.schema.debugLogs.createdAt,
          responseStatus: this.schema.debugLogs.responseStatus,
        })
        .from(this.schema.debugLogs)
        .orderBy(desc(this.schema.debugLogs.createdAt))
        .limit(limit)
        .offset(offset);
      const [results, countRows] = await Promise.all([
        where ? query.where(where) : query,
        db
          .select({ count: sql<number>`COUNT(*)` })
          .from(this.schema.debugLogs)
          .where(where),
      ]);

      return {
        data: results.map((row: any) => ({
          requestId: row.requestId,
          createdAt: row.createdAt,
          responseStatus: row.responseStatus,
        })),
        total: Number(countRows[0]?.count ?? 0),
      };
    } catch (error) {
      logger.error('Failed to get debug logs', error);
      return { data: [], total: 0 };
    }
  }

  async getDebugLog(requestId: string): Promise<DebugLogRecord | null> {
    try {
      const results = await this.ensureDb()
        .select()
        .from(this.schema.debugLogs)
        .where(eq(this.schema.debugLogs.requestId, requestId));

      if (!results || results.length === 0) return null;

      const row = results[0];
      if (!row) return null;

      return {
        requestId: row.requestId,
        createdAt: row.createdAt,
        rawRequest: row.rawRequest,
        transformedRequest: row.transformedRequest,
        rawResponse: row.rawResponse,
        transformedResponse: row.transformedResponse,
        rawResponseSnapshot: row.rawResponseSnapshot,
        transformedResponseSnapshot: row.transformedResponseSnapshot,
        requestHeaders: row.requestHeaders,
        responseHeaders: row.responseHeaders,
        responseStatus: row.responseStatus,
      };
    } catch (error) {
      logger.error(`Failed to get debug log for ${requestId}`, error);
      return null;
    }
  }

  async deleteDebugLog(requestId: string): Promise<boolean> {
    try {
      await this.ensureDb()
        .delete(this.schema.debugLogs)
        .where(eq(this.schema.debugLogs.requestId, requestId));
      return true;
    } catch (error) {
      logger.error(`Failed to delete debug log for ${requestId}`, error);
      return false;
    }
  }

  async deleteAllDebugLogs(beforeDate?: Date): Promise<boolean> {
    try {
      if (beforeDate) {
        await this.ensureDb()
          .delete(this.schema.debugLogs)
          .where(lt(this.schema.debugLogs.createdAt, beforeDate.getTime()));
        logger.debug(`Deleted debug logs older than ${beforeDate.toISOString()}`);
      } else {
        await this.ensureDb().delete(this.schema.debugLogs);
        logger.debug('Deleted all debug logs');
      }
      return true;
    } catch (error) {
      logger.error('Failed to delete all debug logs', error);
      return false;
    }
  }

  async getUsage(
    filters: UsageFilters,
    pagination: PaginationOptions
  ): Promise<{ data: UsageRecord[]; total: number }> {
    const db = this.ensureDb();
    const schema = this.schema!;
    const conditions = [];

    if (filters.requestId) {
      conditions.push(eq(schema.requestUsage.requestId, filters.requestId));
    }
    if (filters.clientRequestId) {
      conditions.push(eq(schema.requestUsage.clientRequestId, filters.clientRequestId));
    }
    if (filters.sessionId) {
      conditions.push(eq(schema.requestUsage.sessionId, filters.sessionId));
    }
    if (filters.startDate) {
      conditions.push(gte(schema.requestUsage.date, filters.startDate));
    }
    if (filters.endDate) {
      conditions.push(lte(schema.requestUsage.date, filters.endDate));
    }
    if (filters.incomingApiType) {
      conditions.push(eq(schema.requestUsage.incomingApiType, filters.incomingApiType));
    }
    if (filters.apiKey) {
      if (filters.apiKeyMatch === 'exact') {
        conditions.push(eq(schema.requestUsage.apiKey, filters.apiKey));
      } else {
        conditions.push(like(schema.requestUsage.apiKey, `%${filters.apiKey}%`));
      }
    }
    if (filters.provider) {
      conditions.push(like(schema.requestUsage.provider, `%${filters.provider}%`));
    }
    if (filters.incomingModelAlias) {
      conditions.push(
        like(schema.requestUsage.incomingModelAlias, `%${filters.incomingModelAlias}%`)
      );
    }
    if (filters.selectedModelName) {
      conditions.push(
        like(schema.requestUsage.selectedModelName, `%${filters.selectedModelName}%`)
      );
    }
    if (filters.outgoingApiType) {
      conditions.push(eq(schema.requestUsage.outgoingApiType, filters.outgoingApiType));
    }
    if (filters.minDurationMs !== undefined) {
      conditions.push(gte(schema.requestUsage.durationMs, filters.minDurationMs));
    }
    if (filters.maxDurationMs !== undefined) {
      conditions.push(lte(schema.requestUsage.durationMs, filters.maxDurationMs));
    }
    if (filters.responseStatus) {
      conditions.push(eq(schema.requestUsage.responseStatus, filters.responseStatus));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const sortFieldMap = {
      date: schema.requestUsage.date,
      apiKey: schema.requestUsage.apiKey,
      provider: schema.requestUsage.provider,
      incomingModelAlias: schema.requestUsage.incomingModelAlias,
      costTotal: schema.requestUsage.costTotal,
      durationMs: schema.requestUsage.durationMs,
    } satisfies Record<UsageSortField, any>;
    const sortBy =
      pagination.sortBy && sortFieldMap[pagination.sortBy] ? pagination.sortBy : 'date';
    const sortColumn = sortFieldMap[sortBy];
    const sortDir = pagination.sortDir === 'asc' ? 'asc' : 'desc';

    try {
      const data = await db
        .select({
          requestId: schema.requestUsage.requestId,
          clientRequestId: schema.requestUsage.clientRequestId,
          sessionId: schema.requestUsage.sessionId,
          agentSessionId: schema.requestUsage.agentSessionId,
          date: schema.requestUsage.date,
          sourceIp: schema.requestUsage.sourceIp,
          apiKey: schema.requestUsage.apiKey,
          attribution: schema.requestUsage.attribution,
          incomingApiType: schema.requestUsage.incomingApiType,
          provider: schema.requestUsage.provider,
          attemptCount: schema.requestUsage.attemptCount,
          retryHistory: schema.requestUsage.retryHistory,
          incomingModelAlias: schema.requestUsage.incomingModelAlias,
          canonicalModelName: schema.requestUsage.canonicalModelName,
          selectedModelName: schema.requestUsage.selectedModelName,
          finalAttemptProvider: schema.requestUsage.finalAttemptProvider,
          finalAttemptModel: schema.requestUsage.finalAttemptModel,
          upstreamModel: schema.requestUsage.upstreamModel,
          allAttemptedProviders: schema.requestUsage.allAttemptedProviders,
          outgoingApiType: schema.requestUsage.outgoingApiType,
          reasoningEffort: schema.requestUsage.reasoningEffort,
          requestedServiceTier: schema.requestUsage.requestedServiceTier,
          requestedServiceTierRaw: schema.requestUsage.requestedServiceTierRaw,
          serviceTier: schema.requestUsage.serviceTier,
          serviceTierRaw: schema.requestUsage.serviceTierRaw,
          tokensInput: schema.requestUsage.tokensInput,
          tokensOutput: schema.requestUsage.tokensOutput,
          tokensReasoning: schema.requestUsage.tokensReasoning,
          tokensCached: schema.requestUsage.tokensCached,
          tokensCacheWrite: schema.requestUsage.tokensCacheWrite,
          tokensEstimated: schema.requestUsage.tokensEstimated,
          costInput: schema.requestUsage.costInput,
          costOutput: schema.requestUsage.costOutput,
          costCached: schema.requestUsage.costCached,
          costCacheWrite: schema.requestUsage.costCacheWrite,
          costTotal: schema.requestUsage.costTotal,
          costSource: schema.requestUsage.costSource,
          costMetadata: schema.requestUsage.costMetadata,
          startTime: schema.requestUsage.startTime,
          durationMs: schema.requestUsage.durationMs,
          ttftMs: schema.requestUsage.ttftMs,
          tokensPerSec: schema.requestUsage.tokensPerSec,
          isStreamed: schema.requestUsage.isStreamed,
          isPassthrough: schema.requestUsage.isPassthrough,
          isRaw: schema.requestUsage.isRaw,
          requestMethod: schema.requestUsage.requestMethod,
          requestPath: schema.requestUsage.requestPath,
          responseStatus: schema.requestUsage.responseStatus,
          toolsDefined: schema.requestUsage.toolsDefined,
          messageCount: schema.requestUsage.messageCount,
          parallelToolCallsEnabled: schema.requestUsage.parallelToolCallsEnabled,
          toolCallsCount: schema.requestUsage.toolCallsCount,
          toolNames: schema.requestUsage.toolNames,
          finishReason: schema.requestUsage.finishReason,
          kwhUsed: schema.requestUsage.kwhUsed,
          responseBytes: schema.requestUsage.responseBytes,
          semanticBytes: schema.requestUsage.semanticBytes,
          hasDebug: sql<boolean>`EXISTS(SELECT 1 FROM ${schema.debugLogs} dl WHERE dl.request_id = request_usage.request_id)`,
          hasError: sql<boolean>`EXISTS(SELECT 1 FROM ${schema.inferenceErrors} ie WHERE ie.request_id = request_usage.request_id)`,
        })
        .from(schema.requestUsage)
        .where(whereClause)
        .orderBy(
          sortDir === 'asc' ? asc(sortColumn) : desc(sortColumn),
          desc(schema.requestUsage.date)
        )
        .limit(pagination.limit)
        .offset(pagination.offset);

      const mappedData: UsageRecord[] = data.map((row: any) => ({
        requestId: row.requestId,
        clientRequestId: row.clientRequestId,
        sessionId: row.sessionId,
        agentSessionId: row.agentSessionId,
        date: row.date,
        sourceIp: row.sourceIp,
        apiKey: row.apiKey,
        attribution: row.attribution,
        incomingApiType: row.incomingApiType ?? '',
        provider: row.provider,
        attemptCount: row.attemptCount ?? 1,
        retryHistory: row.retryHistory,
        incomingModelAlias: row.incomingModelAlias,
        canonicalModelName: row.canonicalModelName,
        selectedModelName: row.selectedModelName,
        finalAttemptProvider: row.finalAttemptProvider,
        finalAttemptModel: row.finalAttemptModel,
        upstreamModel: (row as any).upstreamModel ?? null,
        allAttemptedProviders: row.allAttemptedProviders,
        outgoingApiType: row.outgoingApiType,
        reasoningEffort: row.reasoningEffort,
        requestedServiceTier: row.requestedServiceTier,
        requestedServiceTierRaw: row.requestedServiceTierRaw,
        serviceTier: row.serviceTier,
        serviceTierRaw: row.serviceTierRaw,
        tokensInput: row.tokensInput,
        tokensOutput: row.tokensOutput,
        tokensReasoning: row.tokensReasoning,
        tokensCached: row.tokensCached,
        tokensCacheWrite: row.tokensCacheWrite,
        tokensEstimated: row.tokensEstimated,
        costInput: row.costInput,
        costOutput: row.costOutput,
        costCached: row.costCached,
        costCacheWrite: row.costCacheWrite,
        costTotal: row.costTotal,
        costSource: row.costSource,
        costMetadata: row.costMetadata,
        startTime: row.startTime,
        durationMs: row.durationMs,
        isStreamed: !!row.isStreamed,
        responseStatus: row.responseStatus ?? '',
        ttftMs: row.ttftMs,
        tokensPerSec: row.tokensPerSec,
        hasDebug: !!row.hasDebug,
        hasError: !!row.hasError,
        isPassthrough: !!row.isPassthrough,
        isRaw: !!row.isRaw,
        requestMethod: row.requestMethod,
        requestPath: row.requestPath,
        toolsDefined: row.toolsDefined,
        messageCount: row.messageCount,
        parallelToolCallsEnabled: !!row.parallelToolCallsEnabled,
        toolCallsCount: row.toolCallsCount,
        toolNames: row.toolNames,
        finishReason: row.finishReason,
        kwhUsed: row.kwhUsed,
        responseBytes: row.responseBytes ?? null,
        semanticBytes: row.semanticBytes ?? null,
      }));

      const countResults = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.requestUsage)
        .where(whereClause);

      const total = countResults[0]?.count ?? 0;

      return {
        data: mappedData,
        total,
      };
    } catch (error) {
      logger.error('Failed to query usage', error);
      throw error;
    }
  }

  /**
   * One row per client session (requests sharing `session_id`), newest activity
   * first. The activity window filters whole sessions by their last request, so
   * a session that straddles the window keeps its full aggregates.
   */
  async getSessions(
    filters: SessionFilters,
    pagination: { limit: number; offset: number }
  ): Promise<SessionSummary[]> {
    const db = this.ensureDb();
    const t = this.schema!.requestUsage;
    const lastStart = sql`max(${t.startTime})`;

    const conditions = [isNotNull(t.sessionId)];
    if (filters.apiKey) {
      conditions.push(
        filters.apiKeyMatch === 'exact'
          ? eq(t.apiKey, filters.apiKey)
          : like(t.apiKey, `%${filters.apiKey}%`)
      );
    }
    const having = [];
    if (filters.activeAfter !== undefined) having.push(gte(lastStart, filters.activeAfter));
    if (filters.activeBefore !== undefined) having.push(lte(lastStart, filters.activeBefore));

    try {
      const rows = await db
        .select({
          sessionId: t.sessionId,
          apiKey: sql<string | null>`max(${t.apiKey})`,
          requests: sql<number>`count(*)`,
          agents: sql<number>`count(distinct ${t.agentSessionId})`,
          startTime: sql<number>`min(${t.startTime})`,
          endTime: sql<number>`max(${t.startTime} + coalesce(${t.durationMs}, 0))`,
          costTotal: sql<number>`coalesce(sum(${t.costTotal}), 0)`,
          tokens: sql<number>`coalesce(sum(coalesce(${t.tokensInput}, 0) + coalesce(${t.tokensOutput}, 0) + coalesce(${t.tokensCached}, 0) + coalesce(${t.tokensCacheWrite}, 0)), 0)`,
          toolCalls: sql<number>`coalesce(sum(${t.toolCallsCount}), 0)`,
        })
        .from(t)
        .where(and(...conditions))
        .groupBy(t.sessionId)
        .having(having.length > 0 ? and(...having) : undefined)
        .orderBy(desc(lastStart))
        .limit(pagination.limit)
        .offset(pagination.offset);

      return rows.map((row: SessionAggregateRow) => ({
        sessionId: row.sessionId!,
        apiKey: row.apiKey,
        requests: Number(row.requests),
        agents: Number(row.agents),
        startTime: Number(row.startTime),
        endTime: Number(row.endTime),
        costTotal: Number(row.costTotal),
        tokens: Number(row.tokens),
        toolCalls: Number(row.toolCalls),
      }));
    } catch (error) {
      logger.error('Failed to query sessions', error);
      throw error;
    }
  }

  async deleteUsageLog(requestId: string): Promise<boolean> {
    try {
      await this.ensureDb()
        .delete(this.schema.requestUsage)
        .where(eq(this.schema.requestUsage.requestId, requestId));
      return true;
    } catch (error) {
      logger.error(`Failed to delete usage log for ${requestId}`, error);
      return false;
    }
  }

  async deleteAllUsageLogs(beforeDate?: Date): Promise<boolean> {
    try {
      if (beforeDate) {
        await this.ensureDb()
          .delete(this.schema.requestUsage)
          .where(lte(this.schema.requestUsage.date, beforeDate.toISOString()));
        logger.debug(`Deleted usage logs older than ${beforeDate.toISOString()}`);
      } else {
        await this.ensureDb().delete(this.schema.requestUsage);
        logger.debug('Deleted all usage logs');
      }
      return true;
    } catch (error) {
      logger.error('Failed to delete usage logs', error);
      return false;
    }
  }

  async deletePerformanceByModel(model: string): Promise<boolean> {
    try {
      this.ensureDb();

      await this.db!.delete(this.schema.providerPerformance).where(
        sql`COALESCE(${this.schema.providerPerformance.canonicalModelName}, ${this.schema.providerPerformance.model}) = ${model}`
      );

      logger.debug(`Deleted performance data for model: ${model}`);
      return true;
    } catch (error) {
      logger.error(`Failed to delete performance data for model ${model}`, error);
      return false;
    }
  }

  async updatePerformanceMetrics(
    provider: string,
    model: string,
    canonicalModelName: string | null,
    timeToFirstTokenMs: number | null,
    outputTokens: number | null,
    durationMs: number,
    requestId: string,
    success: boolean = true
  ) {
    try {
      const retentionLimit = this.getPerformanceRetentionLimit();

      let tokensPerSec: number | null = null;
      let e2eTokensPerSec: number | null = null;
      if (success && outputTokens && durationMs > 0) {
        const streamingTimeMs = timeToFirstTokenMs ? durationMs - timeToFirstTokenMs : durationMs;
        tokensPerSec = streamingTimeMs > 0 ? (outputTokens / streamingTimeMs) * 1000 : null;
        e2eTokensPerSec = (outputTokens / durationMs) * 1000;
      }

      await this.ensureDb()
        .insert(this.schema.providerPerformance)
        .values({
          provider,
          model,
          canonicalModelName,
          requestId,
          timeToFirstTokenMs: success ? timeToFirstTokenMs : null,
          totalTokens: success ? outputTokens : null,
          durationMs: success ? durationMs : null,
          tokensPerSec,
          e2eTokensPerSec: success ? e2eTokensPerSec : null,
          successCount: success ? 1 : 0,
          failureCount: success ? 0 : 1,
          createdAt: Date.now(),
        });

      const subquery = this.ensureDb()
        .select({ id: this.schema.providerPerformance.id })
        .from(this.schema.providerPerformance)
        .where(
          and(
            sql`${this.schema.providerPerformance.provider} = ${provider}`,
            sql`${this.schema.providerPerformance.model} = ${model}`
          )
        )
        .orderBy(desc(this.schema.providerPerformance.createdAt))
        .limit(retentionLimit)
        .as('sub');

      await this.ensureDb()
        .delete(this.schema.providerPerformance)
        .where(
          and(
            eq(this.schema.providerPerformance.provider, provider),
            eq(this.schema.providerPerformance.model, model),
            sql`${this.schema.providerPerformance.id} NOT IN (SELECT id FROM ${subquery})`
          )
        );

      logger.debug(`Performance metrics updated for ${provider}:${model}`);
    } catch (error) {
      logger.error(`Failed to update performance metrics for ${provider}:${model}`, error);
    }
  }

  async recordSuccessfulAttempt(
    provider: string,
    model: string,
    canonicalModelName: string | null,
    requestId: string,
    metadata?: {
      isVisionFallthrough?: boolean;
      isDescriptorRequest?: boolean;
      visionFallthroughModel?: string;
    }
  ) {
    if (metadata) {
      try {
        await this.ensureDb()
          .update(this.schema.requestUsage)
          .set({
            isVisionFallthrough: metadata.isVisionFallthrough ? 1 : 0,
            isDescriptorRequest: metadata.isDescriptorRequest ? 1 : 0,
            visionFallthroughModel: metadata.visionFallthroughModel ?? null,
          })
          .where(eq(this.schema.requestUsage.requestId, requestId));
      } catch (error) {
        logger.error('Failed to update vision fallthrough metadata', error);
      }
    }

    await this.updatePerformanceMetrics(
      provider,
      model,
      canonicalModelName,
      null,
      null,
      0,
      requestId,
      true
    );
  }

  async recordFailedAttempt(
    provider: string,
    model: string,
    canonicalModelName: string | null,
    requestId: string,
    metadata?: {
      isVisionFallthrough?: boolean;
      isDescriptorRequest?: boolean;
      visionFallthroughModel?: string;
    }
  ) {
    if (metadata) {
      try {
        await this.ensureDb()
          .update(this.schema.requestUsage)
          .set({
            isVisionFallthrough: metadata.isVisionFallthrough ? 1 : 0,
            isDescriptorRequest: metadata.isDescriptorRequest ? 1 : 0,
            visionFallthroughModel: metadata.visionFallthroughModel ?? null,
          })
          .where(eq(this.schema.requestUsage.requestId, requestId));
      } catch (error) {
        logger.error('Failed to update vision fallthrough metadata for failed attempt', error);
      }
    }

    await this.updatePerformanceMetrics(
      provider,
      model,
      canonicalModelName,
      null,
      null,
      0,
      requestId,
      false
    );
  }

  async getProviderPerformance(provider?: string, model?: string): Promise<any[]> {
    this.ensureDb();

    try {
      const conditions = [];

      if (provider) {
        conditions.push(eq(this.schema.providerPerformance.provider, provider));
      }
      if (model) {
        conditions.push(eq(this.schema.providerPerformance.model, model));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const perfRows = await this.db!.select({
        provider: this.schema.providerPerformance.provider,
        model: this.schema.providerPerformance.model,
        targetModel: this.schema.providerPerformance.model,
        avgTtftMs: sql<number>`AVG(${this.schema.providerPerformance.timeToFirstTokenMs})`,
        minTtftMs: sql<number>`MIN(${this.schema.providerPerformance.timeToFirstTokenMs})`,
        maxTtftMs: sql<number>`MAX(${this.schema.providerPerformance.timeToFirstTokenMs})`,
        avgTokensPerSec: sql<number>`AVG(${this.schema.providerPerformance.tokensPerSec})`,
        minTokensPerSec: sql<number>`MIN(${this.schema.providerPerformance.tokensPerSec})`,
        maxTokensPerSec: sql<number>`MAX(${this.schema.providerPerformance.tokensPerSec})`,
        avgE2eTokensPerSec: sql<number>`AVG(${this.schema.providerPerformance.e2eTokensPerSec})`,
        minE2eTokensPerSec: sql<number>`MIN(${this.schema.providerPerformance.e2eTokensPerSec})`,
        maxE2eTokensPerSec: sql<number>`MAX(${this.schema.providerPerformance.e2eTokensPerSec})`,
        sampleCount: sql<number>`COUNT(*)`,
        successCount: sql<number>`SUM(${this.schema.providerPerformance.successCount})`,
        failureCount: sql<number>`SUM(${this.schema.providerPerformance.failureCount})`,
        lastUpdated: sql<number>`MAX(${this.schema.providerPerformance.createdAt})`,
      })
        .from(this.schema.providerPerformance)
        .leftJoin(
          this.schema.requestUsage,
          eq(this.schema.providerPerformance.requestId, this.schema.requestUsage.requestId)
        )
        .where(whereClause)
        .groupBy(this.schema.providerPerformance.provider, this.schema.providerPerformance.model)
        .orderBy(desc(sql`AVG(${this.schema.providerPerformance.tokensPerSec})`));

      const mappedRows = perfRows.map((row: any) => ({
        provider: row.provider,
        model: row.model,
        target_model: row.targetModel,
        avg_ttft_ms: row.avgTtftMs ?? 0,
        min_ttft_ms: row.minTtftMs ?? 0,
        max_ttft_ms: row.maxTtftMs ?? 0,
        avg_tokens_per_sec: row.avgTokensPerSec ?? 0,
        min_tokens_per_sec: row.minTokensPerSec ?? 0,
        max_tokens_per_sec: row.maxTokensPerSec ?? 0,
        avg_e2e_tokens_per_sec: row.avgE2eTokensPerSec ?? 0,
        min_e2e_tokens_per_sec: row.minE2eTokensPerSec ?? 0,
        max_e2e_tokens_per_sec: row.maxE2eTokensPerSec ?? 0,
        sample_count: row.sampleCount ?? 0,
        success_count: row.successCount ?? 0,
        failure_count: row.failureCount ?? 0,
        last_updated: row.lastUpdated ?? 0,
      }));

      // When filtering by canonical model, include providers seen in request usage
      // even if no provider_performance row exists yet for that provider/model.
      if (model) {
        const usageConditions = [eq(this.schema.requestUsage.canonicalModelName, model)];
        if (provider) {
          usageConditions.push(eq(this.schema.requestUsage.provider, provider));
        }

        const usageProviders = await this.db!.select({
          provider: this.schema.requestUsage.provider,
        })
          .from(this.schema.requestUsage)
          .where(and(...usageConditions))
          .groupBy(this.schema.requestUsage.provider);

        const existingProviders = new Set(mappedRows.map((row: any) => row.provider));
        for (const usageProvider of usageProviders) {
          if (!existingProviders.has(usageProvider.provider)) {
            mappedRows.push({
              provider: usageProvider.provider,
              model,
              target_model: model,
              avg_ttft_ms: 0,
              min_ttft_ms: 0,
              max_ttft_ms: 0,
              avg_tokens_per_sec: 0,
              min_tokens_per_sec: 0,
              max_tokens_per_sec: 0,
              avg_e2e_tokens_per_sec: 0,
              min_e2e_tokens_per_sec: 0,
              max_e2e_tokens_per_sec: 0,
              sample_count: 0,
              success_count: 0,
              failure_count: 0,
              last_updated: 0,
            });
          }
        }
      }

      return mappedRows;
    } catch (error) {
      logger.error('Failed to get provider performance', { provider, model, error });
      return [];
    }
  }
}
