import { and, eq, gte, isNotNull, sql } from 'drizzle-orm';

import { getDatabase, getSchema } from '../../db/client';
import { logger } from '../../utils/logger';

export const DEFAULT_CALIBRATION_INTERVAL_MS = 60 * 60 * 1000;
export const CALIBRATION_WINDOW_DAYS = 14;
export const CALIBRATION_MIN_OUTPUT_TOKENS = 50;
export const CALIBRATION_MIN_SAMPLES = 3;
export const CALIBRATION_MIN_RATIO = 5;
export const CALIBRATION_MAX_RATIO = 1500;
export const CALIBRATION_CLAMP_MIN = 8;
export const CALIBRATION_CLAMP_MAX = 1200;

export type BytesPerTokenSource = 'calibrated' | 'default';

export interface CalibrationLookupContext {
  provider?: string | null;
  model?: string | null;
  incomingApiType?: string | null;
  outgoingApiType?: string | null;
  isPassthrough?: boolean | null;
  isStreamed?: boolean | null;
}

export interface BytesPerTokenResolution {
  bytesPerToken: number;
  source: BytesPerTokenSource;
}

export interface BytesPerTokenCalibratorOptions {
  windowDays?: number;
  minOutputTokens?: number;
  minSamples?: number;
  minRatio?: number;
  maxRatio?: number;
  clampMin?: number;
  clampMax?: number;
}

interface BucketAccumulator {
  semanticBytes: number;
  outputTokens: number;
  sampleCount: number;
}

