import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ConfigService } from '../../../services/configuration/config-service';
import { McpUsageStorageService } from '../../../services/mcp-proxy/mcp-usage-storage';
import { getRequestBaseUrl } from '../../../utils/public-origin';
import {
  acceptBearerAdminKey,
  authenticate,
  ManagementAuthError,
  requireAdmin,
} from '../../management/_principal';
import { handleToolCall } from './dispatch';
import { createPlexusMcpRequestContext, handlePlexusMcpHttpRequest } from './http';
import { buildShimHeaders } from './management';
import {
  getToolDescription,
  PLEXUS_LOG_FORMATS,
  PLEXUS_MANAGEMENT_PROMPT,
  TOOL_NAMES,
} from './metadata';
import { toToolResult } from './responses';
import { McpResultStore } from './result-store';
import { type ManagementShimContext, type ToolInput, ToolInputSchema } from './types';

export async function registerPlexusMcpRoutes(
  fastify: FastifyInstance,
  mcpUsageStorage: McpUsageStorageService
) {
  fastify.register(async (plexusMcp) => {
    const resultStore = new McpResultStore();
    const expiryTimer = setInterval(() => resultStore.expire(), 60_000);
    expiryTimer.unref();
    plexusMcp.addHook('onClose', async () => {
      clearInterval(expiryTimer);
      resultStore.clear();
    });

    plexusMcp.setErrorHandler(async (error, _request, reply) => {
      if (error instanceof ManagementAuthError) {
        return reply.code(error.statusCode).send(error.authBody);
      }
      throw error;
    });

    // Reject early when the admin MCP is disabled (before auth, to avoid leaking key validity)
    plexusMcp.addHook('preHandler', (_request, reply, done) => {
      void (async () => {
        try {
          const configService = ConfigService.getInstance();
          const mcpEnabled = await configService.getSetting<boolean>('mcpEnabled', true);
          if (!mcpEnabled) {
            reply.code(418).send({
              error: {
                message: 'Plexus Management MCP is disabled. Enable it on the MCP Servers page.',
                type: 'mcp_disabled',
              },
            });
            return;
          }
        } catch {
          // ConfigService not initialized — default to enabled
        }
        done();
      })().catch(done);
    });

    plexusMcp.get<{ Params: { id: string }; Querystring: { token?: unknown } }>(
      '/mcp/plexus/results/:id',
      (request, reply) => {
        const token = request.query?.token;
        const body =
          typeof token === 'string' ? resultStore.get(request.params.id, token) : undefined;
        reply.header('Cache-Control', 'no-store');
        reply.header('Referrer-Policy', 'no-referrer');
        if (body === undefined)
          return reply.code(404).send({ error: 'Result not found or expired' });
        return reply.type('application/json; charset=utf-8').send(body);
      }
    );

    plexusMcp.register(async (management) => {
      // MCP clients may use a bearer token in place of x-admin-key.
      management.addHook('preHandler', (request, _reply, done) => {
        acceptBearerAdminKey(request);
        done();
      });
      management.addHook('preHandler', authenticate);
      management.addHook('preHandler', requireAdmin);

      management.post('/mcp/plexus', (request, reply) =>
        handlePlexusMcpRequest(request, reply, mcpUsageStorage, resultStore)
      );
      management.get('/mcp/plexus', (request, reply) =>
        handlePlexusMcpRequest(request, reply, mcpUsageStorage, resultStore)
      );
      management.delete('/mcp/plexus', (request, reply) =>
        handlePlexusMcpRequest(request, reply, mcpUsageStorage, resultStore)
      );
    });
  });
}

async function handlePlexusMcpRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  mcpUsageStorage: McpUsageStorageService,
  resultStore: McpResultStore
) {
  const requestContext = createPlexusMcpRequestContext(request);
  const shimContext: ManagementShimContext = {
    fastify: reply.server,
    headers: buildShimHeaders(request),
  };

  // The SDK server owns one active transport at a time. A singleton would need
  // close/reconnect queueing, so stateless per-request servers are simpler and safer.
  const server = createPlexusMcpServer(shimContext, resultStore, getRequestBaseUrl(request));
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    sessionIdGenerator: undefined,
  });

  await server.connect(transport);

  try {
    return await handlePlexusMcpHttpRequest(
      request,
      reply,
      mcpUsageStorage,
      transport,
      requestContext
    );
  } finally {
    await server.close();
  }
}

function createPlexusMcpServer(
  shimContext: ManagementShimContext,
  resultStore: McpResultStore,
  baseUrl: string
) {
  const server = new McpServer(
    {
      name: 'plexus-management',
      version: '0.1.0',
    },
    {
      instructions: PLEXUS_MANAGEMENT_PROMPT,
    }
  );

  server.registerResource(
    'plexus_management_guide',
    'plexus://management/guide',
    {
      title: 'Plexus Management Guide',
      description:
        'How to safely manage Plexus routing, raw provider access, keys, quotas, and operations.',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/markdown',
          text: PLEXUS_MANAGEMENT_PROMPT,
        },
      ],
    })
  );

  server.registerResource(
    'plexus_log_formats',
    'plexus://management/log-formats',
    {
      title: 'Plexus Log Formats',
      description: 'Fields and interpretation of debug traces and inference error logs.',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: PLEXUS_LOG_FORMATS }],
    })
  );

  server.registerPrompt(
    'plexus_management_guide',
    {
      title: 'Plexus Management Guide',
      description:
        'Best practices for providers, raw passthrough, keys, quotas, and operations through MCP.',
    },
    async () => ({
      description: 'Use this guide before changing Plexus routing or privileged raw access.',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: PLEXUS_MANAGEMENT_PROMPT,
          },
        },
      ],
    })
  );

  server.registerTool(
    'plexus_test_route',
    {
      title: 'plexus_test_route',
      description:
        'Preview the selected route and ordered candidates for a configured key name without sending an inference request. Selection is a live snapshot and may change.',
      inputSchema: {
        slug: z.string().min(1).describe('Model alias slug.'),
        keyName: z.string().min(1).describe('Configured Plexus key name, not its secret.'),
        apiType: z.string().optional().describe('API type; defaults to chat.'),
      },
      annotations: { readOnlyHint: true },
    },
    async (input) =>
      toToolResult(
        await handleToolCall(
          'plexus_test_route',
          { operation: 'test_route', body: input },
          shimContext
        ),
        resultStore,
        baseUrl
      )
  );

  for (const toolName of TOOL_NAMES) {
    server.registerTool(
      toolName,
      {
        title: toolName,
        description: getToolDescription(toolName),
        inputSchema: ToolInputSchema,
      },
      async (input) =>
        toToolResult(
          await handleToolCall(toolName, input as ToolInput, shimContext),
          resultStore,
          baseUrl
        )
    );
  }

  return server;
}
