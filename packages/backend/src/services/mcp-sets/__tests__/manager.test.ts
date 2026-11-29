import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpServerSetConfig } from '@plexus/shared';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

import { McpUsageStorageService } from '../../mcp-proxy/mcp-usage-storage';
import { closeMcpSetSessions, handleMcpSetRequest } from '../manager';
import {
  configureMcp,
  connectClient,
  type FakeUpstream,
  startFakeUpstream,
  toolNames,
} from './fixtures';

const SET: McpServerSetConfig = {
  enabled: true,
  members: [
    { server: 'alpha', tools: ['search'] },
    { server: 'beta', prefix: 'b' },
  ],
};

const MCP_HEADERS = {
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
};

let alpha: FakeUpstream;
let beta: FakeUpstream;
let app: FastifyInstance;
let baseUrl: string;
let clients: Client[] = [];

/** Serves /mcp/:name through the real handler; the API key comes from `x-test-key`. */
async function startGateway(): Promise<void> {
  app = Fastify();
  const usage = new McpUsageStorageService();
  const serve = (name: string, request: FastifyRequest, reply: FastifyReply) => {
    const key = request.headers['x-test-key'];
    return handleMcpSetRequest(
      name,
      request,
      reply,
      { api_key: typeof key === 'string' ? key : null, attribution: null, source_ip: null },
      usage
    );
  };
  app.post<{ Params: { name: string } }>('/mcp/:name', (request, reply) =>
    serve(request.params.name, request, reply)
  );
  app.get<{ Params: { name: string } }>('/mcp/:name', (request, reply) =>
    serve(request.params.name, request, reply)
  );
  app.delete<{ Params: { name: string } }>('/mcp/:name', (request, reply) =>
    serve(request.params.name, request, reply)
  );
  baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
}

async function connectAs(key: string, setName = 'home') {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${setName}`), {
    requestInit: { headers: { 'x-test-key': key } },
  });
  const client = await connectClient(transport);
  clients.push(client);
  if (!transport.sessionId) throw new Error('downstream initialize returned no session id');
  return { client, sessionId: transport.sessionId };
}

/** Sends a raw JSON-RPC request with an explicit session id and key, bypassing the SDK client. */
function rawRequest(setName: string, key: string, sessionId: string): Promise<Response> {
  return fetch(`${baseUrl}/mcp/${setName}`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, 'x-test-key': key, 'mcp-session-id': sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
  });
}

beforeEach(async () => {
  alpha = startFakeUpstream(['search', 'admin_wipe']);
  beta = startFakeUpstream(['search', 'write']);
  configureMcp({ alpha: alpha.url, beta: beta.url }, { home: SET, work: SET });
  await startGateway();
});

afterEach(async () => {
  for (const client of clients) await client.close().catch(() => {});
  clients = [];
  await closeMcpSetSessions('home');
  await closeMcpSetSessions('work');
  await app.close();
  alpha.stop();
  beta.stop();
});

describe('handleMcpSetRequest', () => {
  it('answers a session only for the API key and set that opened it', async () => {
    const { client, sessionId } = await connectAs('key-a');
    expect(await toolNames(client)).toEqual(['alpha_search', 'b_search', 'b_write']);

    const otherKey = await rawRequest('home', 'key-b', sessionId);
    expect(otherKey.status).toBe(404);

    const otherSet = await rawRequest('work', 'key-a', sessionId);
    expect(otherSet.status).toBe(404);

    const sameKey = await rawRequest('home', 'key-a', sessionId);
    expect(sameKey.status).toBe(200);
  });

  it('writes a usage record with set_name for every upstream call', async () => {
    const saved: Array<{
      server_name: string;
      set_name?: string | null;
      tool_name: string | null;
    }> = [];
    spyOn(McpUsageStorageService.prototype, 'saveRequest').mockImplementation(async (record) => {
      saved.push(record);
    });

    const { client } = await connectAs('key-a');
    await client.callTool({ name: 'alpha_search', arguments: { q: 1 } });

    const upstream = saved.filter(
      (record) => record.server_name === 'alpha' || record.server_name === 'beta'
    );
    expect(upstream.length).toBeGreaterThan(0);
    for (const record of upstream) expect(record.set_name).toBe('home');

    const call = upstream.find((record) => record.tool_name === 'search');
    expect(call?.set_name).toBe('home');

    expect(
      saved.some((record) => record.server_name === 'home' && record.set_name === 'home')
    ).toBe(true);
  });
});
