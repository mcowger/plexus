import { and, asc, eq } from 'drizzle-orm';

import { getConfig, type McpServerConfig } from '../../config';
import { getDatabase, getSchema } from '../../db/client';
import { decryptField } from '../../utils/encryption';
import { getClientIp } from '../../utils/ip';
import { logger } from '../../utils/logger';
import { ConfigService } from '../configuration/config-service';
import { mcpProcessManager } from '../mcp-local/mcp-process-manager';
import {
  getUpstreamMcpAccessToken,
  markUpstreamMcpTokenRejected,
} from '../mcp-upstream-oauth/oauth';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-api-key']);

const CLIENT_AUTH_HEADERS = new Set(['authorization', 'x-api-key', 'proxy-authorization']);
const OAUTH_PROXY_AUTH_HEADERS: Record<string, true> = {
  cookie: true,
  'x-admin-key': true,
  'x-goog-api-key': true,
};
const OAUTH_PROXY_AUTH_QUERY: Record<string, true> = {
  key: true,
  api_key: true,
  access_token: true,
};
const UPSTREAM_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const RESERVED_SERVER_NAMES = new Set(['plexus']);

const lastMcpKeyIds = new Map<number, number>();

interface McpKey {
  id: number;
  key: string;
}

interface McpServerKeyConfig {
  id: number;
  authScheme: string | null;
  rateLimitCooldownMs: number;
  quotaCooldownMs: number;
}

export function selectMcpKeyRoundRobin(serverId: number, keys: McpKey[]): McpKey | undefined {
  if (keys.length === 0) return undefined;

  const lastKeyId = lastMcpKeyIds.get(serverId);
  const lastIndex = keys.findIndex((key) => key.id === lastKeyId);
  const key = keys[(lastIndex + 1) % keys.length]!;
  lastMcpKeyIds.set(serverId, key.id);
  return key;
}

export function injectMcpKeyAuth(
  headers: Record<string, string>,
  authScheme: string | null,
  key: string | undefined
): Record<string, string> {
  if (!authScheme || !key) return headers;

  const normalizedScheme = authScheme.toLowerCase();
  const headerName = normalizedScheme === 'bearer' ? 'authorization' : normalizedScheme;
  const withoutExistingAuth = Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== headerName)
  );
  return {
    ...withoutExistingAuth,
    [normalizedScheme === 'bearer' ? 'Authorization' : authScheme]:
      normalizedScheme === 'bearer' ? `Bearer ${key}` : key,
  };
}

async function getActiveMcpKeys(serverName: string): Promise<{
  server: McpServerKeyConfig;
  keys: McpKey[];
} | null> {
  const db = getDatabase();
  const schema = getSchema();
  const servers = await db
    .select({
      id: schema.mcpServers.id,
      authScheme: schema.mcpServers.authScheme,
      rateLimitCooldownMs: schema.mcpServers.rateLimitCooldownMs,
      quotaCooldownMs: schema.mcpServers.quotaCooldownMs,
    })
    .from(schema.mcpServers)
    .where(eq(schema.mcpServers.name, serverName))
    .limit(1);
  const server = servers[0];
  if (!server) return null;

  const keys: Array<McpKey & { cooldownUntil: Date | number | null }> = await db
    .select({
      id: schema.mcpKeys.id,
      key: schema.mcpKeys.key,
      cooldownUntil: schema.mcpKeys.cooldownUntil,
    })
    .from(schema.mcpKeys)
    .where(and(eq(schema.mcpKeys.mcpServerId, server.id), eq(schema.mcpKeys.isActive, true)))
    .orderBy(asc(schema.mcpKeys.id));
  const now = Date.now();

  return {
    server,
    keys: keys
      .filter((key) => !key.cooldownUntil || new Date(key.cooldownUntil).getTime() <= now)
      .map(({ id, key }) => ({ id, key: decryptField(key) as string })),
  };
}

