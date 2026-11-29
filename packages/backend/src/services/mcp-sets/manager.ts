import { randomUUID } from 'node:crypto';

import { InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { toWebRequest } from '../../routes/mcp/plexus/http';
import { extractJsonRpcMethod, extractToolName } from '../mcp-proxy/mcp-proxy-service';
import type { McpUsageStorageService } from '../mcp-proxy/mcp-usage-storage';
import { gracefulShutdown } from '../runtime/graceful-shutdown';
import { getMcpSetConfig } from './config';
import { McpSetSession } from './session';

const IDLE_TTL_MS = 30 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

type UsageRecord = Parameters<McpUsageStorageService['saveRequest']>[0];
export type McpSetRequestContext = Pick<UsageRecord, 'api_key' | 'attribution' | 'source_ip'>;

const sessions = new Map<string, McpSetSession>();

const sweeper = setInterval(() => {
  const cutoff = Date.now() - IDLE_TTL_MS;
  for (const [id, session] of sessions) {
    if (session.openStreams === 0 && session.lastUsedAt < cutoff) {
      sessions.delete(id);
      void session.close();
    }
  }
}, SWEEP_INTERVAL_MS);
sweeper.unref();

export async function closeMcpSetSessions(name: string): Promise<void> {
  const closing: Promise<void>[] = [];
  for (const [id, session] of sessions) {
    if (session.setName !== name) continue;
    sessions.delete(id);
    closing.push(session.close());
  }
  await Promise.all(closing);
}

/**
 * Serves `/mcp/<setName>`. A session is bound to the API key that initialized it; a
 * request with another key, or for another set, sees the session as not found.
 */
export async function handleMcpSetRequest(
  setName: string,
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: McpSetRequestContext,
  usage: McpUsageStorageService
): Promise<FastifyReply> {
  const startTime = Date.now();
  const body = request.body;
  const jsonrpcMethod = extractJsonRpcMethod(body);
  const sessionHeader = request.headers['mcp-session-id'];
  const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
  const webRequest = toWebRequest(request);

  let session = sessionId ? sessions.get(sessionId) : undefined;
  if (session && (session.setName !== setName || session.keyName !== ctx.api_key)) {
    session = undefined;
  }

  let active = session;
  let response: Response;
  if (session && sessionId) {
    session.touch();
    response = await session.transport.handleRequest(webRequest, { parsedBody: body });
    if (request.method === 'DELETE') {
      sessions.delete(sessionId);
      await session.close();
    }
  } else if (sessionId) {
    response = jsonRpcError(404, 'Session not found or expired');
  } else if (jsonrpcMethod === 'initialize') {
    const config = getMcpSetConfig(setName);
    if (!config) {
      response = jsonRpcError(404, `MCP set '${setName}' not found or disabled`);
    } else {
      const initialize = InitializeRequestSchema.safeParse(body);
      const clientCapabilities = initialize.success ? initialize.data.params.capabilities : {};
      const opened = await McpSetSession.open(
        setName,
        config,
        ctx.api_key,
        clientCapabilities,
        (call) => {
          const now = Date.now();
          void usage.saveRequest({
            request_id: randomUUID(),
            created_at: new Date(now - call.durationMs).toISOString(),
            start_time: now - call.durationMs,
            duration_ms: call.durationMs,
            server_name: call.server,
            upstream_url: `/mcp/${call.server}`,
            method: call.method as UsageRecord['method'],
            jsonrpc_method: call.jsonrpcMethod,
            tool_name: call.toolName,
            api_key: ctx.api_key,
            attribution: ctx.attribution,
            source_ip: ctx.source_ip,
            response_status: call.status,
            is_streamed: false,
            has_debug: false,
            error_code: call.error ? 'PROXY_ERROR' : null,
            error_message: call.error,
            set_name: setName,
          });
        }
      );
      response = await opened.transport.handleRequest(webRequest, { parsedBody: body });
      active = opened;
      if (opened.id) sessions.set(opened.id, opened);
      else await opened.close();
    }
  } else {
    response = jsonRpcError(400, 'Mcp-Session-Id header is required');
  }

  await usage.saveRequest({
    request_id: randomUUID(),
    created_at: new Date(startTime).toISOString(),
    start_time: startTime,
    duration_ms: Date.now() - startTime,
    server_name: setName,
    upstream_url: `/mcp/${setName}`,
    method: request.method as UsageRecord['method'],
    jsonrpc_method: jsonrpcMethod,
    tool_name: extractToolName(body),
    api_key: ctx.api_key,
    attribution: ctx.attribution,
    source_ip: ctx.source_ip,
    response_status: response.status,
    is_streamed: response.headers.get('content-type')?.includes('text/event-stream') ?? false,
    has_debug: false,
    error_code: response.status >= 400 ? 'MCP_ERROR' : null,
    error_message: null,
    set_name: setName,
  });

  return sendWebResponse(reply, response, active);
}

function jsonRpcError(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

/** Streams the transport response as-is, so SSE notification streams stay open. */
async function sendWebResponse(
  reply: FastifyReply,
  response: Response,
  session: McpSetSession | undefined
): Promise<FastifyReply> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  reply.hijack();
  reply.raw.writeHead(response.status, { ...headers, 'x-accel-buffering': 'no' });
  // Send the head now: a notification stream may stay silent until the first event.
  reply.raw.flushHeaders();
  if (!response.body) {
    reply.raw.end();
    return reply;
  }

  const reader = response.body.getReader();
  const onClose = () => {
    void reader.cancel().catch(() => {});
  };
  reply.raw.on('close', onClose);
  // A GET stream is the open-ended notification channel: end it when draining starts.
  const stopDrainWatch =
    reply.request.method === 'GET' ? gracefulShutdown.onDrain(onClose) : () => {};
  // Open event streams keep a session alive; the sweeper only sees request starts.
  const streaming = response.headers.get('content-type')?.includes('text/event-stream') ?? false;
  if (streaming) session?.streamOpened();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      reply.raw.write(value);
    }
    reply.raw.end();
  } catch (error) {
    reply.raw.destroy(error instanceof Error ? error : undefined);
  } finally {
    stopDrainWatch();
    if (streaming) session?.streamClosed();
  }
  return reply;
}
