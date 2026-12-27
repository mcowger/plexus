import { afterEach, beforeEach, describe, expect, it, jest, test } from 'bun:test';

import { eq } from 'drizzle-orm';
import Fastify from 'fastify';

import { advanceTimersByTimeAsync, registerSpy } from '../../../../test/test-utils';
import type { QuotaConfig } from '../../../config';
import { getConfig, setConfigForTesting } from '../../../config';
import {
  closeDatabase,
  getCurrentDialect,
  getDatabase,
  getSchema,
  initializeDatabase,
} from '../../../db/client';
import { runMigrations } from '../../../db/migrate';
import { registerQuotaRoutes } from '../../../routes/management/quotas';
import type { Meter, MeterCheckResult } from '../../../types/meter';
import { logger } from '../../../utils/logger';
import { Router } from '../../routing/router';
import { CooldownManager } from '../../runtime/cooldown-manager';
import { createMeterContext } from '../checker-registry';
import claudeChecker from '../checkers/claude-code-checker';
import { QuotaScheduler } from '../quota-scheduler';
import '../checkers/opencode-go-checker';

const CHECKER_ID = 'quota-persistence-checker';

const makeConfig = (
  overrides: Partial<{
    maxUtilizationPercent: number;
    allow100PercentUtilization: boolean;
    intervalMinutes: number;
  }> & {
    id?: string;
    provider?: string;
  } = {}
): QuotaConfig => ({
  id: overrides.id ?? CHECKER_ID,
  provider: overrides.provider ?? 'test-provider',
  type: 'synthetic',
  enabled: true,
  intervalMinutes: overrides.intervalMinutes ?? 60,
  options: {
    ...(overrides.maxUtilizationPercent !== undefined
      ? { maxUtilizationPercent: overrides.maxUtilizationPercent }
      : {}),
    ...(overrides.allow100PercentUtilization !== undefined
      ? { allow100PercentUtilization: overrides.allow100PercentUtilization }
      : {}),
  },
});

const makeMeter = (
  utilizationPercent: number,
  resetsAtMs: number = Date.now() + 5 * 60 * 60 * 1000
): Meter => ({
  key: 'test_meter',
  label: 'Test meter',
  kind: 'allowance',
  unit: 'requests',
  limit: 1000,
  used: Math.round((utilizationPercent / 100) * 1000),
  remaining: Math.round(((100 - utilizationPercent) / 100) * 1000),
  utilizationPercent,
  status: utilizationPercent >= 100 ? 'exhausted' : utilizationPercent >= 90 ? 'critical' : 'ok',
  periodValue: 5,
  periodUnit: 'hour',
  periodCycle: 'rolling',
  resetsAt: new Date(resetsAtMs).toISOString(),
});

const makeMeterResult = (
  utilizationPercent: number,
  checkerId = CHECKER_ID,
  provider = 'test-provider'
): MeterCheckResult => ({
  checkerId,
  checkerType: 'synthetic',
  provider,
  checkedAt: new Date().toISOString(),
  success: true,
  meters: [makeMeter(utilizationPercent)],
});

const makeRoutingRunMeter = (
  key: 'daily' | 'hourly' | 'minute',
  utilizationPercent: number,
  resetsAtMs: number
): Meter => ({
  ...makeMeter(utilizationPercent, resetsAtMs),
  key,
  label: `Routing.run ${key} quota`,
  periodValue: 1,
  periodUnit: key === 'daily' ? 'day' : key === 'hourly' ? 'hour' : 'minute',
  periodCycle: key === 'daily' ? 'fixed' : 'rolling',
});

const makeRoutingRunMeterResult = (
  meters: Meter[],
  checkerId = 'routing-run-checker',
  provider = 'routing-run-provider'
): MeterCheckResult => ({
  checkerId,
  checkerType: 'routing-run',
  provider,
  checkedAt: new Date().toISOString(),
  success: true,
  meters,
});

