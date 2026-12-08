import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test';

import * as mcpProxyService from '../../../services/mcp-proxy/mcp-proxy-service';
import { createPlexusMcpTestFixture } from './plexus-mcp-test-fixtures';

describe('Plexus management MCP routes - protocol', () => {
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

  test('keeps other /mcp/:name gateway routes working', async () => {
    const response = await fixture.fastify.inject({
      method: 'POST',
      url: '/mcp/test-server',
      headers: {
        authorization: 'Bearer sk-valid-key',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
    });

    expect(response.statusCode).toBe(200);
    expect(mcpProxyService.proxyMcpRequest).toHaveBeenCalled();
  });

  test('reserves plexus as an upstream MCP gateway server name', () => {
    expect(mcpProxyService.validateServerName('plexus')).toBe(false);
    expect(mcpProxyService.getMcpServerConfig('plexus')).toBeNull();
  });

  test('lists compact management tools', async () => {
    const response = await fixture.postPlexusMcp(
      { method: 'tools/list', id: 1 },
      fixture.adminHeaders()
    );
    const body = fixture.parseJsonRpcResponse(response);

    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(
      expect.arrayContaining([
        'plexus_config',
        'plexus_provider',
        'plexus_pi_catalog',
        'plexus_model_alias',
        'plexus_key',
        'plexus_quota',
        'plexus_quota_checker',
        'plexus_usage',
        'plexus_debug',
        'plexus_mcp_gateway',
        'plexus_settings',
        'plexus_system_logs',
        'plexus_operations',
      ])
    );
  });

  test('ignores unsupported x-forwarded-proto values', async () => {
    const response = await fixture.postPlexusMcp(
      { method: 'tools/list', id: 1 },
      { ...fixture.adminHeaders(), 'x-forwarded-proto': 'javascript' }
    );
    const body = fixture.parseJsonRpcResponse(response);

    expect(body.result.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'plexus_config' })])
    );
  });

  test('lists prompt resources and returns the management guide prompt', async () => {
    const listResponse = await fixture.postPlexusMcp(
      { method: 'prompts/list', id: 1 },
      fixture.adminHeaders()
    );
    const listBody = fixture.parseJsonRpcResponse(listResponse);

    expect(listBody.result.prompts).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'plexus_management_guide' })])
    );

    const getResponse = await fixture.postPlexusMcp(
      {
        method: 'prompts/get',
        id: 2,
        params: { name: 'plexus_management_guide' },
      },
      fixture.adminHeaders()
    );
    const getBody = fixture.parseJsonRpcResponse(getResponse);

    expect(getBody.result.messages[0].content.text).toContain('Plexus is a unified API gateway');
    expect(getBody.result.messages[0].content.text).toContain('destructive: "acknowledged"');
    expect(getBody.result.messages[0].content.text).toContain(
      'plexus_key list, get, put, update, disable, or delete'
    );
    expect(getBody.result.messages[0].content.text).toContain(
      'plexus_operations backup, restore, restart, refresh_metadata, refresh_catalog, list_cooldowns, clear_cooldowns, or reset_logs'
    );
  });

  test('documents operation input shapes and destructive flags in tool descriptions', async () => {
    const response = await fixture.postPlexusMcp(
      { method: 'tools/list', id: 1 },
      fixture.adminHeaders()
    );
    const body = fixture.parseJsonRpcResponse(response);
    const descriptions = new Map<string, string>(
      body.result.tools.map((tool: { name: string; description: string }) => [
        tool.name,
        tool.description,
      ])
    );

    const keyDesc = descriptions.get('plexus_key') ?? '';
    expect(keyDesc).toContain('disable');
    expect(keyDesc).toContain('destructive: "acknowledged"');

    const quotaDesc = descriptions.get('plexus_quota') ?? '';
    expect(quotaDesc).toContain('id as a shorthand for body.key');

    const settingsDesc = descriptions.get('plexus_settings') ?? '';
    for (const category of [
      'all',
      'failover',
      'cooldown',
      'timeout',
      'video',
      'stall',
      'trusted_proxies',
      'vision_fallthrough',
      'background_exploration',
      'exploration',
      'exploration_rate',
    ]) {
      expect(settingsDesc).toContain(category);
    }

    const systemLogsDesc = descriptions.get('plexus_system_logs') ?? '';
    expect(systemLogsDesc).toContain('body: { level }');
    expect(systemLogsDesc).toContain('query: { level }');

    const opsDesc = descriptions.get('plexus_operations') ?? '';
    expect(opsDesc).toContain('query: { full: true }');
    expect(opsDesc).toContain('restore (destructive: "acknowledged")');
    expect(opsDesc).toContain('body: { plexus_backup, ... }');
    expect(opsDesc).toContain('body: { full: true, archive: "<base64>" }');
    expect(opsDesc).toContain('restart (destructive: "acknowledged")');
    expect(opsDesc).toContain('body: { force: true }');
    expect(opsDesc).toContain('clear_cooldowns');
    expect(opsDesc).toContain('query.provider');
    expect(opsDesc).toContain('query.model');
    expect(opsDesc).toContain('reset_logs (destructive: "acknowledged")');
  });
});
