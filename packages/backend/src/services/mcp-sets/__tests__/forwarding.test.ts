import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  CompleteRequestSchema,
  CreateMessageRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { McpSetSession } from '../session';
import { configureMcp, sessionFetch } from './fixtures';

interface RichUpstream {
  url: string;
  stop(): void;
}

/** Upstream whose `ask` tool reports progress, then asks the client to sample. */
function startRichUpstream(): RichUpstream {
  const live = new Map<string, WebStandardStreamableHTTPServerTransport>();

  const build = (): Server => {
    const server = new Server(
      { name: 'rich', version: '1.0.0' },
      { capabilities: { tools: {}, prompts: {}, completions: {} } }
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'ask', inputSchema: { type: 'object' as const } }],
    }));
    server.setRequestHandler(ListPromptsRequestSchema, async () => ({
      prompts: [{ name: 'greet' }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      const progressToken = params._meta?.progressToken;
      if (progressToken !== undefined) {
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress: 1, total: 2 },
        });
      }
      const answer = await server.createMessage(
        { messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], maxTokens: 10 },
        { relatedRequestId: extra.requestId }
      );
      const text = answer.content.type === 'text' ? answer.content.text : '';
      return { content: [{ type: 'text', text }] };
    });
    server.setRequestHandler(CompleteRequestSchema, async ({ params }) => {
      const name = params.ref.type === 'ref/prompt' ? params.ref.name : '';
      return { completion: { values: [`${name}:${params.argument.value}`] } };
    });
    return server;
  };

  const httpServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const sessionId = request.headers.get('mcp-session-id');
      if (sessionId) {
        const transport = live.get(sessionId);
        return transport
          ? transport.handleRequest(request)
          : new Response('unknown session', { status: 404 });
      }
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          live.set(id, transport);
        },
      });
      await build().connect(transport);
      return transport.handleRequest(request);
    },
  });

  return {
    url: `http://127.0.0.1:${httpServer.port}/mcp`,
    stop: () => {
      void httpServer.stop(true);
    },
  };
}

let upstream: RichUpstream;
let session: McpSetSession | undefined;
let client: Client | undefined;

async function connect(withSampling: boolean, standaloneStream = true): Promise<Client> {
  session = await McpSetSession.open(
    'rich-set',
    { enabled: true, members: [{ server: 'rich' }] },
    'key-a',
    withSampling ? { sampling: {} } : {}
  );
  const downstream = new Client(
    { name: 'test-downstream', version: '1.0.0' },
    { capabilities: withSampling ? { sampling: {} } : {} }
  );
  if (withSampling) {
    downstream.setRequestHandler(CreateMessageRequestSchema, async () => ({
      role: 'assistant',
      content: { type: 'text', text: 'sampled' },
      model: 'test-model',
    }));
  }
  const viaSession = sessionFetch(session);
  await downstream.connect(
    new StreamableHTTPClientTransport(new URL('http://session.local/mcp'), {
      // A client that never opens the GET stream sees 405, as many real clients do.
      fetch: (input, init) =>
        !standaloneStream && init?.method === 'GET'
          ? Promise.resolve(new Response(null, { status: 405 }))
          : viaSession(input, init),
    })
  );
  client = downstream;
  return downstream;
}

beforeEach(() => {
  upstream = startRichUpstream();
  configureMcp(
    { rich: upstream.url },
    { 'rich-set': { enabled: true, members: [{ server: 'rich' }] } }
  );
});

afterEach(async () => {
  await client?.close();
  await session?.close();
  client = undefined;
  session = undefined;
  upstream.stop();
});

describe('McpSetSession forwarding', () => {
  it('routes completion/complete to the prompt owner with the prefix stripped', async () => {
    const downstream = await connect(false);

    const result = await downstream.complete({
      ref: { type: 'ref/prompt', name: 'rich_greet' },
      argument: { name: 'who', value: 'al' },
    });

    expect(result.completion.values).toEqual(['greet:al']);
  });

  it('forwards a member sampling request to the client and its progress back', async () => {
    const downstream = await connect(true);
    const progress: number[] = [];

    const result = await downstream.callTool({ name: 'rich_ask', arguments: {} }, undefined, {
      onprogress: (update) => progress.push(update.progress),
    });

    expect(result.content).toEqual([{ type: 'text', text: 'sampled' }]);
    expect(progress).toEqual([1]);
  });

  it('delivers a member sampling request on the call stream when the client has no GET stream', async () => {
    const downstream = await connect(true, false);

    const result = await downstream.callTool({ name: 'rich_ask', arguments: {} });

    expect(result.content).toEqual([{ type: 'text', text: 'sampled' }]);
  });

  it('does not offer sampling to members when the client did not declare it', async () => {
    const downstream = await connect(false);

    const failed = await downstream.callTool({ name: 'rich_ask', arguments: {} }).then(
      (result) => result.isError === true,
      () => true
    );

    expect(failed).toBe(true);
  });
});
