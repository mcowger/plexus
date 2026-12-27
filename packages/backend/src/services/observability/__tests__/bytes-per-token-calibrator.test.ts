import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import Fastify from 'fastify';

import { mockLogger } from '../../../../test/mocks';
import { registerSpy } from '../../../../test/test-utils';
import * as dbClient from '../../../db/client';
import { closeDatabase, getDatabase, getSchema, initializeDatabase } from '../../../db/client';
import { runMigrations } from '../../../db/migrate';
import { registerUsageRoutes } from '../../../routes/management/usage';
import type { UsageRecord } from '../../../types/usage';
import { StallInspector } from '../../inspectors/stall-inspector';
import { BytesPerTokenCalibrator, getDefaultBytesPerToken } from '../bytes-per-token-calibrator';
import { UsageStorageService } from '../usage-storage';

const DAY_MS = 24 * 60 * 60 * 1000;

function makeUsageRecord(requestId: string, overrides: Partial<UsageRecord> = {}): UsageRecord {
  const ageDays = 0;
  const now = Date.now() - ageDays * DAY_MS;
  return {
    requestId,
    date: new Date(now).toISOString(),
    sourceIp: '127.0.0.1',
    apiKey: 'test-key',
    attribution: null,
    incomingApiType: 'chat',
    provider: 'openai',
    attemptCount: 1,
    incomingModelAlias: 'gpt-4o',
    canonicalModelName: 'gpt-4o',
    selectedModelName: 'gpt-4o',
    finalAttemptProvider: 'openai',
    finalAttemptModel: 'gpt-4o',
    allAttemptedProviders: JSON.stringify(['openai/gpt-4o']),
    outgoingApiType: 'chat',
    tokensInput: 100,
    tokensOutput: 100,
    tokensReasoning: 0,
    tokensCached: 0,
    costInput: 0,
    costOutput: 0,
    costCached: 0,
    costTotal: 0,
    costSource: null,
    costMetadata: null,
    startTime: now - 500,
    durationMs: 500,
    isStreamed: true,
    isPassthrough: false,
    tokensEstimated: 0,
    responseStatus: 'success',
    createdAt: now,
    ...overrides,
  };
}

function makeStallInspector(requestId: string): StallInspector {
  return new StallInspector(
    requestId,
    {
      ttfbMs: null,
      ttfbBytes: 100,
      minBytesPerSecond: null,
      windowMs: 1000,
      gracePeriodMs: 0,
    },
    new AbortController()
  );
}