async function cooldownMcpKey(keyId: number, cooldownMs: number): Promise<void> {
  const db = getDatabase();
  const schema = getSchema();
  const now = new Date();
  await db
    .update(schema.mcpKeys)
    .set({ cooldownUntil: new Date(now.getTime() + cooldownMs), updatedAt: now })
    .where(eq(schema.mcpKeys.id, keyId));
}

export function getMcpServerConfig(serverName: string): McpServerConfig | null {
  if (RESERVED_SERVER_NAMES.has(serverName)) {
    return null;
  }

  const config = getConfig();
  const mcpServers = config.mcpServers;

  if (!mcpServers) {
    return null;
  }

  const server = mcpServers[serverName];

  if (!server) {
    return null;
  }

  if (server.enabled === false) {
    return null;
  }

  return server;
}

export function validateServerName(name: string): boolean {
  const slugRegex = /^[a-z0-9][a-z0-9-_]{1,62}$/;
  return slugRegex.test(name) && !RESERVED_SERVER_NAMES.has(name);
}

export function getEffectiveUpstreamUrl(serverConfig: McpServerConfig): string {
  if (serverConfig.mode === 'local_http') {
    return mcpProcessManager.getLocalUrl(serverConfig) || '';
  }
  return serverConfig.upstream_url;
}

export function filterHopByHopHeaders(
  headers: Record<string, string | string[] | undefined>
): Record<string, string> {
  const filtered: Record<string, string> = {};

  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();

    if (HOP_BY_HOP_HEADERS.has(lowerKey)) {
      continue;
    }

    if (value !== undefined && value !== null) {
      if (Array.isArray(value)) {
        if (value.length > 0) {
          filtered[key] = value.join(lowerKey === 'cookie' ? '; ' : ', ');
        }
      } else {
        filtered[key] = value;
      }
    }
  }

  return filtered;
}

export function mergeUpstreamHeaders(
  clientHeaders: Record<string, string>,
  staticHeaders?: Record<string, string>
): Record<string, string> {
  const merged: Record<string, string> = { ...clientHeaders };

  if (staticHeaders) {
    for (const [key, value] of Object.entries(staticHeaders)) {
      merged[key] = value;
    }
  }

  return merged;
}

export function redactSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};

  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_HEADERS.has(lowerKey)) {
      redacted[key] = '[REDACTED]';
    } else {
      redacted[key] = value;
    }
  }

  return redacted;
}

export function filterClientAuthHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};

  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (!CLIENT_AUTH_HEADERS.has(lowerKey)) {
      filtered[key] = value;
    } else {
      logger.silly(`Filtering out client auth header: ${key}`);
    }
  }

  return filtered;
}

export function extractJsonRpcMethods(body: unknown): string[] {
  const entries = Array.isArray(body) ? body : [body];
  return entries.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const method = (entry as Record<string, unknown>).method;
    return typeof method === 'string' ? [method] : [];
  });
}

export function extractJsonRpcMethod(body: unknown): string | null {
  return extractJsonRpcMethods(body)[0] ?? null;
}

export function requestsToolsList(body: unknown): boolean {
  let parsed = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return false;
    }
  }
  return extractJsonRpcMethods(parsed).includes('tools/list');
}

// Some upstreams (GitHub's MCP server) advertise a non-positive `ttlMs` on
// tools/list results, which TTL-honoring clients treat as permanently
// invalid and loop on. Clamp it to a one-minute TTL so strict clients retain
// the required field while avoiding the upstream's invalid cache directive.
const MIN_TOOLS_LIST_TTL_MS = 60_000;

export function clampNonPositiveToolsListTtl(payload: unknown): boolean {
  const messages = Array.isArray(payload) ? payload : [payload];
  let changed = false;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const result = (message as { result?: unknown }).result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) continue;
    const resultRecord = result as Record<string, unknown>;
    if (!Array.isArray(resultRecord.tools)) continue;
    if (typeof resultRecord.ttlMs === 'number' && resultRecord.ttlMs <= 0) {
      resultRecord.ttlMs = MIN_TOOLS_LIST_TTL_MS;
      changed = true;
    }
  }
  return changed;
}