describe('QuotaScheduler persistence', () => {
  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();

    const scheduler = QuotaScheduler.getInstance() as any;
    scheduler.db = null;
    scheduler.schema = null;

    const db = getDatabase() as any;
    const schema = getSchema() as any;
    await db.delete(schema.meterSnapshots);
  });

  afterEach(async () => {
    await QuotaScheduler.getInstance().stop();
    await closeDatabase();
  });

  it('persists meter snapshots without timestamp conversion errors', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;

    const result: MeterCheckResult = {
      checkerId: CHECKER_ID,
      checkerType: 'synthetic',
      provider: 'test-provider',
      checkedAt: new Date('2026-02-08T15:08:22.000Z').toISOString(),
      success: true,
      meters: [
        {
          key: 'test_meter',
          label: 'test window',
          kind: 'allowance',
          unit: 'requests',
          limit: 100,
          used: 15,
          remaining: 85,
          utilizationPercent: 15,
          status: 'ok',
          periodValue: 1,
          periodUnit: 'month',
          periodCycle: 'fixed',
          resetsAt: new Date('2026-02-09T00:00:00.000Z').toISOString(),
        },
      ],
    };

    await scheduler.persistResult(result);

    const db = getDatabase() as any;
    const schema = getSchema() as any;
    const rows = await db
      .select()
      .from(schema.meterSnapshots)
      .where(eq(schema.meterSnapshots.checkerId, CHECKER_ID));

    expect(rows).toHaveLength(1);
    expect(rows[0]?.meterKey).toBe('test_meter');
    if (getCurrentDialect() === 'sqlite') {
      expect(rows[0]?.checkedAt).toBeInstanceOf(Date);
    } else {
      expect(typeof rows[0]?.checkedAt).toBe('number');
    }
    expect(rows[0]?.success).toBe(true);
    expect(rows[0]?.utilizationState).toBe('reported');
    expect(rows[0]?.utilizationPercent).toBeCloseTo(15);
  });

  it('restores meter routing metadata, leaving it undefined when not reported', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    await scheduler.persistResult(
      makeRoutingRunMeterResult(
        [
          {
            ...makeMeter(10),
            key: 'scoped',
            exhaustionThreshold: 99.9,
            modelScope: 'claude-fable-5',
          },
          { ...makeMeter(20), key: 'unscoped' },
        ],
        CHECKER_ID
      )
    );

    const latest = await scheduler.getLatestQuota(CHECKER_ID);
    const meters = new Map<string, Meter>(latest.meters.map((m: Meter) => [m.key, m]));
    expect(meters.get('scoped')).toMatchObject({
      exhaustionThreshold: 99.9,
      modelScope: 'claude-fable-5',
    });
    expect(meters.get('unscoped')?.exhaustionThreshold).toBeUndefined();
    expect(meters.get('unscoped')?.modelScope).toBeUndefined();
  });

  it('keeps the last successful quota visible after a failed check', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const successfulResult = makeMeterResult(42);
    successfulResult.checkedAt = new Date(Date.now() - 60_000).toISOString();
    await scheduler.persistResult(successfulResult);

    await scheduler.persistResult({
      checkerId: CHECKER_ID,
      checkerType: 'synthetic',
      provider: 'test-provider',
      checkedAt: new Date().toISOString(),
      success: false,
      error: 'Upstream timed out',
      meters: [],
    });

    const latest = await scheduler.getLatestQuota(CHECKER_ID);
    expect(latest).toMatchObject({
      success: true,
      stale: true,
      error: 'Upstream timed out',
      meters: [{ utilizationPercent: 42 }],
    });
    expect(latest?.checkedAt).toBe(successfulResult.checkedAt);

    const originalConfig = getConfig();
    const app = Fastify();
    try {
      setConfigForTesting({
        ...originalConfig,
        quotas: [makeConfig({ maxUtilizationPercent: 85 })],
      });
      await registerQuotaRoutes(app, scheduler);
      const response = await app.inject({ method: 'GET', url: '/v0/management/quota-checkers' });
      expect(response.json().configured[0]).toMatchObject({
        checkedAt: successfulResult.checkedAt,
        stale: true,
        exhaustionThreshold: 85,
        meters: [{ utilizationPercent: 42 }],
      });
    } finally {
      setConfigForTesting(originalConfig);
      await app.close();
    }
  });

  it('returns OpenCode Go meters in its declared order: 5h, weekly, monthly', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    await scheduler.persistResult({
      checkerId: 'opencode-go-order-checker',
      checkerType: 'opencode-go',
      provider: 'opencode-go-provider',
      checkedAt: new Date().toISOString(),
      success: true,
      meters: (['rolling_5h', 'weekly', 'monthly'] as const).map((key) => ({
        ...makeMeter(10),
        key,
      })),
    });

    const latest = await scheduler.getLatestQuota('opencode-go-order-checker');
    expect(latest?.meters.map((m: Meter) => m.key)).toEqual(['rolling_5h', 'weekly', 'monthly']);
  });

  it('does not restore older meters past a successful empty snapshot', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const olderResult = makeMeterResult(42);
    olderResult.checkedAt = new Date(Date.now() - 120_000).toISOString();
    await scheduler.persistResult(olderResult);

    const emptyResult: MeterCheckResult = {
      checkerId: CHECKER_ID,
      checkerType: 'synthetic',
      provider: 'test-provider',
      checkedAt: new Date(Date.now() - 60_000).toISOString(),
      success: true,
      meters: [],
    };
    await scheduler.persistResult(emptyResult);

    await scheduler.persistResult({
      checkerId: CHECKER_ID,
      checkerType: 'synthetic',
      provider: 'test-provider',
      checkedAt: new Date().toISOString(),
      success: false,
      error: 'Upstream timed out',
      meters: [],
    });

    const latest = await scheduler.getLatestQuota(CHECKER_ID);
    expect(latest).toMatchObject({
      success: true,
      stale: true,
      error: 'Upstream timed out',
      meters: [],
      checkedAt: emptyResult.checkedAt,
    });
  });

  it('times out while loading the last successful snapshot', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    jest.useFakeTimers();

    try {
      let resolveFallbackStarted!: () => void;
      const fallbackStarted = new Promise<void>((resolve) => {
        resolveFallbackStarted = resolve;
      });
      let selectCount = 0;
      scheduler.db = {
        select: () => {
          const queryNumber = ++selectCount;
          const query: any = {
            from: () => query,
            where: () => query,
            orderBy: () => query,
            limit: () => {
              if (queryNumber === 1) {
                return Promise.resolve([
                  {
                    checkedAt: new Date(),
                    checkerType: 'synthetic',
                    provider: 'test-provider',
                    success: false,
                    errorMessage: 'Upstream timed out',
                  },
                ]);
              }
              resolveFallbackStarted();
              return new Promise(() => {});
            },
          };
          return query;
        },
      };
      scheduler.schema = getSchema();

      const latestPromise = scheduler.getLatestQuota(CHECKER_ID);
      // Capture (rather than `expect(latestPromise).rejects` up front): that matcher blocks until
      // the promise settles, and this one only settles once the clock advances below.
      const timeoutError = latestPromise.then(
        () => {
          throw new Error('expected getLatestQuota to reject');
        },
        (e: Error) => e
      );
      await fallbackStarted;
      await advanceTimersByTimeAsync(15_000);
      expect((await timeoutError).message).toMatch('Database query timeout');
    } finally {
      jest.useRealTimers();
    }
  });

  it('marks scheduler initialized when initialize receives no quota configs', async () => {
    const scheduler = QuotaScheduler.getInstance();

    await scheduler.initialize([]);

    expect(scheduler.isInitialized()).toBe(true);
    expect(scheduler.getCheckerIds()).toEqual([]);
  });

  it('does not expose quota snapshots after two polling intervals', async () => {
    const scheduler = QuotaScheduler.getInstance();
    const configs = Reflect.get(scheduler, 'configs') as Map<string, QuotaConfig>;
    configs.set(CHECKER_ID, makeConfig({ intervalMinutes: 30 }));
    const getLatestQuota = registerSpy(scheduler, 'getLatestQuota');

    getLatestQuota.mockResolvedValue({
      ...makeMeterResult(10),
      checkedAt: new Date(Date.now() - 61 * 60 * 1000).toISOString(),
    });
    expect(await scheduler.getLatestQuotaForProvider('test-provider')).toBeNull();

    getLatestQuota.mockResolvedValue(makeMeterResult(10));
    expect(await scheduler.getLatestQuotaForProvider('test-provider')).not.toBeNull();

    getLatestQuota.mockResolvedValue({
      ...makeMeterResult(10),
      stale: true,
      error: 'Upstream timed out',
    });
    expect(await scheduler.getLatestQuotaForProvider('test-provider')).toBeNull();
  });

  it('updates existing checker options and reschedules interval changes on reload', async () => {
    jest.useFakeTimers();

    try {
      const scheduler = QuotaScheduler.getInstance();
      const runCheckNow = registerSpy(scheduler, 'runCheckNow').mockResolvedValue(null);
      const initialConfig: QuotaConfig = {
        id: 'synthetic-reload-checker',
        provider: 'synthetic-provider',
        type: 'synthetic',
        enabled: true,
        intervalMinutes: 60,
        options: {
          apiKey: 'synthetic-key',
          endpoint: 'https://old.example.com/v2/quotas',
        },
      };

      await scheduler.initialize([initialConfig]);
      runCheckNow.mockClear();

      await scheduler.reload([
        {
          ...initialConfig,
          intervalMinutes: 1,
          options: {
            apiKey: 'synthetic-key',
            endpoint: 'https://new.example.com/v2/quotas',
          },
        },
      ]);

      const configs = Reflect.get(scheduler, 'configs') as Map<string, QuotaConfig>;
      const updatedConfig = configs.get('synthetic-reload-checker');
      expect(updatedConfig?.intervalMinutes).toBe(1);
      expect(updatedConfig?.options.endpoint).toBe('https://new.example.com/v2/quotas');

      await advanceTimersByTimeAsync(60_000);
      expect(runCheckNow).toHaveBeenCalledWith('synthetic-reload-checker');
    } finally {
      jest.useRealTimers();
    }
  });

  it('serializes and spaces Claude checks that share the Anthropic usage endpoint', async () => {
    jest.useFakeTimers();

    try {
      const scheduler = QuotaScheduler.getInstance() as any;
      const check = registerSpy(claudeChecker, 'check').mockResolvedValue([]);
      scheduler.configs.set('claude-checker-1', {
        ...makeConfig({ id: 'claude-checker-1', provider: 'anthropic-claude-1' }),
        type: 'claude-code',
      });
      scheduler.configs.set('claude-checker-2', {
        ...makeConfig({ id: 'claude-checker-2', provider: 'anthropic-claude-2' }),
        type: 'claude-code',
      });

      const first = scheduler.runCheckNow('claude-checker-1');
      const second = scheduler.runCheckNow('claude-checker-2');
      await advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledTimes(1);
      const firstResult = await first;

      await advanceTimersByTimeAsync(14_999);
      expect(check).toHaveBeenCalledTimes(1);

      await advanceTimersByTimeAsync(1);
      const secondResult = await second;
      expect(check).toHaveBeenCalledTimes(2);
      expect(Date.parse(secondResult!.checkedAt) - Date.parse(firstResult!.checkedAt)).toBe(15_000);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('QuotaScheduler maxUtilizationPercent', () => {
  const PROVIDER = 'threshold-test-provider';
  const ROUTING_RUN_PROVIDER = 'routing-run-provider';
  const ROUTING_RUN_CHECKER_ID = 'routing-run-checker';

  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();

    const db = getDatabase() as any;
    const schema = getSchema() as any;
    await db.delete(schema.meterSnapshots);
  });

  afterEach(async () => {
    await QuotaScheduler.getInstance().stop();
    const cooldownManager = CooldownManager.getInstance();
    await cooldownManager.markProviderSuccess(PROVIDER, '');
    await cooldownManager.markProviderSuccess(ROUTING_RUN_PROVIDER, '');
    await closeDatabase();
  });
  it('does not rearm disabled cooldowns and clears existing rows on configuration change', async () => {
    const originalConfig = getConfig();
    // The routing fixture only needs these provider and alias fields.
    const configure = (disabled: boolean) =>
      setConfigForTesting({
        ...originalConfig,
        providers: {
          [PROVIDER]: {
            api_base_url: 'https://example.com/v1',
            api_key: 'test',
            disable_cooldown: disabled,
          },
        },
        models: {
          alias: { selector: 'random', targets: [{ provider: PROVIDER, model: 'model' }] },
        },
      } as unknown as typeof originalConfig);
    // The scheduler applies results internally after collecting them.
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = makeConfig({ provider: PROVIDER });
    const result = makeMeterResult(100, 'threshold-checker', PROVIDER);
    const manager = CooldownManager.getInstance();
    const info = registerSpy(logger, 'info');
    const db = getDatabase();
    const schema = getSchema();
    const rows = () =>
      db
        .select()
        .from(schema.providerCooldowns)
        .where(eq(schema.providerCooldowns.provider, PROVIDER));
    try {
      configure(false);
      await scheduler.applyCooldownsFromResult(result, config);
      expect((await rows())[0]?.consecutiveFailures).toBe(1);
      expect(await Router.resolveCandidates('alias')).toHaveLength(0);
      expect(
        info.mock.calls.some((args: unknown[]) =>
          String(args[0]).includes('Injecting provider-wide')
        )
      ).toBe(true);

      configure(true);
      expect(await Router.resolveCandidates('alias')).toHaveLength(1);
      await manager.pruneDisabledProviders();
      info.mockClear();
      await scheduler.applyCooldownsFromResult(result, config);
      await scheduler.applyCooldownsFromResult(result, config);
      expect(await rows()).toHaveLength(0);
      expect(
        info.mock.calls.some((args: unknown[]) =>
          String(args[0]).includes('Injecting provider-wide')
        )
      ).toBe(false);

      configure(false);
      expect(await Router.resolveCandidates('alias')).toHaveLength(1);
      await scheduler.applyCooldownsFromResult(result, config);
      expect((await rows())[0]?.consecutiveFailures).toBe(1);
      expect(await Router.resolveCandidates('alias')).toHaveLength(0);
    } finally {
      await manager.clearCooldown(PROVIDER);
      setConfigForTesting(originalConfig);
    }
  });

  it('only blocks on exhausted Claude extra usage when no subscription window is present', async () => {
    // The scheduler's cooldown application is private; exercise it through its runtime shape.
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = makeConfig({ provider: PROVIDER });
    scheduler.configs.set('threshold-checker', config);
    const body = {
      extra_usage: {
        is_enabled: true,
        monthly_limit: 10000,
        used_credits: 10000,
        currency: 'USD',
        decimal_places: 2,
      },
    };
    const fetchSpy = registerSpy(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ...body, five_hour: { utilization: 5, resets_at: null } })
    );
    const context = createMeterContext('threshold-checker', PROVIDER, { apiKey: 'test' });
    const result = makeMeterResult(0, 'threshold-checker', PROVIDER);
    result.meters = await claudeChecker.check(context);
    await scheduler.applyCooldownsFromResult(result, config);
    expect(await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '')).toBe(true);

    fetchSpy.mockImplementation(async () =>
      Response.json({ ...body, five_hour: { utilization: 100, resets_at: null } })
    );
    result.meters = await claudeChecker.check(context);
    await scheduler.applyCooldownsFromResult(result, config);
    expect(await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '')).toBe(false);

    await CooldownManager.getInstance().markProviderSuccess(PROVIDER, '');
    fetchSpy.mockImplementation(async () => Response.json(body));
    result.meters = await claudeChecker.check(context);
    await scheduler.applyCooldownsFromResult(result, config);
    expect(await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '')).toBe(false);
  });

  it('defaults to 99% threshold — stays healthy at 98%', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const config = makeConfig({ provider: PROVIDER });
    scheduler.configs.set('threshold-checker', config);

    await scheduler.applyCooldownsFromResult(
      makeMeterResult(98, 'threshold-checker', PROVIDER),
      config
    );

    const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(true);
  });

  it('triggers cooldown at 99% with default threshold', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const config = makeConfig({ provider: PROVIDER });
    scheduler.configs.set('threshold-checker', config);

    await scheduler.applyCooldownsFromResult(
      makeMeterResult(99, 'threshold-checker', PROVIDER),
      config
    );

    const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(false);
  });

  it('respects maxUtilizationPercent: 30 — cooldowns at 30%', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const config = makeConfig({ provider: PROVIDER, maxUtilizationPercent: 30 });
    scheduler.configs.set('threshold-checker', config);

    await scheduler.applyCooldownsFromResult(
      makeMeterResult(30, 'threshold-checker', PROVIDER),
      config
    );

    const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(false);
  });

  it('respects maxUtilizationPercent: 30 — does not cooldown at 29%', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const config = makeConfig({ provider: PROVIDER, maxUtilizationPercent: 30 });
    scheduler.configs.set('threshold-checker', config);

    await scheduler.applyCooldownsFromResult(
      makeMeterResult(29, 'threshold-checker', PROVIDER),
      config
    );

    const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(true);
  });

  it('clears cooldown when utilization drops below threshold', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const config = makeConfig({ provider: PROVIDER, maxUtilizationPercent: 30 });
    scheduler.configs.set('threshold-checker', config);

    await scheduler.applyCooldownsFromResult(
      makeMeterResult(30, 'threshold-checker', PROVIDER),
      config
    );
    let isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(false);

    await scheduler.applyCooldownsFromResult(
      makeMeterResult(20, 'threshold-checker', PROVIDER),
      config
    );
    isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(true);
  });

  it('handles multiple meters where only one exceeds threshold', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const config = makeConfig({ provider: PROVIDER, maxUtilizationPercent: 30 });
    scheduler.configs.set('threshold-checker', config);

    const result: MeterCheckResult = {
      checkerId: 'threshold-checker',
      checkerType: 'synthetic',
      provider: PROVIDER,
      checkedAt: new Date().toISOString(),
      success: true,
      meters: [
        { ...makeMeter(10), key: 'rolling_5h', label: 'Rolling 5-hour limit' },
        { ...makeMeter(31), key: 'weekly_credits', label: 'Weekly token credits' },
      ],
    };

    await scheduler.applyCooldownsFromResult(result, config);

    const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(false);
  });

  describe('allow100PercentUtilization option', () => {
    it('allows usage to reach 99% without triggering cooldown when allow100PercentUtilization is true', async () => {
      const scheduler = QuotaScheduler.getInstance() as any;
      const config = makeConfig({ provider: PROVIDER, allow100PercentUtilization: true });
      scheduler.configs.set('threshold-checker', config);

      await scheduler.applyCooldownsFromResult(
        makeMeterResult(99, 'threshold-checker', PROVIDER),
        config
      );

      const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
      expect(isHealthy).toBe(true); // 99% < 100% threshold — stays healthy
    });

    it('triggers cooldown at 100% when allow100PercentUtilization is true', async () => {
      const scheduler = QuotaScheduler.getInstance() as any;
      const config = makeConfig({ provider: PROVIDER, allow100PercentUtilization: true });
      scheduler.configs.set('threshold-checker', config);

      await scheduler.applyCooldownsFromResult(
        makeMeterResult(100, 'threshold-checker', PROVIDER),
        config
      );

      const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
      expect(isHealthy).toBe(false); // 100% >= 100% — should cooldown
    });

    it('clears cooldown when utilization drops below 100%', async () => {
      const scheduler = QuotaScheduler.getInstance() as any;
      const config = makeConfig({ provider: PROVIDER, allow100PercentUtilization: true });
      scheduler.configs.set('threshold-checker', config);

      // Trigger at 100%
      await scheduler.applyCooldownsFromResult(
        makeMeterResult(100, 'threshold-checker', PROVIDER),
        config
      );
      let isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
      expect(isHealthy).toBe(false);

      // Drops to 99% — should clear cooldown
      await scheduler.applyCooldownsFromResult(
        makeMeterResult(99, 'threshold-checker', PROVIDER),
        config
      );
      isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
      expect(isHealthy).toBe(true);
    });

    it('prefers explicit maxUtilizationPercent over allow100PercentUtilization', async () => {
      const scheduler = QuotaScheduler.getInstance() as any;
      const config = makeConfig({
        provider: PROVIDER,
        allow100PercentUtilization: true,
        maxUtilizationPercent: 30,
      });
      scheduler.configs.set('threshold-checker', config);

      await scheduler.applyCooldownsFromResult(
        makeMeterResult(30, 'threshold-checker', PROVIDER),
        config
      );

      const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
      expect(isHealthy).toBe(false); // Explicit 30% takes precedence
    });
  });

  describe('Routing.run cooldown regression', () => {
    const makeRoutingRunConfig = () =>
      makeConfig({ id: ROUTING_RUN_CHECKER_ID, provider: ROUTING_RUN_PROVIDER });

    it('triggers provider cooldown when the daily meter is exhausted', async () => {
      const scheduler = QuotaScheduler.getInstance() as any;
      const config = makeRoutingRunConfig();
      scheduler.configs.set(ROUTING_RUN_CHECKER_ID, config);

      await scheduler.applyCooldownsFromResult(
        makeRoutingRunMeterResult([
          makeRoutingRunMeter('daily', 100, Date.now() + 24 * 60 * 60 * 1000),
        ]),
        config
      );

      const isHealthy = await CooldownManager.getInstance().isProviderHealthy(
        ROUTING_RUN_PROVIDER,
        ''
      );
      expect(isHealthy).toBe(false);
    });

    it('triggers provider cooldown when the hourly meter is exhausted', async () => {
      const scheduler = QuotaScheduler.getInstance() as any;
      const config = makeRoutingRunConfig();
      scheduler.configs.set(ROUTING_RUN_CHECKER_ID, config);

      await scheduler.applyCooldownsFromResult(
        makeRoutingRunMeterResult([
          makeRoutingRunMeter('hourly', 100, Date.now() + 60 * 60 * 1000),
        ]),
        config
      );

      const isHealthy = await CooldownManager.getInstance().isProviderHealthy(
        ROUTING_RUN_PROVIDER,
        ''
      );
      expect(isHealthy).toBe(false);
    });

    it('triggers provider cooldown when the minute meter is exhausted', async () => {
      const scheduler = QuotaScheduler.getInstance() as any;
      const config = makeRoutingRunConfig();
      scheduler.configs.set(ROUTING_RUN_CHECKER_ID, config);

      await scheduler.applyCooldownsFromResult(
        makeRoutingRunMeterResult([makeRoutingRunMeter('minute', 100, Date.now() + 60 * 1000)]),
        config
      );

      const isHealthy = await CooldownManager.getInstance().isProviderHealthy(
        ROUTING_RUN_PROVIDER,
        ''
      );
      expect(isHealthy).toBe(false);
    });

    it('keeps Lite plan provider healthy when daily and minute meters are below threshold', async () => {
      const scheduler = QuotaScheduler.getInstance() as any;
      const config = makeRoutingRunConfig();
      scheduler.configs.set(ROUTING_RUN_CHECKER_ID, config);

      await scheduler.applyCooldownsFromResult(
        makeRoutingRunMeterResult([
          makeRoutingRunMeter('daily', 30, Date.now() + 24 * 60 * 60 * 1000),
          makeRoutingRunMeter('minute', 30, Date.now() + 60 * 1000),
        ]),
        config
      );

      const isHealthy = await CooldownManager.getInstance().isProviderHealthy(
        ROUTING_RUN_PROVIDER,
        ''
      );
      expect(isHealthy).toBe(true);
    });
  });

  it('prevents lenient checker from clearing strict checker cooldown', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;

    const strictConfig = makeConfig({
      id: 'strict-checker',
      provider: PROVIDER,
      maxUtilizationPercent: 30,
    });
    const lenientConfig = makeConfig({ id: 'lenient-checker', provider: PROVIDER });

    scheduler.configs.set('strict-checker', strictConfig);
    scheduler.configs.set('lenient-checker', lenientConfig);

    // Strict checker triggers cooldown at 35% >= 30%
    await scheduler.applyCooldownsFromResult(
      makeMeterResult(35, 'strict-checker', PROVIDER),
      strictConfig
    );
    let isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(false);

    // Lenient checker runs — 35% < 99%, but should NOT clear the cooldown
    await scheduler.applyCooldownsFromResult(
      makeMeterResult(35, 'lenient-checker', PROVIDER),
      lenientConfig
    );
    isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(false);
  });

  it('triggers provider indefinite cooldown when a balance meter without resetsAt is exhausted', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const config = makeConfig({ provider: PROVIDER, intervalMinutes: 10 });
    scheduler.configs.set('balance-checker', config);

    const balanceResult: MeterCheckResult = {
      checkerId: 'balance-checker',
      checkerType: 'kilo',
      provider: PROVIDER,
      checkedAt: new Date().toISOString(),
      success: true,
      meters: [
        {
          key: 'balance',
          label: 'Account balance',
          kind: 'balance',
          unit: 'usd',
          remaining: -0.168363,
          utilizationPercent: 100,
          status: 'exhausted',
        },
      ],
    };

    await scheduler.applyCooldownsFromResult(balanceResult, config);

    const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(false);

    // Verify cooldown is indefinite (remaining time is > 30 days)
    const cooldowns = CooldownManager.getInstance().getCooldowns();
    const kiloCooldown = cooldowns.find((c) => c.provider === PROVIDER);
    expect(kiloCooldown).toBeDefined();
    expect(kiloCooldown!.timeRemainingMs).toBeGreaterThan(30 * 24 * 60 * 60 * 1000);

    // When balance recovers to positive, applying a healthy result clears cooldown
    const recoveredResult: MeterCheckResult = {
      ...balanceResult,
      meters: [
        {
          key: 'balance',
          label: 'Account balance',
          kind: 'balance',
          unit: 'usd',
          remaining: 10.0,
          utilizationPercent: 'not_applicable',
          status: 'ok',
        },
      ],
    };

    await scheduler.applyCooldownsFromResult(recoveredResult, config);
    const isHealthyAfterRecovery = await CooldownManager.getInstance().isProviderHealthy(
      PROVIDER,
      ''
    );
    expect(isHealthyAfterRecovery).toBe(true);
  });

  it('triggers provider cooldown when allowance meter without resetsAt is exhausted', async () => {
    const scheduler = QuotaScheduler.getInstance() as any;
    const config = makeConfig({ provider: PROVIDER, intervalMinutes: 5 });
    scheduler.configs.set('allowance-checker', config);

    const result: MeterCheckResult = {
      checkerId: 'allowance-checker',
      checkerType: 'synthetic',
      provider: PROVIDER,
      checkedAt: new Date().toISOString(),
      success: true,
      meters: [
        {
          key: 'quota',
          label: 'Usage quota',
          kind: 'allowance',
          unit: 'requests',
          utilizationPercent: 100,
          status: 'exhausted',
        },
      ],
    };

    await scheduler.applyCooldownsFromResult(result, config);

    const isHealthy = await CooldownManager.getInstance().isProviderHealthy(PROVIDER, '');
    expect(isHealthy).toBe(false);
  });
});