describe('BytesPerTokenCalibrator', () => {
  const activeStorages: UsageStorageService[] = [];
  const activeCalibrators: BytesPerTokenCalibrator[] = [];
  const activeInspectors: StallInspector[] = [];

  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();

    const db = getDatabase() as any;
    const schema = getSchema() as any;
    await db.delete(schema.requestUsage);
  });

  afterEach(async () => {
    for (const inspector of activeInspectors.splice(0)) {
      inspector.destroy();
    }
    for (const calibrator of activeCalibrators.splice(0)) {
      await calibrator.stop();
    }
    for (const storage of activeStorages.splice(0)) {
      await storage.stopCalibrationJob();
      await storage.stopCleanupJob();
    }
    await closeDatabase();
  });

  it('persists and retrieves responseBytes and semanticBytes via UsageStorageService', async () => {
    const storage = new UsageStorageService();
    activeStorages.push(storage);

    await storage.saveRequest(
      makeUsageRecord('req-bytes-1', {
        responseBytes: 12345,
        semanticBytes: 9876,
        providerReportedCost: 0.0123,
      })
    );
    await storage.saveRequest(
      makeUsageRecord('req-bytes-null', {
        responseBytes: undefined,
        semanticBytes: undefined,
      })
    );

    const result = await storage.getUsage({}, { limit: 10, offset: 0 });
    const withBytes = result.data.find((r) => r.requestId === 'req-bytes-1');
    const withoutBytes = result.data.find((r) => r.requestId === 'req-bytes-null');

    expect(withBytes?.responseBytes).toBe(12345);
    expect(withBytes?.semanticBytes).toBe(9876);
    expect(withoutBytes?.responseBytes).toBeNull();
    expect(withoutBytes?.semanticBytes).toBeNull();

    const fastify = Fastify();
    await registerUsageRoutes(fastify, storage);
    try {
      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/usage?requestId=req-bytes-1&fields=requestId,responseBytes,semanticBytes,providerReportedCost',
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toEqual([
        {
          requestId: 'req-bytes-1',
          responseBytes: 12345,
          semanticBytes: 9876,
          providerReportedCost: 0.0123,
        },
      ]);
    } finally {
      await fastify.close();
    }
  });

  it('resolves across the 4-tier fallback cascade and static defaults', async () => {
    const storage = new UsageStorageService();
    activeStorages.push(storage);

    // 3 samples for openai / gpt-4o / chat / passthrough=false -> ratio 180
    for (let i = 0; i < 3; i++) {
      await storage.saveRequest(
        makeUsageRecord(`pm-${i}`, {
          provider: 'ignored-initial-provider',
          finalAttemptProvider: 'OpenAI ',
          selectedModelName: 'alias-gpt',
          finalAttemptModel: ' GPT-4o',
          incomingApiType: 'Chat',
          isPassthrough: false,
          tokensOutput: 100,
          semanticBytes: 18000,
          responseBytes: 18500,
        })
      );
    }

    // 3 samples for openai / gpt-4.1 / chat / passthrough=true -> ratio 300
    for (let i = 0; i < 3; i++) {
      await storage.saveRequest(
        makeUsageRecord(`p-pass-${i}`, {
          provider: 'openai',
          finalAttemptProvider: null,
          selectedModelName: 'gpt-4.1',
          finalAttemptModel: null,
          incomingApiType: 'chat',
          isPassthrough: true,
          tokensOutput: 100,
          semanticBytes: 30000,
          responseBytes: 30500,
        })
      );
    }

    const calibrator = new BytesPerTokenCalibrator();
    activeCalibrators.push(calibrator);
    await calibrator.refresh();

    // Tier 1: exact provider+model+api+passthrough (normalized casing/whitespace)
    expect(
      calibrator.resolve({
        provider: ' openai ',
        model: 'gpt-4o',
        incomingApiType: 'CHAT',
        isPassthrough: false,
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 180, source: 'calibrated' });

    // Tier 2: provider+model+api (ignoring passthrough mode) beats provider+api+passthrough
    expect(
      calibrator.resolve({
        provider: 'openai',
        model: 'gpt-4o',
        incomingApiType: 'chat',
        isPassthrough: true,
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 180, source: 'calibrated' });

    // Tier 3: provider+api+passthrough when model has no calibrated data
    expect(
      calibrator.resolve({
        provider: 'openai',
        model: 'unseen-model',
        incomingApiType: 'chat',
        isPassthrough: true,
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 300, source: 'calibrated' });

    // Tier 4: api+passthrough when provider has no calibrated data
    expect(
      calibrator.resolve({
        provider: 'unseen-provider',
        model: 'unseen-model',
        incomingApiType: 'chat',
        isPassthrough: true,
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 300, source: 'calibrated' });

    // Tier 5: static defaults when no calibrated bucket matches
    expect(
      calibrator.resolve({
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        incomingApiType: 'messages',
        isPassthrough: false,
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 140, source: 'default' });

    expect(
      calibrator.resolve({
        incomingApiType: 'responses',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 200, source: 'default' });

    expect(
      calibrator.resolve({
        incomingApiType: 'unknown-api',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 140, source: 'default' });

    // Non-streamed always returns 4.5 / default even when calibrated stream bucket exists
    expect(
      calibrator.resolve({
        provider: 'openai',
        model: 'gpt-4o',
        incomingApiType: 'chat',
        isPassthrough: false,
        isStreamed: false,
      })
    ).toEqual({ bytesPerToken: 4.5, source: 'default' });

    // Direct default helper coverage
    expect(getDefaultBytesPerToken({ incomingApiType: 'oauth', isStreamed: true })).toBe(140);
    expect(getDefaultBytesPerToken({ outgoingApiType: 'antigravity', isStreamed: true })).toBe(215);
    expect(getDefaultBytesPerToken({ incomingApiType: 'gemini', isStreamed: true })).toBe(140);
    expect(getDefaultBytesPerToken({ incomingApiType: 'openai', isStreamed: false })).toBe(4.5);
  });

  it('computes token-weighted averages including reasoning tokens, rounding, and clamping', async () => {
    const storage = new UsageStorageService();
    activeStorages.push(storage);

    // Weighted ratio across 3 samples:
    // (10000 + 10000 + 160000) / ((100+0) + (50+50) + (600+200)) = 180000 / 1000 = 180
    await storage.saveRequest(
      makeUsageRecord('w-1', {
        provider: 'weighted-prov',
        finalAttemptProvider: 'weighted-prov',
        finalAttemptModel: 'weighted-model',
        incomingApiType: 'messages',
        tokensOutput: 100,
        tokensReasoning: 0,
        semanticBytes: 10000,
      })
    );
    await storage.saveRequest(
      makeUsageRecord('w-2', {
        provider: 'weighted-prov',
        finalAttemptProvider: 'weighted-prov',
        finalAttemptModel: 'weighted-model',
        incomingApiType: 'messages',
        tokensOutput: 50,
        tokensReasoning: 50,
        semanticBytes: 10000,
      })
    );
    await storage.saveRequest(
      makeUsageRecord('w-3', {
        provider: 'weighted-prov',
        finalAttemptProvider: 'weighted-prov',
        finalAttemptModel: 'weighted-model',
        incomingApiType: 'messages',
        tokensOutput: 600,
        tokensReasoning: 200,
        semanticBytes: 160000,
      })
    );

    // Rounding to 1 decimal place: 30100 / 300 = 100.333... -> 100.3
    for (let i = 0; i < 3; i++) {
      await storage.saveRequest(
        makeUsageRecord(`round-${i}`, {
          provider: 'round-prov',
          finalAttemptProvider: 'round-prov',
          finalAttemptModel: 'round-model',
          incomingApiType: 'chat',
          tokensOutput: 100,
          tokensReasoning: 0,
          semanticBytes: i === 2 ? 10100 : 10000,
        })
      );
    }

    // Clamp min: ratio 6 passes SQL filter (>= 5) and clamps up to 8
    for (let i = 0; i < 3; i++) {
      await storage.saveRequest(
        makeUsageRecord(`clamp-min-${i}`, {
          provider: 'clamp-min-prov',
          finalAttemptProvider: 'clamp-min-prov',
          finalAttemptModel: 'clamp-min-model',
          incomingApiType: 'chat',
          tokensOutput: 100,
          semanticBytes: 600,
        })
      );
    }

    // Clamp max: ratio 1400 passes SQL filter (<= 1500) and clamps down to 1200
    for (let i = 0; i < 3; i++) {
      await storage.saveRequest(
        makeUsageRecord(`clamp-max-${i}`, {
          provider: 'clamp-max-prov',
          finalAttemptProvider: 'clamp-max-prov',
          finalAttemptModel: 'clamp-max-model',
          incomingApiType: 'chat',
          tokensOutput: 100,
          semanticBytes: 140000,
        })
      );
    }

    const calibrator = new BytesPerTokenCalibrator();
    activeCalibrators.push(calibrator);
    await calibrator.refresh();

    expect(
      calibrator.resolve({
        provider: 'weighted-prov',
        model: 'weighted-model',
        incomingApiType: 'messages',
      })
    ).toEqual({ bytesPerToken: 180, source: 'calibrated' });

    expect(
      calibrator.resolve({
        provider: 'round-prov',
        model: 'round-model',
        incomingApiType: 'chat',
      })
    ).toEqual({ bytesPerToken: 100.3, source: 'calibrated' });

    expect(
      calibrator.resolve({
        provider: 'clamp-min-prov',
        model: 'clamp-min-model',
        incomingApiType: 'chat',
      })
    ).toEqual({ bytesPerToken: 8, source: 'calibrated' });

    expect(
      calibrator.resolve({
        provider: 'clamp-max-prov',
        model: 'clamp-max-model',
        incomingApiType: 'chat',
      })
    ).toEqual({ bytesPerToken: 1200, source: 'calibrated' });
  });

  it('weights recent samples exponentially so stale traffic does not skew the live ratio', async () => {
    const storage = new UsageStorageService();
    activeStorages.push(storage);

    const staleTimestamp = Date.now() - 2 * DAY_MS;
    const staleDate = new Date(staleTimestamp).toISOString();
    for (let i = 0; i < 30; i++) {
      await storage.saveRequest(
        makeUsageRecord(`stale-${i}`, {
          provider: 'drift',
          finalAttemptProvider: 'drift',
          finalAttemptModel: 'm',
          date: staleDate,
          startTime: staleTimestamp,
          tokensOutput: 100,
          tokensReasoning: 0,
          semanticBytes: 2000,
        })
      );
    }
    for (let i = 0; i < 3; i++) {
      await storage.saveRequest(
        makeUsageRecord(`recent-${i}`, {
          provider: 'drift',
          finalAttemptProvider: 'drift',
          finalAttemptModel: 'm',
          tokensOutput: 100,
          tokensReasoning: 0,
          semanticBytes: 20000,
        })
      );
    }

    const calibrator = new BytesPerTokenCalibrator();
    activeCalibrators.push(calibrator);
    await calibrator.refresh();

    expect(
      calibrator.resolve({
        provider: 'drift',
        model: 'm',
        incomingApiType: 'chat',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 200, source: 'calibrated' });
  });

  it('enforces window, status, estimation, token, ratio, and min-sample guardrails', async () => {
    const storage = new UsageStorageService();
    activeStorages.push(storage);

    const saveThree = async (prefix: string, overrides: Partial<UsageRecord>) => {
      for (let i = 0; i < 3; i++) {
        await storage.saveRequest(
          makeUsageRecord(`${prefix}-${i}`, {
            provider: prefix,
            finalAttemptProvider: prefix,
            finalAttemptModel: 'm',
            incomingApiType: 'chat',
            tokensOutput: 100,
            tokensReasoning: 0,
            semanticBytes: 25000,
            ...overrides,
          })
        );
      }
    };

    const oldDate = new Date(Date.now() - 15 * DAY_MS).toISOString();
    await saveThree('guard-old', { date: oldDate });
    await saveThree('guard-unstreamed', { isStreamed: false });
    await saveThree('guard-error', { responseStatus: 'error' });
    await saveThree('guard-estimated', { tokensEstimated: 1 });
    await saveThree('guard-null-bytes', { semanticBytes: null });
    await saveThree('guard-zero-bytes', { semanticBytes: 0 });
    await saveThree('guard-low-tokens', { tokensOutput: 30, tokensReasoning: 19 });
    await saveThree('guard-ratio-low', { tokensOutput: 100, semanticBytes: 499 });
    await saveThree('guard-ratio-high', { tokensOutput: 100, semanticBytes: 150001 });

    // Only 2 valid samples (< minSamples=3) on a dedicated apiType so it cannot
    // be rolled up with other valid samples
    for (let i = 0; i < 2; i++) {
      await storage.saveRequest(
        makeUsageRecord(`guard-two-${i}`, {
          provider: 'guard-two',
          finalAttemptProvider: 'guard-two',
          finalAttemptModel: 'm',
          incomingApiType: 'responses',
          tokensOutput: 100,
          semanticBytes: 25000,
        })
      );
    }

    // Boundary-valid bucket on its own apiType: output+reasoning = 50, ratio = 5 (clamped to 8)
    await saveThree('guard-boundary', {
      incomingApiType: 'messages',
      tokensOutput: 30,
      tokensReasoning: 20,
      semanticBytes: 250,
    });

    const calibrator = new BytesPerTokenCalibrator();
    activeCalibrators.push(calibrator);
    await calibrator.refresh();

    const excludedChatProviders = [
      'guard-old',
      'guard-unstreamed',
      'guard-error',
      'guard-estimated',
      'guard-null-bytes',
      'guard-zero-bytes',
      'guard-low-tokens',
      'guard-ratio-low',
      'guard-ratio-high',
    ];

    for (const provider of excludedChatProviders) {
      expect(
        calibrator.resolve({
          provider,
          model: 'm',
          incomingApiType: 'chat',
          isStreamed: true,
        })
      ).toEqual({ bytesPerToken: 215, source: 'default' });
    }

    expect(
      calibrator.resolve({
        provider: 'guard-two',
        model: 'm',
        incomingApiType: 'responses',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 200, source: 'default' });

    expect(
      calibrator.resolve({
        provider: 'guard-boundary',
        model: 'm',
        incomingApiType: 'messages',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 8, source: 'calibrated' });

    // Adding a 3rd valid sample promotes guard-two on next refresh
    await storage.saveRequest(
      makeUsageRecord('guard-two-2', {
        provider: 'guard-two',
        finalAttemptProvider: 'guard-two',
        finalAttemptModel: 'm',
        incomingApiType: 'responses',
        tokensOutput: 100,
        semanticBytes: 25000,
      })
    );
    await calibrator.refresh();

    expect(
      calibrator.resolve({
        provider: 'guard-two',
        model: 'm',
        incomingApiType: 'responses',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 250, source: 'calibrated' });
  });

  it('emits calibrated bytesPerToken on getProgressUpdates and sync-updates in-flight meta via emitUpdatedAsync', async () => {
    const storage = new UsageStorageService();
    activeStorages.push(storage);

    for (let i = 0; i < 3; i++) {
      await storage.saveRequest(
        makeUsageRecord(`prog-seed-a-${i}`, {
          provider: 'anthropic',
          finalAttemptProvider: 'anthropic',
          finalAttemptModel: 'claude-calibrated',
          incomingApiType: 'messages',
          isPassthrough: false,
          tokensOutput: 100,
          semanticBytes: 17500,
        })
      );
      await storage.saveRequest(
        makeUsageRecord(`prog-seed-b-${i}`, {
          provider: 'anthropic',
          finalAttemptProvider: 'anthropic',
          finalAttemptModel: 'claude-other',
          incomingApiType: 'messages',
          isPassthrough: false,
          tokensOutput: 100,
          semanticBytes: 24000,
        })
      );
    }

    await storage.refreshCalibration();

    const inspector = makeStallInspector('req-live-1');
    activeInspectors.push(inspector);

    storage.registerInFlight('req-live-1', inspector, 'key-1', true, {
      provider: 'uncalibrated-provider',
      model: 'uncalibrated-model',
      incomingApiType: 'chat',
      isPassthrough: false,
    });

    const initialUpdates = storage.getProgressUpdates();
    expect(initialUpdates).toHaveLength(1);
    expect(initialUpdates[0]).toMatchObject({
      requestId: 'req-live-1',
      apiKey: 'key-1',
      isStreamed: true,
      bytesPerToken: 215,
      bytesPerTokenSource: 'default',
    });

    // Must synchronously update in-flight meta before async DB queue flushes
    storage.emitUpdatedAsync({
      requestId: 'req-live-1',
      finalAttemptProvider: 'anthropic',
      finalAttemptModel: 'claude-calibrated',
      incomingApiType: 'messages',
    });

    const updated = storage.getProgressUpdates();
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      requestId: 'req-live-1',
      bytesPerToken: 175,
      bytesPerTokenSource: 'calibrated',
    });

    // Let the queued emitUpdatedAsync task settle before calling emitUpdated directly
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Also verify model-only update via emitUpdated switches calibrated model ratio
    await storage.emitUpdated({
      requestId: 'req-live-1',
      selectedModelName: 'claude-other',
      finalAttemptModel: null,
    });

    const modelUpdated = storage.getProgressUpdates();
    expect(modelUpdated).toHaveLength(1);
    expect(modelUpdated[0]).toMatchObject({
      requestId: 'req-live-1',
      bytesPerToken: 240,
      bytesPerTokenSource: 'calibrated',
    });

    storage.deregisterInFlight('req-live-1');
    expect(storage.getProgressUpdates()).toEqual([]);
  });

  it('starts/stops calibration job cleanly and preserves prior cache on refresh errors', async () => {
    const storage = new UsageStorageService();
    activeStorages.push(storage);

    for (let i = 0; i < 3; i++) {
      await storage.saveRequest(
        makeUsageRecord(`job-seed-${i}`, {
          provider: 'job-prov',
          finalAttemptProvider: 'job-prov',
          finalAttemptModel: 'job-model',
          incomingApiType: 'chat',
          tokensOutput: 100,
          semanticBytes: 19000,
        })
      );
    }

    storage.startCalibrationJob(60_000);
    // Double-start should be a safe no-op
    storage.startCalibrationJob(60_000);
    await storage.stopCalibrationJob();

    expect(
      storage.resolveBytesPerToken({
        provider: 'job-prov',
        model: 'job-model',
        incomingApiType: 'chat',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 190, source: 'calibrated' });

    // Error preservation in triggerRefresh
    const calibrator = new BytesPerTokenCalibrator();
    activeCalibrators.push(calibrator);
    await calibrator.refresh();
    expect(
      calibrator.resolve({
        provider: 'job-prov',
        model: 'job-model',
        incomingApiType: 'chat',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 190, source: 'calibrated' });

    registerSpy(dbClient, 'getDatabase').mockImplementation(() => {
      throw new Error('simulated db error');
    });

    await calibrator.triggerRefresh();

    expect(mockLogger.error).toHaveBeenCalled();
    expect(
      calibrator.resolve({
        provider: 'job-prov',
        model: 'job-model',
        incomingApiType: 'chat',
        isStreamed: true,
      })
    ).toEqual({ bytesPerToken: 190, source: 'calibrated' });
  });
});
