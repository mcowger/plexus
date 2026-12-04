import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test';

import { registerSpy } from '../../../../test/test-utils';
import { BackupService } from '../../../services/configuration/backup-service';
import { ModelMetadataManager } from '../../../services/models/model-metadata-manager';
import { createPlexusMcpTestFixture } from './plexus-mcp-test-fixtures';

describe('Plexus management MCP routes - operations', () => {
  const fixture = createPlexusMcpTestFixture();

  beforeAll(async () => {
    await fixture.start();
  });

  beforeEach(() => {
    fixture.reset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await fixture.close();
  });

  test('implements plexus_operations cooldown operations', async () => {
    const listResponse = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 1,
        params: {
          name: 'plexus_operations',
          arguments: { operation: 'list_cooldowns' },
        },
      },
      fixture.adminHeaders()
    );
    const listBody = fixture.parseJsonRpcResponse(listResponse);
    expect(JSON.parse(listBody.result.content[0].text).ok).toBe(true);

    const clearResponse = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 2,
        params: {
          name: 'plexus_operations',
          arguments: {
            operation: 'clear_cooldowns',
            destructive: 'acknowledged',
            query: { provider: 'openrouter', model: 'openai/gpt-5' },
          },
        },
      },
      fixture.adminHeaders()
    );
    const clearBody = fixture.parseJsonRpcResponse(clearResponse);
    expect(JSON.parse(clearBody.result.content[0].text).data.success).toBe(true);
  });

  test('implements plexus_operations backup and restart response', async () => {
    registerSpy(BackupService.prototype, 'exportConfigBackup').mockResolvedValue({
      plexus_backup: true,
      version: 1,
      created_at: '2026-01-01T00:00:00.000Z',
      dialect: 'sqlite',
      data: {
        providers: {},
        models: {},
        keys: {},
        user_quotas: {},
        mcp_servers: {},
        settings: {},
        oauth_credentials: [],
      },
    });

    const backupResponse = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 1,
        params: {
          name: 'plexus_operations',
          arguments: { operation: 'backup' },
        },
      },
      fixture.adminHeaders()
    );
    const backupBody = fixture.parseJsonRpcResponse(backupResponse);
    expect(JSON.parse(backupBody.result.content[0].text).ok).toBe(true);
    expect(JSON.parse(backupBody.result.content[0].text).data.full).toBe(false);

    const restartResponse = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 2,
        params: {
          name: 'plexus_operations',
          arguments: { operation: 'restart', destructive: 'acknowledged' },
        },
      },
      fixture.adminHeaders()
    );
    const restartBody = fixture.parseJsonRpcResponse(restartResponse);
    expect(JSON.parse(restartBody.result.content[0].text).ok).toBe(true);
    expect(JSON.parse(restartBody.result.content[0].text).data.success).toBe(true);
    expect(JSON.parse(restartBody.result.content[0].text).data.message).toContain('restarting');
  });

  test('forwards force to the restart route', async () => {
    const restartResponse = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 3,
        params: {
          name: 'plexus_operations',
          arguments: { operation: 'restart', destructive: 'acknowledged', body: { force: true } },
        },
      },
      fixture.adminHeaders()
    );
    expect(
      JSON.parse(fixture.parseJsonRpcResponse(restartResponse).result.content[0].text).ok
    ).toBe(true);

    const inject = fixture.fastify.inject as unknown as jest.Mock;
    const restartCall = inject.mock.calls.find(
      ([options]) =>
        typeof options === 'object' &&
        options !== null &&
        'url' in options &&
        options.url === '/v0/management/restart'
    );
    expect(restartCall?.[0]).toMatchObject({ method: 'POST', payload: { force: true } });
  });

  test('implements plexus_operations refresh_metadata response', async () => {
    registerSpy(ModelMetadataManager.getInstance(), 'refreshAll').mockResolvedValue({
      success: true,
      message: 'Model metadata refresh completed successfully',
      trigger: 'manual',
      refreshedAt: '2026-06-10T12:00:00.000Z',
      durationMs: 25,
      intervalMinutes: 60,
      hadErrors: false,
      sources: {
        openrouter: { source: 'openrouter', initialized: true, count: 10 },
        modelsDev: { source: 'models.dev', initialized: true, count: 20 },
        catwalk: { source: 'catwalk', initialized: true, count: 30 },
      },
    });

    const response = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 3,
        params: {
          name: 'plexus_operations',
          arguments: { operation: 'refresh_metadata' },
        },
      },
      fixture.adminHeaders()
    );

    const body = fixture.parseJsonRpcResponse(response);
    expect(JSON.parse(body.result.content[0].text).ok).toBe(true);
    expect(JSON.parse(body.result.content[0].text).data.message).toContain('refresh completed');
    expect(JSON.parse(body.result.content[0].text).data.sources.modelsDev.count).toBe(20);
  });

  test('requires destructive acknowledgement for plexus_operations reset_logs', async () => {
    const blockedResponse = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 1,
        params: {
          name: 'plexus_operations',
          arguments: { operation: 'reset_logs' },
        },
      },
      fixture.adminHeaders()
    );
    const blockedBody = fixture.parseJsonRpcResponse(blockedResponse);
    const blockedPayload = JSON.parse(blockedBody.result.content[0].text);
    expect(blockedPayload.ok).toBe(false);
    expect(blockedPayload.error.type).toBe('confirmation_required');
    expect(blockedPayload.error.code).toBe(400);

    const allowedResponse = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 2,
        params: {
          name: 'plexus_operations',
          arguments: { operation: 'reset_logs', destructive: 'acknowledged' },
        },
      },
      fixture.adminHeaders()
    );
    const allowedBody = fixture.parseJsonRpcResponse(allowedResponse);
    const allowedPayload = JSON.parse(allowedBody.result.content[0].text);
    expect(allowedPayload.ok).toBe(true);
    expect(allowedPayload.data.success).toBe(true);
  });

  test('requires destructive acknowledgement for plexus_operations restart', async () => {
    const blockedResponse = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 1,
        params: {
          name: 'plexus_operations',
          arguments: { operation: 'restart' },
        },
      },
      fixture.adminHeaders()
    );
    const blockedBody = fixture.parseJsonRpcResponse(blockedResponse);
    const blockedPayload = JSON.parse(blockedBody.result.content[0].text);
    expect(blockedPayload.ok).toBe(false);
    expect(blockedPayload.error.type).toBe('confirmation_required');
    expect(blockedPayload.error.code).toBe(400);
  });

  test('allows plexus_mcp_gateway restart without destructive acknowledgement', async () => {
    const injectMock = fixture.fastify.inject as unknown as jest.Mock;
    const previousInject = injectMock.getMockImplementation();
    injectMock.mockImplementation(async (options: any) => {
      const url = typeof options === 'string' ? options : options?.url;
      const method = (
        typeof options === 'string' ? 'GET' : (options?.method ?? 'GET')
      ).toUpperCase();
      if (method === 'POST' && url === '/v0/management/mcp-servers/test-server/restart') {
        const serialized = JSON.stringify({ success: true });
        return {
          statusCode: 200,
          body: serialized,
          rawPayload: Buffer.from(serialized),
        };
      }
      return previousInject!(options);
    });

    const response = await fixture.postPlexusMcp(
      {
        method: 'tools/call',
        id: 1,
        params: {
          name: 'plexus_mcp_gateway',
          arguments: { operation: 'restart', id: 'test-server' },
        },
      },
      fixture.adminHeaders()
    );
    const body = fixture.parseJsonRpcResponse(response);
    const payload = JSON.parse(body.result.content[0].text);
    expect(payload.ok).toBe(true);
    expect(payload.data.success).toBe(true);
  });
});