describe('QuotaScheduler model-scoped cooldowns', () => {
  const PROVIDER = 'claude-scoped-provider';

  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();

    const db = getDatabase() as any;
    const schema = getSchema() as any;
    await db.delete(schema.meterSnapshots);
    CooldownManager.resetInstance();
    await CooldownManager.getInstance().clearCooldown();
  });

  afterEach(async () => {
    await QuotaScheduler.getInstance().stop();
    await CooldownManager.getInstance().clearCooldown();
    CooldownManager.resetInstance();
    await closeDatabase();
  });

  it('cools down only Fable models when Weekly · Fable hits threshold while Opus and Sonnet stay routable', async () => {
    const originalConfig = getConfig();
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    setConfigForTesting({
      ...originalConfig,
      providers: {
        [PROVIDER]: {
          api_base_url: 'https://api.anthropic.com',
          api_key: 'test',
        },
      },
      models: {
        'fable-alias': {
          selector: 'random',
          targets: [{ provider: PROVIDER, model: 'claude-fable-5-1' }],
        },
        'fable-5-alias': {
          selector: 'random',
          targets: [{ provider: PROVIDER, model: 'claude-fable-5' }],
        },
        'opus-alias': {
          selector: 'random',
          targets: [{ provider: PROVIDER, model: 'claude-opus-4-6' }],
        },
        'opus-5-alias': {
          selector: 'random',
          targets: [{ provider: PROVIDER, model: 'claude-opus-5' }],
        },
        'sonnet-alias': {
          selector: 'random',
          targets: [{ provider: PROVIDER, model: 'claude-sonnet-4-6' }],
        },
      },
    } as unknown as typeof originalConfig);

    try {
      const futureReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
      registerSpy(globalThis, 'fetch').mockImplementation(async () =>
        Response.json({
          five_hour: { utilization: 20, resets_at: new Date(Date.now() + 3600_000).toISOString() },
          seven_day: { utilization: 84, resets_at: futureReset },
          limits: [
            {
              kind: 'weekly_scoped',
              percent: 99,
              resets_at: futureReset,
              scope: { model: { id: null, display_name: 'Fable' }, surface: null },
            },
          ],
        })
      );

      const ctx = createMeterContext('claude-checker', PROVIDER, { apiKey: 'test' });
      const meters = await claudeChecker.check(ctx);
      await scheduler.applyCooldownsFromResult(
        {
          checkerId: 'claude-checker',
          checkerType: 'claude-code',
          provider: PROVIDER,
          checkedAt: new Date().toISOString(),
          success: true,
          meters,
        },
        config
      );

      const cm = CooldownManager.getInstance();
      expect(await cm.isProviderHealthy(PROVIDER, '')).toBe(true);
      expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5')).toBe(false);
      expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);
      expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(true);
      expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-5')).toBe(true);
      expect(await cm.isProviderHealthy(PROVIDER, 'claude-sonnet-4-6')).toBe(true);

      expect(cm.getCooldowns()).toEqual([
        expect.objectContaining({
          provider: PROVIDER,
          model: '*fable*',
        }),
      ]);

      expect(await Router.resolveCandidates('fable-alias')).toHaveLength(0);
      expect(await Router.resolveCandidates('fable-5-alias')).toHaveLength(0);
      expect(await Router.resolveCandidates('opus-alias')).toHaveLength(1);
      expect(await Router.resolveCandidates('opus-5-alias')).toHaveLength(1);
      expect(await Router.resolveCandidates('sonnet-alias')).toHaveLength(1);
    } finally {
      setConfigForTesting(originalConfig);
    }
  });

  it('still blocks the whole provider when shared seven_day reaches threshold', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    const futureReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    registerSpy(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        five_hour: { utilization: 20, resets_at: futureReset },
        seven_day: { utilization: 99, resets_at: futureReset },
      })
    );

    const ctx = createMeterContext('claude-checker', PROVIDER, { apiKey: 'test' });
    const meters = await claudeChecker.check(ctx);
    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'claude-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters,
      },
      config
    );

    const cm = CooldownManager.getInstance();
    expect(await cm.isProviderHealthy(PROVIDER, '')).toBe(false);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(false);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);
  });

  it('handles mixed five_hour and Fable exhaustion independently on partial recovery', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    const shortReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const longReset = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
    const fetchSpy = registerSpy(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        five_hour: { utilization: 99, resets_at: shortReset },
        seven_day: { utilization: 84, resets_at: longReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 99,
            resets_at: longReset,
            scope: { model: { id: null, display_name: 'Fable' }, surface: null },
          },
        ],
      })
    );

    const ctx = createMeterContext('claude-checker', PROVIDER, { apiKey: 'test' });
    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'claude-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: await claudeChecker.check(ctx),
      },
      config
    );

    const cm = CooldownManager.getInstance();
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(false);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);

    // five_hour recovers while Fable remains exhausted.
    fetchSpy.mockImplementation(async () =>
      Response.json({
        five_hour: { utilization: 10, resets_at: shortReset },
        seven_day: { utilization: 84, resets_at: longReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 99,
            resets_at: longReset,
            scope: { model: { id: null, display_name: 'Fable' }, surface: null },
          },
        ],
      })
    );

    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'claude-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: await claudeChecker.check(ctx),
      },
      config
    );

    expect(await cm.isProviderHealthy(PROVIDER, '')).toBe(true);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(true);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);
  });

  it('clears model-scoped cooldown when utilization recovers or the limit disappears', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    const futureReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    const fetchSpy = registerSpy(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        seven_day: { utilization: 84, resets_at: futureReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 99,
            resets_at: futureReset,
            scope: { model: { id: null, display_name: 'Fable' }, surface: null },
          },
        ],
      })
    );

    const ctx = createMeterContext('claude-checker', PROVIDER, { apiKey: 'test' });
    const run = async () =>
      scheduler.applyCooldownsFromResult(
        {
          checkerId: 'claude-checker',
          checkerType: 'claude-code',
          provider: PROVIDER,
          checkedAt: new Date().toISOString(),
          success: true,
          meters: await claudeChecker.check(ctx),
        },
        config
      );

    await run();
    const cm = CooldownManager.getInstance();
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);

    // Case 1: Fable drops below threshold
    fetchSpy.mockImplementation(async () =>
      Response.json({
        seven_day: { utilization: 84, resets_at: futureReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 12,
            resets_at: futureReset,
            scope: { model: { id: null, display_name: 'Fable' }, surface: null },
          },
        ],
      })
    );
    await run();
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(true);
    expect(cm.getModelScopeCooldownKeys(PROVIDER)).toEqual([]);

    // Re-exhaust, then Case 2: Fable disappears from limits[]
    fetchSpy.mockImplementation(async () =>
      Response.json({
        seven_day: { utilization: 84, resets_at: futureReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 99,
            resets_at: futureReset,
            scope: { model: { id: null, display_name: 'Fable' }, surface: null },
          },
        ],
      })
    );
    await run();
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);

    fetchSpy.mockImplementation(async () =>
      Response.json({
        seven_day: { utilization: 84, resets_at: futureReset },
        limits: [],
      })
    );
    await run();
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(true);
    expect(cm.getModelScopeCooldownKeys(PROVIDER)).toEqual([]);
  });

  it('clears a legacy provider-wide cooldown when only Fable is exhausted', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    const cm = CooldownManager.getInstance();
    await cm.markProviderFailure(PROVIDER, '', 3_600_000, 'quota exhausted — legacy');
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(false);

    const futureReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    registerSpy(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        seven_day: { utilization: 84, resets_at: futureReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 99,
            resets_at: futureReset,
            scope: { model: { id: null, display_name: 'Fable' }, surface: null },
          },
        ],
      })
    );

    const ctx = createMeterContext('claude-checker', PROVIDER, { apiKey: 'test' });
    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'claude-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: await claudeChecker.check(ctx),
      },
      config
    );

    expect(await cm.isProviderHealthy(PROVIDER, '')).toBe(true);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(true);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);
  });

  it('does not clear runtime per-model cooldowns on healthy quota checks or clear *fable* on model success', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    const cm = CooldownManager.getInstance();
    await cm.markProviderFailure(PROVIDER, 'claude-opus-4-6', 60_000, 'HTTP 429');

    const futureReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    registerSpy(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        seven_day: { utilization: 50, resets_at: futureReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 99,
            resets_at: futureReset,
            scope: { model: { id: null, display_name: 'Fable' }, surface: null },
          },
        ],
      })
    );

    const ctx = createMeterContext('claude-checker', PROVIDER, { apiKey: 'test' });
    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'claude-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: await claudeChecker.check(ctx),
      },
      config
    );

    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(false);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);

    await cm.markProviderSuccess(PROVIDER, 'claude-fable-5-1');
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);
  });

  it('prevents lenient checker from clearing strict checker model-scoped cooldown', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };

    const strictConfig = makeConfig({
      id: 'strict-checker',
      provider: PROVIDER,
      maxUtilizationPercent: 30,
    });
    const lenientConfig = makeConfig({ id: 'lenient-checker', provider: PROVIDER });

    scheduler.configs.set('strict-checker', strictConfig);
    scheduler.configs.set('lenient-checker', lenientConfig);

    const fableMeter: Meter = {
      ...makeMeter(35),
      key: 'weekly_model_fable',
      label: 'Weekly · Fable',
      scope: 'model',
      modelScope: 'Fable',
    };

    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'strict-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: [fableMeter],
      },
      strictConfig
    );

    const cm = CooldownManager.getInstance();
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);

    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'lenient-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: [fableMeter],
      },
      lenientConfig
    );

    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(true);
  });

  it('treats surface-scoped meters as provider-wide cooldowns', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    const futureReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    registerSpy(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        seven_day: { utilization: 50, resets_at: futureReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 99,
            resets_at: futureReset,
            scope: { model: null, surface: { id: 'code', display_name: 'Code' } },
          },
        ],
      })
    );

    const ctx = createMeterContext('claude-checker', PROVIDER, { apiKey: 'test' });
    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'claude-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: await claudeChecker.check(ctx),
      },
      config
    );

    const cm = CooldownManager.getInstance();
    expect(await cm.isProviderHealthy(PROVIDER, '')).toBe(false);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(false);
  });

  it('matches specific scope.model.id without blocking sibling Opus models', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };
    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    const futureReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    registerSpy(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        seven_day: { utilization: 50, resets_at: futureReset },
        limits: [
          {
            kind: 'weekly_scoped',
            percent: 99,
            resets_at: futureReset,
            scope: { model: { id: 'claude-3-opus', display_name: 'Opus' }, surface: null },
          },
        ],
      })
    );

    const ctx = createMeterContext('claude-checker', PROVIDER, { apiKey: 'test' });
    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'claude-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: await claudeChecker.check(ctx),
      },
      config
    );

    const cm = CooldownManager.getInstance();
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-3-opus')).toBe(false);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-3-opus-20240229')).toBe(false);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(true);
  });

  it('prevents a sibling checker without model-scoped meters from clearing another checker model-scoped cooldown', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };

    const claudeConfig = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    const siblingConfig = makeConfig({ id: 'sibling-balance-checker', provider: PROVIDER });
    scheduler.configs.set('claude-checker', claudeConfig);
    scheduler.configs.set('sibling-balance-checker', siblingConfig);

    const futureReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    const fableExhaustedResult: MeterCheckResult = {
      checkerId: 'claude-checker',
      checkerType: 'claude-code',
      provider: PROVIDER,
      checkedAt: new Date().toISOString(),
      success: true,
      meters: [
        { ...makeMeter(50), key: 'weekly', label: 'Weekly' },
        {
          ...makeMeter(99, Date.parse(futureReset)),
          key: 'weekly_model_fable',
          label: 'Weekly · Fable',
          scope: 'model',
          modelScope: 'Fable',
        },
      ],
    };

    await scheduler.applyCooldownsFromResult(fableExhaustedResult, claudeConfig);
    const cm = CooldownManager.getInstance();
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);

    // Sibling checker on the same provider reports only a healthy balance/allowance meter
    await scheduler.applyCooldownsFromResult(
      makeMeterResult(10, 'sibling-balance-checker', PROVIDER),
      siblingConfig
    );
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(false);

    // Owning Claude checker can still clear *fable* when Fable recovers or disappears
    await scheduler.applyCooldownsFromResult(
      {
        ...fableExhaustedResult,
        meters: [{ ...makeMeter(50), key: 'weekly', label: 'Weekly' }],
      },
      claudeConfig
    );
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-fable-5-1')).toBe(true);
    expect(cm.getModelScopeCooldownKeys(PROVIDER)).toEqual([]);
  });

  it('does not fall back to a provider-wide cooldown when a model-scoped meter has an unnormalizable scope', async () => {
    const scheduler = QuotaScheduler.getInstance() as unknown as {
      configs: Map<string, QuotaConfig>;
      applyCooldownsFromResult(result: MeterCheckResult, config: QuotaConfig): Promise<void>;
    };

    const config = {
      ...makeConfig({ id: 'claude-checker', provider: PROVIDER }),
      type: 'claude-code',
    };
    scheduler.configs.set('claude-checker', config);

    await scheduler.applyCooldownsFromResult(
      {
        checkerId: 'claude-checker',
        checkerType: 'claude-code',
        provider: PROVIDER,
        checkedAt: new Date().toISOString(),
        success: true,
        meters: [
          {
            ...makeMeter(99),
            key: 'weekly_model_punctuation',
            label: 'Weekly · ---',
            scope: 'model',
            modelScope: '---',
          },
          {
            ...makeMeter(99),
            key: 'weekly_model_nonascii',
            label: 'Weekly · 日本語',
            scope: 'model',
            modelScope: '日本語',
          },
          {
            ...makeMeter(99),
            key: 'unresolvable_model_scope',
            label: 'Unresolvable model limit',
            scope: 'model',
          },
        ],
      },
      config
    );

    const cm = CooldownManager.getInstance();
    expect(await cm.isProviderHealthy(PROVIDER, '')).toBe(true);
    expect(await cm.isProviderHealthy(PROVIDER, 'claude-opus-4-6')).toBe(true);
    expect(cm.getCooldowns()).toHaveLength(0);
  });
});