export function sanitizeToolsListTtlStream(
  stream: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = '';

  const processLine = (line: string): string => {
    const data = line.startsWith('data: ')
      ? line.slice(6)
      : line.startsWith('data:')
        ? line.slice(5)
        : null;
    if (data === null) return line;
    try {
      const parsed: unknown = JSON.parse(data);
      if (clampNonPositiveToolsListTtl(parsed)) {
        logger.silly('[mcp-proxy] clamped non-positive ttlMs on tools/list result to 60000');
        return `data: ${JSON.stringify(parsed)}`;
      }
    } catch {
      // Not a single-line JSON event (e.g. multi-line data or a comment):
      // leave the line byte-identical.
    }
    return line;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const newlineIndex = pending.indexOf('\n');
        if (newlineIndex >= 0) {
          const line = pending.slice(0, newlineIndex);
          pending = pending.slice(newlineIndex + 1);
          controller.enqueue(encoder.encode(processLine(line) + '\n'));
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          if (pending.length > 0) {
            controller.enqueue(encoder.encode(processLine(pending)));
            pending = '';
          }
          controller.close();
          return;
        }
        if (value) pending += decoder.decode(value, { stream: true });
      }
    },
    async cancel() {
      await reader.cancel();
    },
  });
}

/**
 * Extracts the tool name from a JSON-RPC request body.
 * For `tools/call` requests, the tool name is in `params.name`.
 * Returns null for all other methods.
 */
export function extractToolName(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const rpcBody = body as Record<string, unknown>;

  if (rpcBody.method !== 'tools/call') {
    return null;
  }

  const params = rpcBody.params;
  if (!params || typeof params !== 'object') {
    return null;
  }

  const name = (params as Record<string, unknown>).name;
  return typeof name === 'string' ? name : null;
}

class McpUpstreamError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Sends `request` to a configured MCP server with that server's credentials (OAuth token,
 * or rotated API keys with cooldowns). Client credentials are never forwarded. Failures
 * before the upstream answers throw McpUpstreamError; network errors propagate.
 */
