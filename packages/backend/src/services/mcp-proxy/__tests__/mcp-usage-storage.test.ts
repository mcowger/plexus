import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeDatabase, getDatabase, getSchema, initializeDatabase } from '../../../db/client';
import { runMigrations } from '../../../db/migrate';
import { McpUsageStorageService } from '../mcp-usage-storage';

function usageRecord(requestId: string, setName: string | null) {
  return {
    request_id: requestId,
    created_at: new Date().toISOString(),
    start_time: Date.now(),
    duration_ms: 12,
    server_name: 'alpha',
    upstream_url: 'https://alpha.example.test/mcp',
    method: 'POST' as const,
    jsonrpc_method: 'tools/call',
    tool_name: 'search',
    api_key: 'key-1',
    attribution: null,
    set_name: setName,
    source_ip: '127.0.0.1',
    response_status: 200,
    is_streamed: false,
    has_debug: false,
    error_code: null,
    error_message: null,
  };
}

describe('McpUsageStorageService set attribution', () => {
  let storage: McpUsageStorageService;

  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();
    await getDatabase().delete(getSchema().mcpRequestUsage);
    storage = new McpUsageStorageService();
    await storage.saveRequest(usageRecord('req-home-1', 'home'));
    await storage.saveRequest(usageRecord('req-home-2', 'home'));
    await storage.saveRequest(usageRecord('req-work-1', 'work'));
    await storage.saveRequest(usageRecord('req-direct-1', null));
  });

  afterEach(async () => {
    await storage.stopCleanupJob();
    await closeDatabase();
  });

  it('persists set_name on each request row', async () => {
    const { data, total } = await storage.getLogs({ limit: 50 });

    expect(total).toBe(4);
    const byId = new Map(data.map((row) => [row.request_id, row.set_name]));
    expect(byId.get('req-home-1')).toBe('home');
    expect(byId.get('req-work-1')).toBe('work');
    expect(byId.get('req-direct-1')).toBeNull();
  });

  it('filters logs by setName', async () => {
    const { data, total } = await storage.getLogs({ setName: 'home', limit: 50 });

    expect(total).toBe(2);
    expect(data.map((row) => row.request_id).sort()).toEqual(['req-home-1', 'req-home-2']);
    expect(data.every((row) => row.set_name === 'home')).toBe(true);
  });

  it('returns no rows for a set with no requests', async () => {
    const { data, total } = await storage.getLogs({ setName: 'missing', limit: 50 });

    expect(total).toBe(0);
    expect(data).toEqual([]);
  });
});
