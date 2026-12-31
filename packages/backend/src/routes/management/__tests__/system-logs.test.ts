import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

import Fastify, { FastifyInstance } from 'fastify';

import { actualLogger } from '../../../../test/mocks';
import { registerSystemLogRoutes } from '../system-logs';

// The preload keeps the real recent-log reader. Write to its buffer without reloading consumers.
const { clearRecentLogsForTesting, logger } = actualLogger;

describe('system log routes', () => {
  let fastify: FastifyInstance;

  beforeAll(async () => {
    fastify = Fastify();
    await registerSystemLogRoutes(fastify);
    await fastify.ready();
  });

  afterAll(() => fastify.close());

  afterEach(() => {
    clearRecentLogsForTesting();
  });

  test('returns recent system logs', async () => {
    logger.info('recent-system-log-test');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/system/logs/recent?limit=10',
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.total).toBeGreaterThanOrEqual(1);
    expect(body.limit).toBe(10);
    expect(body.offset).toBe(0);
    expect(body.data[0].message).toBe('recent-system-log-test');
  });

  test('supports offset pagination', async () => {
    logger.info('older-log');
    logger.info('newer-log');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/system/logs/recent?limit=1&offset=1',
    });

    expect(response.json()).toMatchObject({
      data: [expect.objectContaining({ message: 'older-log' })],
      limit: 1,
      offset: 1,
    });
  });

  test('filters recent logs by level before limit and offset and reports matching total', async () => {
    // StreamTransport appends via setImmediate; one later setImmediate runs after those writes.
    const { promise: flushed, resolve: onFlushed } = Promise.withResolvers<void>();
    logger.error('level-filter-err-1');
    logger.info('level-filter-info-a');
    logger.error('level-filter-err-2');
    logger.info('level-filter-info-b');
    setImmediate(onFlushed);
    await flushed;

    const allErrors = (
      await fastify.inject({ method: 'GET', url: '/v0/system/logs/recent?level=error&limit=1000' })
    ).json();
    const errorMessages = allErrors.data.map((entry: { message?: string }) => entry.message);
    expect(errorMessages).toContain('level-filter-err-1');
    expect(errorMessages).toContain('level-filter-err-2');
    expect(allErrors.total).toBe(allErrors.data.length);
    expect(allErrors.data.every((entry: { level?: string }) => entry.level === 'error')).toBe(true);

    const upperCaseLevel = await fastify.inject({
      method: 'GET',
      url: '/v0/system/logs/recent?level=ERROR&limit=1000',
    });
    expect(upperCaseLevel.json().total).toBe(allErrors.total);

    const page = (
      await fastify.inject({
        method: 'GET',
        url: '/v0/system/logs/recent?level=error&limit=1&offset=1',
      })
    ).json();
    expect(page.data).toEqual([expect.objectContaining({ message: 'level-filter-err-1' })]);
    expect((await fastify.inject('/v0/system/logs/recent?level=info&level=error')).statusCode).toBe(
      400
    );
    expect(page.total).toBe(allErrors.total);
    expect(page.offset).toBe(1);

    const noMatches = (
      await fastify.inject({
        method: 'GET',
        url: '/v0/system/logs/recent?level=nonexistent-level',
      })
    ).json();
    expect(noMatches).toMatchObject({ data: [], total: 0 });
  });
});
