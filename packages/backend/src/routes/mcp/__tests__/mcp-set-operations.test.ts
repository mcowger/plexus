import { describe, expect, test } from 'bun:test';

import type { FastifyInstance } from 'fastify';

import { handleMcpGatewayTool } from '../plexus/operations';
import type { ManagementShimContext, ToolInput } from '../plexus/types';

type InjectCall = { method: string; url: string; payload: unknown };

function createShim(responseBody: unknown = {}): {
  shim: ManagementShimContext;
  calls: InjectCall[];
} {
  const calls: InjectCall[] = [];
  const fastify = {
    inject: async (options: { method: string; url: string; payload?: unknown }) => {
      calls.push({ method: options.method, url: options.url, payload: options.payload });
      return { statusCode: 200, body: JSON.stringify(responseBody) };
    },
  } as unknown as FastifyInstance;
  return { shim: { fastify, headers: {} }, calls };
}

describe('plexus_mcp_gateway set operations', () => {
  test('category set list routes to the mcp-sets collection', async () => {
    const { shim, calls } = createShim({ docs: { enabled: true, members: [] } });
    const response = await handleMcpGatewayTool({ operation: 'list', category: 'set' }, shim);

    expect(response.ok).toBe(true);
    expect(calls).toEqual([{ method: 'GET', url: '/v0/management/mcp-sets', payload: undefined }]);
  });

  test('category set get returns the set with its id', async () => {
    const { shim, calls } = createShim({ name: 'docs', enabled: true, members: [] });
    const response = await handleMcpGatewayTool(
      { operation: 'get', category: 'set', id: 'docs' },
      shim
    );

    expect(calls[0]?.url).toBe('/v0/management/mcp-sets/docs');
    expect(response.data).toEqual({ id: 'docs', enabled: true, members: [] });
  });

  test('category set put sends the body to the set name route', async () => {
    const body = { enabled: true, members: [{ server: 'github', prefix: 'gh' }] };
    const { shim, calls } = createShim({ success: true, name: 'docs' });
    await handleMcpGatewayTool({ operation: 'put', category: 'set', id: 'docs', body }, shim);

    expect(calls).toEqual([{ method: 'PUT', url: '/v0/management/mcp-sets/docs', payload: body }]);
  });

  test('category set delete calls DELETE on the set route', async () => {
    const { shim, calls } = createShim({ success: true });
    await handleMcpGatewayTool({ operation: 'delete', category: 'set', id: 'docs' }, shim);

    expect(calls).toEqual([
      { method: 'DELETE', url: '/v0/management/mcp-sets/docs', payload: undefined },
    ]);
  });

  test('category set tools calls the set preview route', async () => {
    const { shim, calls } = createShim({ tools: [], errors: [], stale_allowlist: [] });
    const response = await handleMcpGatewayTool(
      { operation: 'tools', category: 'set', id: 'docs' },
      shim
    );

    expect(calls[0]?.url).toBe('/v0/management/mcp-sets/docs/tools');
    expect(response.ok).toBe(true);
  });

  test('tools without category calls the server tools route', async () => {
    const { shim, calls } = createShim({ tools: [{ name: 'search' }] });
    await handleMcpGatewayTool({ operation: 'tools', id: 'github' }, shim);

    expect(calls[0]?.url).toBe('/v0/management/mcp-servers/github/tools');
  });

  test('unsupported set operation is rejected', async () => {
    const { shim, calls } = createShim();
    const input: ToolInput = { operation: 'restart', category: 'set', id: 'docs' };

    await expect(handleMcpGatewayTool(input, shim)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