function normalizePart(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function toValidatedIntRaw(value: number, name: string) {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid calibration option ${name}: ${value}`);
  }
  return sql.raw(String(Math.floor(value)));
}

function addToBucket(
  buckets: Map<string, BucketAccumulator>,
  key: string,
  semanticBytes: number,
  outputTokens: number,
  sampleCount: number
): void {
  const existing = buckets.get(key);
  if (existing) {
    existing.semanticBytes += semanticBytes;
    existing.outputTokens += outputTokens;
    existing.sampleCount += sampleCount;
  } else {
    buckets.set(key, { semanticBytes, outputTokens, sampleCount });
  }
}

/**
 * Static fallback bytes-per-token estimate matching `packages/frontend/src/lib/format.ts`.
 */
export function getDefaultBytesPerToken(
  ctx: Pick<CalibrationLookupContext, 'incomingApiType' | 'outgoingApiType' | 'isStreamed'>
): number {
  if (ctx.isStreamed === false) {
    return 4.5;
  }

  const apiType = (ctx.incomingApiType || ctx.outgoingApiType || '').toLowerCase();

  if (apiType.includes('anthropic') || apiType.includes('messages') || apiType === 'oauth') {
    return 140;
  }

  if (apiType.includes('responses')) {
    return 200;
  }

  if (apiType.includes('openai') || apiType.includes('chat') || apiType.includes('antigravity')) {
    return 215;
  }

  if (apiType.includes('gemini') || apiType.includes('google')) {
    return 140;
  }

  return 140;
}

/**
 * Calibrates streaming wire bytes-per-token ratios from recent successful
 * requests in `request_usage`, rolling up across a 4-tier specificity cascade.
 */
export class BytesPerTokenCalibrator {
  private readonly windowDays: number;
  private readonly minOutputTokens: number;
  private readonly minSamples: number;
  private readonly minRatio: number;
  private readonly maxRatio: number;
  private readonly clampMin: number;
  private readonly clampMax: number;

  private cache = new Map<string, number>();
  private refreshInterval: ReturnType<typeof setInterval> | null = null;
  private inFlightRefresh: Promise<void> | null = null;

  constructor(options: BytesPerTokenCalibratorOptions = {}) {
    this.windowDays = options.windowDays ?? CALIBRATION_WINDOW_DAYS;
    this.minOutputTokens = options.minOutputTokens ?? CALIBRATION_MIN_OUTPUT_TOKENS;
    this.minSamples = options.minSamples ?? CALIBRATION_MIN_SAMPLES;
    this.minRatio = options.minRatio ?? CALIBRATION_MIN_RATIO;
    this.maxRatio = options.maxRatio ?? CALIBRATION_MAX_RATIO;
    this.clampMin = options.clampMin ?? CALIBRATION_CLAMP_MIN;
    this.clampMax = options.clampMax ?? CALIBRATION_CLAMP_MAX;
  }

  start(intervalMs: number = DEFAULT_CALIBRATION_INTERVAL_MS): void {
    if (this.refreshInterval) {
      return;
    }

    void this.triggerRefresh();

    this.refreshInterval = setInterval(() => {
      void this.triggerRefresh();
    }, intervalMs);
    this.refreshInterval.unref?.();
  }

  triggerRefresh(): Promise<void> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const promise = this.refresh()
      .catch((error) => {
        logger.error('Failed to refresh bytes-per-token calibration cache', error);
      })
      .finally(() => {
        if (this.inFlightRefresh === promise) {
          this.inFlightRefresh = null;
        }
      });

    this.inFlightRefresh = promise;
    return promise;
  }

  async stop(): Promise<void> {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
    if (this.inFlightRefresh) {
      await this.inFlightRefresh;
    }
  }

  async refresh(): Promise<void> {
    const db = getDatabase() as any;
    const schema = getSchema();
    const ru = schema.requestUsage;

    const cutoffIso = new Date(Date.now() - this.windowDays * 24 * 60 * 60 * 1000).toISOString();
    const providerExpr = sql<string>`COALESCE(${ru.finalAttemptProvider}, ${ru.provider})`;
    const modelExpr = sql<string>`COALESCE(${ru.finalAttemptModel}, ${ru.selectedModelName})`;
    const totalOutExpr = sql<number>`(COALESCE(${ru.tokensOutput}, 0) + COALESCE(${ru.tokensReasoning}, 0))`;

    const minOutRaw = toValidatedIntRaw(this.minOutputTokens, 'minOutputTokens');
    const minRatioRaw = toValidatedIntRaw(this.minRatio, 'minRatio');
    const maxRatioRaw = toValidatedIntRaw(this.maxRatio, 'maxRatio');

    const rows = await db
      .select({
        provider: providerExpr,
        model: modelExpr,
        incomingApiType: ru.incomingApiType,
        isPassthrough: ru.isPassthrough,
        totalSemanticBytes: sql<number>`SUM(${ru.semanticBytes})`,
        totalOutputTokens: sql<number>`SUM(${totalOutExpr})`,
        sampleCount: sql<number>`COUNT(*)`,
      })
      .from(ru)
      .where(
        and(
          gte(ru.date, cutoffIso),
          eq(ru.isStreamed, 1),
          eq(ru.responseStatus, 'success'),
          eq(ru.tokensEstimated, 0),
          isNotNull(ru.semanticBytes),
          sql`${ru.semanticBytes} > 0`,
          sql`${totalOutExpr} >= ${minOutRaw}`,
          sql`${ru.semanticBytes} >= ${totalOutExpr} * ${minRatioRaw}`,
          sql`${ru.semanticBytes} <= ${totalOutExpr} * ${maxRatioRaw}`
        )
      )
      .groupBy(providerExpr, modelExpr, ru.incomingApiType, ru.isPassthrough);

    const buckets = new Map<string, BucketAccumulator>();

    for (const row of rows) {
      const provider = normalizePart(row.provider);
      const model = normalizePart(row.model);
      const apiType = normalizePart(row.incomingApiType);
      const mode = Number(row.isPassthrough) === 1 ? '1' : '0';

      const semanticBytes = Number(row.totalSemanticBytes ?? 0);
      const outputTokens = Number(row.totalOutputTokens ?? 0);
      const sampleCount = Number(row.sampleCount ?? 0);

      if (
        !Number.isFinite(semanticBytes) ||
        !Number.isFinite(outputTokens) ||
        !Number.isFinite(sampleCount) ||
        semanticBytes <= 0 ||
        outputTokens <= 0 ||
        sampleCount <= 0
      ) {
        continue;
      }

      if (provider && model && apiType) {
        addToBucket(
          buckets,
          `pm:${provider}|${model}|${apiType}|${mode}`,
          semanticBytes,
          outputTokens,
          sampleCount
        );
        addToBucket(
          buckets,
          `pm_any:${provider}|${model}|${apiType}`,
          semanticBytes,
          outputTokens,
          sampleCount
        );
      }
      if (provider && apiType) {
        addToBucket(
          buckets,
          `p:${provider}|${apiType}|${mode}`,
          semanticBytes,
          outputTokens,
          sampleCount
        );
      }
      if (apiType) {
        addToBucket(buckets, `a:${apiType}|${mode}`, semanticBytes, outputTokens, sampleCount);
      }
    }

    const nextCache = new Map<string, number>();
    for (const [key, bucket] of buckets) {
      if (bucket.sampleCount >= this.minSamples && bucket.outputTokens > 0) {
        const rawRatio = bucket.semanticBytes / bucket.outputTokens;
        const clamped = Math.min(this.clampMax, Math.max(this.clampMin, rawRatio));
        nextCache.set(key, Math.round(clamped * 10) / 10);
      }
    }

    this.cache = nextCache;
  }

  resolve(ctx: CalibrationLookupContext): BytesPerTokenResolution {
    if (ctx.isStreamed === false) {
      return { bytesPerToken: 4.5, source: 'default' };
    }

    const provider = normalizePart(ctx.provider);
    const model = normalizePart(ctx.model);
    const apiType = normalizePart(ctx.incomingApiType) || normalizePart(ctx.outgoingApiType);
    const mode = ctx.isPassthrough ? '1' : '0';

    const keys: string[] = [];
    if (provider && model && apiType) {
      keys.push(`pm:${provider}|${model}|${apiType}|${mode}`);
      keys.push(`pm_any:${provider}|${model}|${apiType}`);
    }
    if (provider && apiType) {
      keys.push(`p:${provider}|${apiType}|${mode}`);
    }
    if (apiType) {
      keys.push(`a:${apiType}|${mode}`);
    }

    for (const key of keys) {
      const calibrated = this.cache.get(key);
      if (calibrated !== undefined) {
        return { bytesPerToken: calibrated, source: 'calibrated' };
      }
    }

    return { bytesPerToken: getDefaultBytesPerToken(ctx), source: 'default' };
  }
}
