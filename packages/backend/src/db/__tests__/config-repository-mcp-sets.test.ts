import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { McpServerConfig, McpServerSetConfig } from '../../config';
import { closeDatabase, getDatabase, getSchema, initializeDatabase } from '../client';
import { ConfigRepository } from '../config-repository';
import { runMigrations } from '../migrate';

const remote = (name: string): McpServerConfig => ({
  upstream_url: `https://${name}.example.test/mcp`,
  enabled: true,
});

async function membershipRowCount(): Promise<number> {
  const rows = await getDatabase().select().from(getSchema().mcpServerSetMembers);
  return rows.length;
}

describe('config-repository MCP server sets', () => {
  let repo: ConfigRepository;

  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();
    repo = new ConfigRepository();
    await repo.clearAllData();
    await repo.saveMcpServer('alpha', remote('alpha'));
    await repo.saveMcpServer('beta', remote('beta'));
    await repo.saveMcpServer('gamma', remote('gamma'));
  });

  afterEach(async () => {
    await closeDatabase();
  });

  it('round-trips ordered members with prefix and tool allowlist', async () => {
    const config: McpServerSetConfig = {
      enabled: true,
      description: 'Home tools',
      members: [
        { server: 'gamma', prefix: 'g' },
        { server: 'alpha', tools: ['search', 'fetch'] },
        { server: 'beta' },
      ],
    };

    await repo.saveMcpServerSet('home', config);

    const sets = await repo.getAllMcpServerSets();
    expect(Object.keys(sets)).toEqual(['home']);
    expect(sets['home']).toEqual(config);
    expect(sets['home']?.members.map((m) => m.server)).toEqual(['gamma', 'alpha', 'beta']);
  });

  it('omits prefix, tools and description when they were not provided', async () => {
    await repo.saveMcpServerSet('bare', { enabled: false, members: [{ server: 'alpha' }] });

    const set = (await repo.getAllMcpServerSets())['bare'];
    expect(set).toEqual({ enabled: false, members: [{ server: 'alpha' }] });
    expect(set).not.toHaveProperty('description');
    expect(set?.members[0]).not.toHaveProperty('prefix');
    expect(set?.members[0]).not.toHaveProperty('tools');
  });

  it('updating a set replaces its members and metadata', async () => {
    await repo.saveMcpServerSet('home', {
      enabled: true,
      description: 'before',
      members: [{ server: 'alpha' }, { server: 'beta', tools: ['x'] }],
    });

    await repo.saveMcpServerSet('home', {
      enabled: false,
      members: [{ server: 'gamma', prefix: 'g' }],
    });

    const sets = await repo.getAllMcpServerSets();
    expect(Object.keys(sets)).toEqual(['home']);
    expect(sets['home']).toEqual({ enabled: false, members: [{ server: 'gamma', prefix: 'g' }] });
    expect(sets['home']).not.toHaveProperty('description');
    expect(await membershipRowCount()).toBe(1);
  });

  it('deleting a set removes its members and keeps the servers', async () => {
    await repo.saveMcpServerSet('home', {
      enabled: true,
      members: [{ server: 'alpha' }, { server: 'beta' }],
    });

    await repo.deleteMcpServerSet('home');

    expect(await repo.getAllMcpServerSets()).toEqual({});
    expect(await membershipRowCount()).toBe(0);
    expect(Object.keys(await repo.getAllMcpServers()).sort()).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('deleting a member server cascades to its membership rows only', async () => {
    await repo.saveMcpServerSet('home', {
      enabled: true,
      members: [{ server: 'alpha' }, { server: 'beta', tools: ['x'] }, { server: 'gamma' }],
    });

    await repo.deleteMcpServer('beta');

    const sets = await repo.getAllMcpServerSets();
    expect(Object.keys(sets)).toEqual(['home']);
    expect(sets['home']?.members).toEqual([{ server: 'alpha' }, { server: 'gamma' }]);
  });

  it('saving with an unknown member throws and leaves the previous definition intact', async () => {
    const previous: McpServerSetConfig = {
      enabled: true,
      description: 'keep me',
      members: [{ server: 'alpha', prefix: 'a' }, { server: 'beta' }],
    };
    await repo.saveMcpServerSet('home', previous);

    await expect(
      repo.saveMcpServerSet('home', {
        enabled: false,
        members: [{ server: 'gamma' }, { server: 'ghost' }],
      })
    ).rejects.toThrow(/unknown server\(s\): ghost/);

    expect((await repo.getAllMcpServerSets())['home']).toEqual(previous);
    expect(await membershipRowCount()).toBe(2);
  });

  it('saving a new set with an unknown member creates nothing', async () => {
    await expect(
      repo.saveMcpServerSet('fresh', { enabled: true, members: [{ server: 'ghost' }] })
    ).rejects.toThrow(/ghost/);

    expect(await repo.getAllMcpServerSets()).toEqual({});
  });
});
