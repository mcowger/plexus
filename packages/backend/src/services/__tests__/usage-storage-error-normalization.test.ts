import { afterEach, beforeEach, describe, expect, it, test } from 'bun:test';

import { eq } from 'drizzle-orm';

import { registerSpy } from '../../../test/test-utils';
import { closeDatabase, getDatabase, getSchema, initializeDatabase } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import * as runtimeMetrics from '../observability/runtime-metrics';
import { UsageStorageService } from '../observability/usage-storage';

describe('UsageStorageService.saveError', () => {
  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();

    const db = getDatabase() as any;
    const schema = getSchema() as any;
    await db.delete(schema.inferenceErrors);
  });

  afterEach(async () => {
    await closeDatabase();
  });

  it('records error_serialize and skips error_insert when details cannot be serialized', async () => {
    const recordStage = registerSpy(runtimeMetrics, 'recordStage');
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const storage = new UsageStorageService();
    await storage.saveError(
      'req-error-serialize-failure',
      new Error('boom'),
      { providerResponse: circular },
      'test-key'
    );

    const stages = recordStage.mock.calls.map((call: unknown[]) => call[0]);
    expect(stages).toContain('error_serialize');
    expect(stages).not.toContain('error_insert');
  });

  it('stringifies object providerResponse values before persisting details', async () => {
    const storage = new UsageStorageService();

    await storage.saveError('req-error-normalization', new Error('boom'), {
      apiType: 'chat',
      provider: 'test-provider',
      providerResponse: {
        error: {
          message: 'structured provider error',
          code: 400,
        },
      },
    });

    const db = getDatabase() as any;
    const schema = getSchema() as any;
    const rows = await db
      .select({ details: schema.inferenceErrors.details })
      .from(schema.inferenceErrors)
      .where(eq(schema.inferenceErrors.requestId, 'req-error-normalization'));

    expect(rows).toHaveLength(1);
    const details = JSON.parse(rows[0].details);
    expect(typeof details.providerResponse).toBe('string');
    expect(JSON.parse(details.providerResponse)).toEqual({
      error: {
        message: 'structured provider error',
        code: 400,
      },
    });
  });
});
