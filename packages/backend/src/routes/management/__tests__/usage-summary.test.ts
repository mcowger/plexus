import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';

import Fastify, { type FastifyRequest } from 'fastify';

import { closeDatabase, getDatabase, getSchema, initializeDatabase } from '../../../db/client';
import { runMigrations } from '../../../db/migrate';
import { recordStage } from '../../../services/observability/runtime-metrics';
import { UsageStorageService } from '../../../services/observability/usage-storage';
import { registerMetricsRoutes } from '../metrics';
import { registerUsageRoutes } from '../usage';

describe('Usage summary route', () => {
  let fastify: ReturnType<typeof Fastify>;
  let db: ReturnType<typeof getDatabase>;
  let schema: any;

  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();

    db = getDatabase();
    schema = getSchema();

    fastify = Fastify();
    const usageStorage = new UsageStorageService();
    await registerUsageRoutes(fastify, usageStorage);
    await db.delete(schema.requestUsage);
  });

  afterEach(async () => {
    setSystemTime();
    await fastify.close();
    await closeDatabase();
  });

  it('serves the current partial runtime minute first without caching', async () => {
    await registerMetricsRoutes(fastify, new UsageStorageService());
    recordStage('json_parse', 42, 512);
    const response = await fastify.inject('/v0/management/metrics/runtime');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const windows = response.json();
    expect(windows.length).toBeLessThanOrEqual(61);
    expect(windows[0]).toMatchObject({
      startedAt: expect.any(Number),
      delayMs: {
        p50: expect.any(Number),
        p95: expect.any(Number),
        p99: expect.any(Number),
        max: expect.any(Number),
      },
      stages: expect.arrayContaining([
        { stage: 'json_parse', count: 1, ms: 42, maxMs: 42, bytes: 512 },
      ]),
    });
  });

  it('keeps runtime counters current across cached usage scrapes', async () => {
    await registerMetricsRoutes(fastify, new UsageStorageService());
    const first = await fastify.inject('/v0/management/metrics');
    expect(first.statusCode).toBe(200);
    const bytes = /^plexus_stage_bytes_total\{stage="probe_wait"\} (\d+)$/m;
    const before = Number(first.body.match(bytes)?.[1]);
    recordStage('probe_wait', 123, 8192);
    const second = await fastify.inject('/v0/management/metrics');
    expect(second.headers['x-metrics-cache']).toBe('HIT');
    expect(Number(second.body.match(bytes)?.[1])).toBe(before + 8192);
    expect(second.body).toMatch(/^plexus_event_loop_delay_ms\{stat="p99"\} [0-9.]+$/m);
  });

  it('aggregates tokens and requests in summary series buckets', async () => {
    setSystemTime(new Date('2026-07-07T12:00:00.000Z'));

    const now = new Date();
    now.setSeconds(0, 0);

    const bucketOneA = now.getTime() - 2 * 60 * 1000;
    const bucketOneB = bucketOneA + 15 * 1000;
    const bucketTwo = now.getTime() - 60 * 1000;

    await db.insert(schema.requestUsage).values([
      {
        requestId: 'usage-summary-1',
        date: new Date(bucketOneA).toISOString(),
        startTime: bucketOneA,
        durationMs: 120,
        isStreamed: 0,
        isPassthrough: 0,
        tokensEstimated: 0,
        tokensInput: 20,
        tokensOutput: 10,
        createdAt: bucketOneA,
      },
      {
        requestId: 'usage-summary-2',
        date: new Date(bucketOneB).toISOString(),
        startTime: bucketOneB,
        durationMs: 100,
        isStreamed: 0,
        isPassthrough: 0,
        tokensEstimated: 0,
        tokensInput: 30,
        tokensOutput: 15,
        createdAt: bucketOneB,
      },
      {
        requestId: 'usage-summary-3',
        date: new Date(bucketTwo).toISOString(),
        startTime: bucketTwo,
        durationMs: 90,
        isStreamed: 0,
        isPassthrough: 0,
        tokensEstimated: 0,
        tokensInput: 10,
        tokensOutput: 5,
        createdAt: bucketTwo,
      },
    ]);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=hour',
    });

    expect(response.statusCode).toBe(200);
    expect(response.payload.length).toBeLessThan(16 * 1024);

    const body = response.json() as {
      series: Array<{
        bucketStartMs: number;
        requests: number;
        tokens: number;
        inputTokens: number;
        outputTokens: number;
      }>;
      stats: { totalRequests: number; totalTokens: number };
      today: { requests: number; inputTokens: number; outputTokens: number };
    };

    const expectedBucketOneStartMs = Math.floor(bucketOneA / 60_000) * 60_000;
    const expectedBucketTwoStartMs = Math.floor(bucketTwo / 60_000) * 60_000;

    const bucketOne = body.series.find((point) => point.bucketStartMs === expectedBucketOneStartMs);
    const bucketTwoPoint = body.series.find(
      (point) => point.bucketStartMs === expectedBucketTwoStartMs
    );

    expect(bucketOne).toBeDefined();
    expect(bucketTwoPoint).toBeDefined();
    expect(bucketOne?.requests).toBe(2);
    expect(bucketOne?.tokens).toBe(75);
    expect(bucketTwoPoint?.requests).toBe(1);
    expect(bucketTwoPoint?.tokens).toBe(15);

    expect(body.stats.totalRequests).toBe(3);
    expect(body.stats.totalTokens).toBe(90);
    expect(body.today.requests).toBe(3);
    expect(body.today.inputTokens).toBe(60);
    expect(body.today.outputTokens).toBe(30);
  });

  it('scopes stats to the requested range and returns bounded breakdowns', async () => {
    setSystemTime(new Date('2026-07-07T12:00:00.000Z'));

    const now = new Date().getTime();
    const rows = [
      {
        requestId: 'usage-summary-old',
        startTime: now - 20 * 24 * 60 * 60 * 1000,
        provider: 'old-provider',
        incomingModelAlias: 'old-model',
        apiKey: 'old-key',
        responseStatus: 'error',
        tokensInput: 1,
        tokensOutput: 2,
        tokensReasoning: 3,
        tokensCached: 4,
        tokensCacheWrite: 5,
        costTotal: 0.5,
        durationMs: 100,
        ttftMs: 20,
        tokensPerSec: 2,
      },
      {
        requestId: 'usage-summary-recent-1',
        startTime: now - 2 * 24 * 60 * 60 * 1000,
        provider: 'recent-provider',
        incomingModelAlias: 'recent-model',
        apiKey: 'recent-key',
        responseStatus: 'success',
        tokensInput: 10,
        tokensOutput: 20,
        tokensReasoning: 30,
        tokensCached: 40,
        tokensCacheWrite: 50,
        costTotal: 1,
        durationMs: 200,
        ttftMs: 40,
        tokensPerSec: 4,
      },
      {
        requestId: 'usage-summary-recent-2',
        startTime: now - 60 * 60 * 1000,
        provider: 'recent-provider',
        incomingModelAlias: 'recent-model',
        apiKey: 'recent-key',
        responseStatus: 'success',
        tokensInput: 11,
        tokensOutput: 21,
        tokensReasoning: 31,
        tokensCached: 41,
        tokensCacheWrite: 51,
        costTotal: 2,
        durationMs: 300,
        ttftMs: 60,
        tokensPerSec: 6,
      },
      {
        requestId: 'usage-summary-outside',
        startTime: now - 40 * 24 * 60 * 60 * 1000,
        provider: 'outside-provider',
        incomingModelAlias: 'outside-model',
        apiKey: 'outside-key',
        responseStatus: 'success',
        tokensInput: 100,
        tokensOutput: 100,
        tokensReasoning: 100,
        tokensCached: 100,
        tokensCacheWrite: 100,
        costTotal: 100,
        durationMs: 100,
        ttftMs: 10,
        tokensPerSec: 1,
      },
    ].map((row) => ({
      ...row,
      date: new Date(row.startTime).toISOString(),
      isStreamed: 0,
      isPassthrough: 0,
      tokensEstimated: 0,
      createdAt: row.startTime,
    }));

    await db.insert(schema.requestUsage).values(rows);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=month&breakdowns=provider&breakdownLimit=1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-usage-summary-cache']).toBe('MISS');
    expect(response.payload.length).toBeLessThan(128 * 1024);
    const body = response.json();
    expect(body.stats.totalRequests).toBe(3);
    expect(body.stats.totalErrors).toBe(1);
    expect(body.stats.totalTokens).toBe(320);
    expect(body.stats.totalCost).toBe(3.5);
    expect(body.stats.avgDurationMs).toBe(200);
    expect(body.grouped.provider.totalDimensions).toBe(2);
    expect(body.grouped.provider.truncated).toBe(true);
    expect(body.grouped.provider.items).toHaveLength(2);
    expect(body.grouped.provider.items[0].name).toBe('recent-provider');
    expect(body.grouped.provider.items[0].requests).toBe(2);
    expect(body.grouped.provider.items[1].name).toBe('Other');
    expect(body.grouped.provider.items[1].requests).toBe(1);
    expect(body.grouped.provider.items[1].totalTokens).toBe(15);
    expect(body.grouped.provider.items[1].totalCost).toBe(0.5);
    expect(body.grouped.provider.items[1].avgDurationMs).toBe(100);
    expect(body.grouped.provider.items[1].avgTtftMs).toBe(20);
    expect(body.grouped.provider.items[1].avgTokensPerSec).toBe(2);

    const otherDimensions = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=month&breakdowns=modelAlias,apiKey,status&breakdownLimit=3',
    });
    expect(otherDimensions.statusCode).toBe(200);
    const otherBody = otherDimensions.json();
    expect(otherBody.grouped.modelAlias.items[0].name).toBe('recent-model');
    expect(otherBody.grouped.apiKey.items[0].name).toBe('recent-k...');
    expect(otherBody.grouped.status.items.map((item: { name: string }) => item.name)).toEqual([
      'success',
      'error',
    ]);

    const cachedResponse = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=month&breakdowns=provider&breakdownLimit=1',
    });
    expect(cachedResponse.headers['x-usage-summary-cache']).toBe('HIT');
    expect(cachedResponse.payload.length).toBeLessThan(128 * 1024);

    const customStart = new Date(now - 20 * 24 * 60 * 60 * 1000 - 60_000).toISOString();
    const customEnd = new Date(now - 20 * 24 * 60 * 60 * 1000 + 60_000).toISOString();
    const customResponse = await fastify.inject({
      method: 'GET',
      url: `/v0/management/usage/summary?range=custom&startDate=${customStart}&endDate=${customEnd}`,
    });

    expect(customResponse.statusCode).toBe(200);
    expect(customResponse.headers['x-usage-summary-cache']).toBe('MISS');
    expect(customResponse.json().stats.totalRequests).toBe(1);
    expect(customResponse.json().stats.totalTokens).toBe(15);
  });

  it('filters summary aggregates by apiKey, provider, and model without cache leaks', async () => {
    setSystemTime(new Date('2026-07-07T12:00:00.000Z'));
    const now = new Date();
    now.setSeconds(0, 0);
    const base = {
      date: now.toISOString(),
      isStreamed: 0,
      isPassthrough: 0,
      tokensEstimated: 0,
      responseStatus: 'success',
      durationMs: 100,
    };
    await db.insert(schema.requestUsage).values([
      {
        ...base,
        requestId: 'usage-summary-key-a1',
        apiKey: 'IrPainter',
        provider: 'openai',
        incomingModelAlias: 'gpt-a',
        tokensInput: 30,
        tokensOutput: 20,
        costTotal: 3.5,
        startTime: now.getTime() - 2 * 60_000,
        createdAt: now.getTime() - 2 * 60_000,
      },
      {
        ...base,
        requestId: 'usage-summary-key-a2',
        apiKey: 'IrPainter',
        provider: 'anthropic',
        incomingModelAlias: 'claude-a',
        tokensInput: 70,
        tokensOutput: 30,
        costTotal: 7,
        startTime: now.getTime() - 3 * 60_000,
        createdAt: now.getTime() - 3 * 60_000,
      },
      {
        ...base,
        requestId: 'usage-summary-key-b1',
        apiKey: 'OtherKey',
        provider: 'openai',
        incomingModelAlias: 'gpt-b',
        tokensInput: 200,
        tokensOutput: 100,
        costTotal: 10,
        startTime: now.getTime() - 4 * 60_000,
        createdAt: now.getTime() - 4 * 60_000,
      },
    ]);

    const keyAResponse = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=hour&apiKey=IrPainter&breakdowns=apiKey',
    });
    expect(keyAResponse.statusCode).toBe(200);
    expect(keyAResponse.headers['x-usage-summary-cache']).toBe('MISS');
    const keyABody = keyAResponse.json();
    expect(keyABody.stats.totalRequests).toBe(2);
    expect(keyABody.stats.totalCost).toBe(10.5);
    expect(keyABody.today.requests).toBe(2);
    expect(keyABody.today.totalCost).toBe(10.5);
    expect(
      keyABody.series.reduce((sum: number, point: { requests: number }) => sum + point.requests, 0)
    ).toBe(2);
    expect(keyABody.grouped.apiKey.items).toHaveLength(1);
    expect(keyABody.grouped.apiKey.items[0].totalCost).toBe(10.5);

    const keyBResponse = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=hour&apiKey=OtherKey&breakdowns=apiKey',
    });
    expect(keyBResponse.headers['x-usage-summary-cache']).toBe('MISS');
    expect(keyBResponse.json().stats.totalRequests).toBe(1);
    expect(keyBResponse.json().stats.totalCost).toBe(10);

    const cachedKeyAResponse = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=hour&apiKey=IrPainter&breakdowns=apiKey',
    });
    expect(cachedKeyAResponse.headers['x-usage-summary-cache']).toBe('HIT');
    expect(cachedKeyAResponse.json().stats.totalCost).toBe(10.5);

    for (const [filter, cost] of [
      ['provider=anthropic', 7],
      ['provider=openai', 3.5],
      ['incomingModelAlias=claude', 7],
      ['incomingModelAlias=gpt', 3.5],
    ] as const) {
      const response = await fastify.inject(
        `/v0/management/usage/summary?range=hour&apiKey=IrPainter&${filter}`
      );
      expect(response.headers['x-usage-summary-cache']).toBe('MISS');
      expect(response.json()).toMatchObject({
        stats: { totalRequests: 1, totalCost: cost },
        today: { requests: 1, totalCost: cost },
        series: [{ requests: 1, totalCost: cost }],
      });
    }
    const disjoint = await fastify.inject(
      '/v0/management/usage/summary?range=hour&apiKey=IrPainter&provider=anthropic&incomingModelAlias=gpt'
    );
    expect(disjoint.json().stats.totalRequests).toBe(0);
  });

  it('rejects repeated filters instead of returning broader results', async () => {
    for (const field of ['apiKey', 'provider', 'incomingModelAlias']) {
      const response = await fastify.inject(`/v0/management/usage/summary?${field}=a&${field}=b`);
      expect(response.statusCode).toBe(400);
    }
    expect(
      (await fastify.inject('/v0/management/usage?attribution=a&attribution=b')).statusCode
    ).toBe(400);
  });

  it('scopes apiKey summary filter to a limited principal own key', async () => {
    setSystemTime(new Date('2026-07-07T12:00:00.000Z'));
    fastify.addHook('preHandler', async (request: FastifyRequest) => {
      request.principal = {
        role: 'limited',
        keyName: 'OtherKey',
        allowedProviders: [],
        allowedModels: [],
        excludedProviders: [],
        excludedModels: [],
        quotaNames: [],
      };
    });
    const now = new Date();
    now.setSeconds(0, 0);
    const base = {
      date: now.toISOString(),
      isStreamed: 0,
      isPassthrough: 0,
      tokensEstimated: 0,
      responseStatus: 'success',
      durationMs: 100,
      tokensInput: 10,
      tokensOutput: 10,
    };
    await db.insert(schema.requestUsage).values([
      {
        ...base,
        requestId: 'usage-summary-limited-a',
        apiKey: 'IrPainter',
        costTotal: 50,
        startTime: now.getTime() - 60_000,
        createdAt: now.getTime() - 60_000,
      },
      {
        ...base,
        requestId: 'usage-summary-limited-b',
        apiKey: 'OtherKey',
        costTotal: 2,
        startTime: now.getTime() - 60_000,
        createdAt: now.getTime() - 60_000,
      },
    ]);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=hour&apiKey=IrPainter',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().stats.totalRequests).toBe(1);
    expect(response.json().stats.totalCost).toBe(2);
  });

  it('filters GET /v0/management/usage by attribution query parameter', async () => {
    setSystemTime(new Date('2026-07-07T12:00:00.000Z'));
    const now = new Date();
    now.setSeconds(0, 0);
    const base = {
      date: now.toISOString(),
      isStreamed: 0,
      isPassthrough: 0,
      tokensEstimated: 0,
      tokensInput: 1,
      tokensOutput: 1,
      responseStatus: 'success',
      startTime: now.getTime() - 60_000,
      createdAt: now.getTime() - 60_000,
    };
    await db.insert(schema.requestUsage).values([
      { ...base, requestId: 'usage-attr-1', attribution: 'copilot' },
      { ...base, requestId: 'usage-attr-2', attribution: 'copilot' },
      { ...base, requestId: 'usage-attr-3', attribution: 'other-agent' },
      { ...base, requestId: 'usage-attr-4' },
    ]);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage?attribution=Copilot',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.total).toBe(2);
    expect(body.data.map((row: { requestId: string }) => row.requestId).sort()).toEqual([
      'usage-attr-1',
      'usage-attr-2',
    ]);
    expect(body.data.every((row: { attribution: string }) => row.attribution === 'copilot')).toBe(
      true
    );

    const noMatch = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage?attribution=missing',
    });
    expect(noMatch.json()).toMatchObject({ data: [], total: 0 });
  });

  it('rejects custom ranges longer than twelve months', async () => {
    setSystemTime(new Date('2026-07-07T12:00:00.000Z'));

    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?range=custom&startDate=2024-01-01T00:00:00.000Z&endDate=2026-07-01T00:00:00.000Z',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('12 months');
  });

  it('applies each preset window independently', async () => {
    setSystemTime(new Date('2026-07-07T12:00:00.000Z'));

    const now = new Date().getTime();
    const offsets = [
      30 * 60 * 1000,
      20 * 60 * 60 * 1000,
      3 * 24 * 60 * 60 * 1000,
      10 * 24 * 60 * 60 * 1000,
      40 * 24 * 60 * 60 * 1000,
    ];
    await db.insert(schema.requestUsage).values(
      offsets.map((offset, index) => {
        const startTime = now - offset;
        return {
          requestId: `usage-summary-preset-${index}`,
          date: new Date(startTime).toISOString(),
          startTime,
          durationMs: 100,
          isStreamed: 0,
          isPassthrough: 0,
          tokensEstimated: 0,
          tokensInput: 1,
          tokensOutput: 1,
          createdAt: startTime,
        };
      })
    );

    for (const [range, expected] of [
      ['hour', 1],
      ['day', 2],
      ['week', 3],
      ['month', 4],
    ] as const) {
      const response = await fastify.inject({
        method: 'GET',
        url: `/v0/management/usage/summary?range=${range}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().stats.totalRequests).toBe(expected);
    }
  });

  it('rejects malformed, reversed, and future custom ranges', async () => {
    setSystemTime(new Date('2026-07-07T12:00:00.000Z'));

    const cases = [
      'range=custom',
      'range=custom&startDate=not-a-date&endDate=2026-07-07T00:00:00.000Z',
      'range=custom&startDate=2026-07-07T01:00:00.000Z&endDate=2026-07-07T00:00:00.000Z',
      'range=custom&startDate=2026-07-07T00:00:00.000Z&endDate=2026-07-07T13:00:00.000Z',
    ];

    for (const query of cases) {
      const response = await fastify.inject({
        method: 'GET',
        url: `/v0/management/usage/summary?${query}`,
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('validates breakdown limits and dimensions before querying', async () => {
    const tooManyBreakdowns = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?breakdowns=provider,modelAlias,apiKey,status',
    });
    expect(tooManyBreakdowns.statusCode).toBe(400);
    expect(tooManyBreakdowns.json().error).toContain('At most 3');

    const invalidBreakdown = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?breakdowns=sourceIp',
    });
    expect(invalidBreakdown.statusCode).toBe(400);
    expect(invalidBreakdown.json().error).toContain('Unsupported breakdown');

    const invalidLimit = await fastify.inject({
      method: 'GET',
      url: '/v0/management/usage/summary?breakdowns=provider&breakdownLimit=51',
    });
    expect(invalidLimit.statusCode).toBe(400);
    expect(invalidLimit.json().error).toContain('between 1 and 50');
  });
});
