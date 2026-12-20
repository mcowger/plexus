import { randomUUID } from 'node:crypto';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpServerSetConfig } from '@plexus/shared';

import { type PlexusConfig, setConfigForTesting } from '../../../config';
import type { McpSetSession } from '../session';

export interface FakeUpstream {
  url: string;
  /** Handler invocations per upstream tool name. Calls to hidden tools never reach here. */
  hits: Map<string, number>;
  /** Count of standalone GET streams opened by clients (the notification channel). */
  streamsOpened(): number;
  setDown(down: boolean): void;
  addTool(name: string): Promise<void>;
  removeTool(name: string): Promise<void>;
  stop(): void;
}

/**
 * A real MCP server over Streamable HTTP on an ephemeral port. Each initialize gets its own
 * SDK Server and transport, as a stateful MCP server does per client session. While down,
 * every request gets 503, which is how an unreachable member looks to the set session.
 */
export function startFakeUpstream(initialTools: string[]): FakeUpstream {
  const tools = new Set(initialTools);
  const hits = new Map<string, number>();
  const live = new Map<
    string,
    { server: Server; transport: WebStandardStreamableHTTPServerTransport }
  >();
  let down = false;
  let streams = 0;

  const build = (): Server => {
    const server = new Server(
      { name: 'fake-upstream', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } }
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...tools].map((name) => ({ name, inputSchema: { type: 'object' as const } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (!tools.has(params.name)) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${params.name}`);
      }
      hits.set(params.name, (hits.get(params.name) ?? 0) + 1);
      const text = `${params.name}:${JSON.stringify(params.arguments ?? {})}`;
      return { content: [{ type: 'text', text }] };
    });
    return server;
  };

  const handle = async (request: Request): Promise<Response> => {
    if (down) return new Response('upstream unavailable', { status: 503 });
    if (request.method === 'GET') streams++;

    const sessionId = request.headers.get('mcp-session-id');
    if (sessionId) {
      const entry = live.get(sessionId);
      if (!entry) return new Response('unknown session', { status: 404 });
      return entry.transport.handleRequest(request);
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        live.set(id, { server, transport });
      },
    });
    const server = build();
    await server.connect(transport);
    return transport.handleRequest(request);
  };

  const httpServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: handle });

  const notifyToolListChanged = async () => {
    for (const { server } of live.values()) await server.sendToolListChanged();
  };

  return {
    url: `http://127.0.0.1:${httpServer.port}/mcp`,
    hits,
    streamsOpened: () => streams,
    setDown: (value) => {
      down = value;
    },
    addTool: async (name) => {
      tools.add(name);
      await notifyToolListChanged();
    },
    removeTool: async (name) => {
      tools.delete(name);
      await notifyToolListChanged();
    },
    stop: () => {
      void httpServer.stop(true);
    },
  };
}

/** Registers upstream servers by name and the sets that re-export them. */
export function configureMcp(
  servers: Record<string, string>,
  sets: Record<string, McpServerSetConfig>
): void {
  const config: PlexusConfig = {
    providers: {},
    models: {},
    keys: {},
    failover: {
      enabled: false,
      retryableStatusCodes: [429, 500, 502, 503, 504],
      retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
    },
    quotas: [],
    mcpServers: Object.fromEntries(
      Object.entries(servers).map(([name, url]) => [name, { upstream_url: url, enabled: true }])
    ),
    mcpServerSets: sets,
  };
  setConfigForTesting(config);
}

/** A downstream SDK client transport whose requests go straight into the session's transport. */
export function sessionFetch(session: McpSetSession) {
  return (input: string | URL, init?: RequestInit): Promise<Response> =>
    session.transport.handleRequest(new Request(input, init));
}

export async function connectClient(transport: StreamableHTTPClientTransport): Promise<Client> {
  const client = new Client({ name: 'test-downstream', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

export async function toolNames(client: Client): Promise<string[]> {
  const { tools } = await client.listTools();
  return tools.map((tool) => tool.name).sort();
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await Bun.sleep(10);
  }
}
