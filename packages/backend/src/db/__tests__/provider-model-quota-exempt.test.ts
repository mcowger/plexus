import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { ProviderConfigSchema } from '../../config';
import { closeDatabase, initializeDatabase } from '../client';
import { ConfigRepository } from '../config-repository';
import { runMigrations } from '../migrate';

describe('provider model quota_cooldown_exempt persistence', () => {
  let repo: ConfigRepository;

  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();

    repo = new ConfigRepository();
    await repo.clearAllData();
  });

  afterEach(async () => {
    await closeDatabase();
  });

  it('round-trips true and false and omits an unset flag', async () => {
    await repo.saveProvider(
      'quota-exempt',
      ProviderConfigSchema.parse({
        api_base_url: 'https://example.test/v1',
        api_key: 'provider-secret',
        models: {
          exempt: { quota_cooldown_exempt: true },
          explicit: { quota_cooldown_exempt: false },
          unset: {},
        },
      })
    );

    const models = (await repo.getProvider('quota-exempt'))?.models;

    expect(models).toMatchObject({
      exempt: { quota_cooldown_exempt: true },
      explicit: { quota_cooldown_exempt: false },
    });
    expect(models).not.toHaveProperty('unset.quota_cooldown_exempt');
  });
});