export async function fetchUpstreamMcp(serverName: string, request: Request): Promise<Response> {
  const serverConfig = getMcpServerConfig(serverName);
  if (!serverConfig) {
    throw new McpUpstreamError(404, `MCP server '${serverName}' not found or disabled`);
  }

  if (serverConfig.mode === 'local_http') {
    try {
      await mcpProcessManager.ensureRunning(serverName, serverConfig, async () => {
        const currentServers = await ConfigService.getInstance().getRepository().getAllMcpServers();
        return currentServers[serverName];
      });
    } catch (error) {
      logger.error(`[mcp-proxy:${serverName}] local MCP server failed to start`, error);
      throw new McpUpstreamError(
        502,
        (error as Error).message || 'Local MCP server failed to start'
      );
    }
  }

  const upstreamUrl = getEffectiveUpstreamUrl(serverConfig);
  const isRemote = serverConfig.mode !== 'local_http';
  const usesOAuth = isRemote && serverConfig.oauth !== undefined;
  const staticHeaders = serverConfig.headers || {};

  logger.silly(`Final URL: ${request.url}`);

  const filteredClientHeaders = filterHopByHopHeaders(
    Object.fromEntries(request.headers.entries())
  );
  delete filteredClientHeaders['host'];

  // Downstream credentials authenticate to Plexus, not the upstream server.
  const clientAuthFiltered = filterClientAuthHeaders(filteredClientHeaders);

  const upstreamHeaders = mergeUpstreamHeaders(clientAuthFiltered, staticHeaders);
  if (usesOAuth) {
    for (const name of Object.keys(upstreamHeaders)) {
      const lower = name.toLowerCase();
      if (CLIENT_AUTH_HEADERS.has(lower) || Object.hasOwn(OAUTH_PROXY_AUTH_HEADERS, lower)) {
        delete upstreamHeaders[name];
      }
    }
  }

  const requestBody = await request.text();
  let accessToken: string | null = null;
  if (usesOAuth) {
    try {
      accessToken = await getUpstreamMcpAccessToken(serverName, upstreamUrl);
    } catch {
      throw new McpUpstreamError(502, 'Could not refresh upstream MCP credentials');
    }
    if (!accessToken) {
      throw new McpUpstreamError(502, 'Upstream MCP server needs an admin to connect');
    }
  }
  const keyConfig = isRemote && !usesOAuth ? await getActiveMcpKeys(serverName) : null;
  const keys = keyConfig?.keys ?? [];
  const attempts = Math.max(keys.length, 1);
  let response: Response | undefined;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const key = selectMcpKeyRoundRobin(keyConfig?.server.id ?? 0, keys);
    let requestHeaders = accessToken
      ? { ...upstreamHeaders, Authorization: `Bearer ${accessToken}` }
      : injectMcpKeyAuth(upstreamHeaders, keyConfig?.server.authScheme ?? null, key?.key);

    const hasContentType = Object.keys(requestHeaders).some(
      (k) => k.toLowerCase() === 'content-type'
    );
    if (requestBody && !hasContentType) {
      requestHeaders = { ...requestHeaders, 'content-type': 'application/json' };
    }

    const redactedHeaders = redactSensitiveHeaders(requestHeaders);
    if (keyConfig?.server.authScheme && key) {
      const headerToRedact =
        keyConfig.server.authScheme.toLowerCase() === 'bearer'
          ? 'Authorization'
          : keyConfig.server.authScheme;
      redactedHeaders[headerToRedact] = '[REDACTED]';
    }
    logger.silly(`Upstream headers: ${JSON.stringify(redactedHeaders)}`);
    logger.silly(`Request body: ${requestBody}`);
    logger.silly(`Starting fetch to ${request.url} with method ${request.method}`);
    response = await fetch(request.url, {
      method: request.method,
      headers: requestHeaders,
      body: requestBody || undefined,
      signal: request.signal,
      ...(usesOAuth && { redirect: 'manual' }),
    });

    if ((response.status !== 429 && response.status !== 402) || !key || !keyConfig) break;

    const cooldownMs =
      response.status === 429
        ? keyConfig.server.rateLimitCooldownMs
        : keyConfig.server.quotaCooldownMs;
    await cooldownMcpKey(key.id, cooldownMs);
    if (attempt === attempts - 1) break;
    await response.body?.cancel();
  }

  if (!response) throw new Error('MCP upstream request was not attempted');
  if (accessToken && response.status === 401) {
    await response.body?.cancel();
    await markUpstreamMcpTokenRejected(serverName, accessToken).catch(() => {
      logger.warn(`[mcp-proxy:${serverName}] could not invalidate a rejected upstream token`);
    });
    throw new McpUpstreamError(502, 'Upstream MCP server rejected its OAuth token');
  }
  if (usesOAuth && UPSTREAM_REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new McpUpstreamError(502, 'OAuth upstream MCP server redirected the request');
  }
  return response;
}

