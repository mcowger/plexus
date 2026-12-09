import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeDatabase, initializeDatabase } from '../client';
import { ConfigRepository } from '../config-repository';
import { runMigrations } from '../migrate';

describe('alias image metadata override persistence', () => {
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

  it('round-trips image capability overrides', async () => {
    const image = {
      supported_parameters: {
        size: { type: 'enum' as const, values: ['1536x1536', '2048x2048'] },
        n: { type: 'range' as const, min: 1, max: 1 },
        stream: { type: 'boolean' as const },
      },
      supports_streaming: true,
    };
    await repo.saveAlias('sd5.5', {
      type: 'image',
      target_groups: [
        {
          name: 'default',
          selector: 'random',
          targets: [{ provider: 'wokey', model: 'jimeng-seedream-5.5' }],
        },
      ],
      metadata: { source: 'auto', overrides: { image } },
    } as never);

    const loaded = await repo.getAlias('sd5.5');
    const overrides =
      loaded?.metadata && 'overrides' in loaded.metadata ? loaded.metadata.overrides : undefined;
    expect(overrides?.image).toEqual(image);
  });

  it('omits image overrides when none are set', async () => {
    await repo.saveAlias('plain-alias', {
      target_groups: [{ name: 'default', selector: 'random', targets: [] }],
      metadata: { source: 'auto', overrides: { name: 'Plain' } },
    } as never);

    const loaded = await repo.getAlias('plain-alias');
    const overrides =
      loaded?.metadata && 'overrides' in loaded.metadata ? loaded.metadata.overrides : undefined;
    expect(overrides?.image).toBeUndefined();
  });
});
