import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { McpServerConfig, McpServerSetConfig } from '../../config';
import { closeDatabase, initializeDatabase } from '../../db/client';
import { ConfigRepository } from '../../db/config-repository';
import { runMigrations } from '../../db/migrate';
import { BackupService } from '../configuration/backup-service';
import { ConfigService } from '../configuration/config-service';

const remote = (name: string): McpServerConfig => ({
  upstream_url: `https://${name}.example.test/mcp`,
  enabled: true,
});

const homeSet: McpServerSetConfig = {
  enabled: true,
  description: 'Home',
  members: [
    { server: 'gamma', prefix: 'g' },
    { server: 'alpha', tools: ['search'] },
  ],
};

describe('backup export/restore of MCP server sets', () => {
  let repo: ConfigRepository;
  let configService: ConfigService;

  beforeEach(async () => {
    await closeDatabase();
    ConfigService.resetInstance();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();
    repo = new ConfigRepository();
    await repo.clearAllData();

    configService = ConfigService.getInstance();
    await configService.initialize();
    await configService.saveMcpServer('alpha', remote('alpha'));
    await configService.saveMcpServer('gamma', remote('gamma'));
    await configService.saveMcpServerSet('home', homeSet);
    await configService.flush();
  });

  afterEach(async () => {
    await configService.flush();
    ConfigService.resetInstance();
    await closeDatabase();
  });

  it('includes sets with their members in the config backup', async () => {
    const envelope = await new BackupService().exportConfigBackup();

    expect(envelope.data.mcp_server_sets).toEqual({ home: homeSet });
  });

  it('restores sets after servers on a cleared database', async () => {
    const envelope = await new BackupService().exportConfigBackup();
    await repo.clearAllData();
    expect(await repo.getAllMcpServerSets()).toEqual({});

    const result = await new BackupService().restoreConfigBackup(envelope);

    expect(result.restored['mcp_servers']).toBe(2);
    expect(result.restored['mcp_server_sets']).toBe(1);
    expect(Object.keys(await repo.getAllMcpServers()).sort()).toEqual(['alpha', 'gamma']);
    expect(await repo.getAllMcpServerSets()).toEqual({ home: homeSet });
  });

  it('restores a backup without sets as having no sets', async () => {
    const envelope = await new BackupService().exportConfigBackup();
    delete envelope.data.mcp_server_sets;
    await repo.clearAllData();

    const result = await new BackupService().restoreConfigBackup(envelope);

    expect(result.restored['mcp_server_sets']).toBe(0);
    expect(await repo.getAllMcpServerSets()).toEqual({});
    expect(Object.keys(await repo.getAllMcpServers()).sort()).toEqual(['alpha', 'gamma']);
  });
});