export async function proxyMcpRequest(
  serverName: string,
  method: 'POST' | 'GET' | 'DELETE',
  clientHeaders: Record<string, string | string[] | undefined>,
  body?: unknown,
  query?: Record<string, string>
): Promise<{
  status: number;
  headers: Record<string, string>;
  body?: unknown;
  stream?: ReadableStream<Uint8Array>;
  error?: string;
}> {
  const serverConfig = getMcpServerConfig(serverName);

  if (!serverConfig) {
    return {
      status: 404,
      headers: {},
      error: `MCP server '${serverName}' not found or disabled`,
    };
  }

  const upstreamUrl = getEffectiveUpstreamUrl(serverConfig);
  const usesOAuth = serverConfig.mode !== 'local_http' && serverConfig.oauth !== undefined;
  logger.debug('[mcp-proxy:' + serverName + '] proxying ' + method + ' request to ' + upstreamUrl);

  let url = upstreamUrl;
  if (query && Object.keys(query).length > 0) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (!usesOAuth || !Object.hasOwn(OAUTH_PROXY_AUTH_QUERY, name.toLowerCase())) {
        params.append(name, value);
      }
    }
    if (params.size > 0) {
      const separator = upstreamUrl.endsWith('?') ? '' : upstreamUrl.includes('?') ? '&' : '?';
      url = `${upstreamUrl}${separator}${params.toString()}`;
    }
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(clientHeaders)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const requestBody =
    method === 'POST' && body
      ? typeof body === 'string'
        ? body
        : JSON.stringify(body)
      : undefined;
  if (requestBody && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const toolsListRequested = requestsToolsList(body);

  try {
    const response = await fetchUpstreamMcp(
      serverName,
      new Request(url, { method, headers, body: requestBody })
    );
    logger.debug(
      '[mcp-proxy:' + serverName + '] upstream fetch completed with status ' + response.status
    );

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (
        !HOP_BY_HOP_HEADERS.has(key) &&
        (!usesOAuth || key !== 'www-authenticate') &&
        key !== 'content-length' &&
        !(
          key === 'content-encoding' &&
          /^(?:identity\s*,\s*)*(?:gzip|x-gzip|deflate|br|zstd)(?:\s*,\s*identity)*$/i.test(
            value.trim()
          )
        )
      ) {
        responseHeaders[key] = value;
      }
    });

    logger.silly(`Response headers: ${JSON.stringify(responseHeaders)}`);

    const contentType = response.headers.get('content-type');
    logger.silly(`Content-Type: ${contentType}`);

    if (contentType?.toLowerCase().includes('text/event-stream')) {
      logger.debug('[mcp-proxy:' + serverName + '] upstream streaming response detected');
      if (response.body) {
        return {
          status: response.status,
          headers: responseHeaders,
          stream: toolsListRequested ? sanitizeToolsListTtlStream(response.body) : response.body,
        };
      }
    }

    const responseText = await response.text();

    logger.silly(`Response body (raw): ${responseText.substring(0, 500)}`);

    // MCP JSON-RPC payloads are opaque to the gateway. Preserve tool
    // inputSchema objects and their protocol extensions exactly as received,
    // with the sole exception of a non-positive ttlMs on tools/list results
    // (see clampNonPositiveToolsListTtl).
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(responseText);
      if (toolsListRequested && clampNonPositiveToolsListTtl(parsedBody)) {
        logger.silly(
          '[mcp-proxy:' + serverName + '] clamped non-positive ttlMs on tools/list result to 60000'
        );
      }
      logger.silly(`Response body (parsed): ${JSON.stringify(parsedBody).substring(0, 500)}`);
    } catch {
      parsedBody = responseText;
      logger.silly(`Response body (text): ${responseText.substring(0, 500)}`);
    }

    logger.debug(
      '[mcp-proxy:' +
        serverName +
        '] returning buffered upstream response with status ' +
        response.status
    );

    return {
      status: response.status,
      headers: responseHeaders,
      body: parsedBody,
    };
  } catch (error) {
    if (error instanceof McpUpstreamError) {
      return { status: error.status, headers: {}, error: error.message };
    }

    const err = error as Error;
    logger.error(`Error proxying request to ${serverName}:`, err);
    logger.error(`Error name: ${err.name}`);
    logger.error(`Error message: ${err.message}`);
    logger.error(`Error stack: ${err.stack}`);

    if (err.message.includes('ECONNREFUSED') || err.message.includes('connect')) {
      logger.silly(`Connection refused - upstream server not reachable`);
      return {
        status: 502,
        headers: {},
        error: 'Upstream server unreachable',
      };
    }

    if (err.message.includes('timeout') || err.message.includes('ETIMEDOUT')) {
      logger.silly(`Request timed out`);
      return {
        status: 504,
        headers: {},
        error: 'Upstream server timeout',
      };
    }

    if (err.cause) {
      logger.silly(`Error cause: ${JSON.stringify(err.cause)}`);
    }

    return {
      status: 500,
      headers: {},
      error: err.message || 'Unknown error',
    };
  }
}
