import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  type ClientCapabilities,
  type CreateMessageRequest,
  CreateMessageRequestSchema,
  type CreateMessageResult,
  type ElicitRequest,
  ElicitRequestSchema,
  type ElicitResult,
  ListRootsRequestSchema,
  type ListRootsResult,
  type LoggingMessageNotification,
  LoggingMessageNotificationSchema,
  type Prompt,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  type Tool,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { getMcpSetMemberPrefix, type McpServerSetMember } from '@plexus/shared';

import {
  extractJsonRpcMethod,
  extractToolName,
  fetchUpstreamMcp,
  getEffectiveUpstreamUrl,
  getMcpServerConfig,
} from '../mcp-proxy/mcp-proxy-service';

export interface UpstreamEvents {
  onListChanged(server: string, kind: 'tools' | 'prompts' | 'resources'): void;
  onResourceUpdated(params: { uri: string }): void;
  onLogMessage(params: LoggingMessageNotification['params']): void;
}

/** Routes server-initiated requests from a member back to the downstream client. */
export interface UpstreamForward {
  capabilities: ClientCapabilities;
  createMessage(
    params: CreateMessageRequest['params'],
    signal: AbortSignal
  ): Promise<CreateMessageResult>;
  elicit(params: ElicitRequest['params'], signal: AbortSignal): Promise<ElicitResult>;
  listRoots(signal: AbortSignal): Promise<ListRootsResult>;
}

export interface UpstreamCall {
  server: string;
  method: string;
  jsonrpcMethod: string | null;
  toolName: string | null;
  status: number;
  durationMs: number;
  error: string | null;
}

/**
 * Connects an SDK client to one configured MCP server. Its transport fetch goes through
 * fetchUpstreamMcp, so upstream credentials are applied per request.
 */
export async function connectMcpUpstream(
  serverName: string,
  events?: UpstreamEvents,
  onCall?: (call: UpstreamCall) => void,
  forward?: UpstreamForward
): Promise<Client> {
  const config = getMcpServerConfig(serverName);
  if (!config) throw new Error(`MCP server '${serverName}' not found or disabled`);

  const client = new Client(
    { name: 'plexus-mcp-set', version: '0.1.0' },
    { capabilities: forward?.capabilities ?? {} }
  );
  if (forward?.capabilities.sampling) {
    client.setRequestHandler(CreateMessageRequestSchema, (request, extra) =>
      forward.createMessage(request.params, extra.signal)
    );
  }
  if (forward?.capabilities.elicitation) {
    client.setRequestHandler(ElicitRequestSchema, (request, extra) =>
      forward.elicit(request.params, extra.signal)
    );
  }
  if (forward?.capabilities.roots) {
    client.setRequestHandler(ListRootsRequestSchema, (_request, extra) =>
      forward.listRoots(extra.signal)
    );
  }
  if (events) {
    client.setNotificationHandler(ToolListChangedNotificationSchema, () =>
      events.onListChanged(serverName, 'tools')
    );
    client.setNotificationHandler(PromptListChangedNotificationSchema, () =>
      events.onListChanged(serverName, 'prompts')
    );
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () =>
      events.onListChanged(serverName, 'resources')
    );
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (notification) =>
      events.onResourceUpdated(notification.params)
    );
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) =>
      events.onLogMessage(notification.params)
    );
  }

  await client.connect(
    new StreamableHTTPClientTransport(new URL(getEffectiveUpstreamUrl(config)), {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const started = Date.now();
        const body =
          request.method === 'POST'
            ? await request
                .clone()
                .json()
                .catch(() => undefined)
            : undefined;
        const record = (status: number, error: string | null) =>
          onCall?.({
            server: serverName,
            method: request.method,
            jsonrpcMethod: extractJsonRpcMethod(body),
            toolName: extractToolName(body),
            status,
            durationMs: Date.now() - started,
            error,
          });
        try {
          const response = await fetchUpstreamMcp(serverName, request);
          record(response.status, response.status >= 400 ? `HTTP ${response.status}` : null);
          return response;
        } catch (error) {
          record(502, (error as Error).message);
          throw error;
        }
      },
    })
  );
  return client;
}

async function collectPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

export function listUpstreamTools(client: Client): Promise<Tool[]> {
  return collectPages(async (cursor) => {
    const page = await client.listTools({ cursor });
    return { items: page.tools, nextCursor: page.nextCursor };
  });
}

export function listUpstreamPrompts(client: Client): Promise<Prompt[]> {
  return collectPages(async (cursor) => {
    const page = await client.listPrompts({ cursor });
    return { items: page.prompts, nextCursor: page.nextCursor };
  });
}

export function listUpstreamResources(client: Client) {
  return collectPages(async (cursor) => {
    const page = await client.listResources({ cursor });
    return { items: page.resources, nextCursor: page.nextCursor };
  });
}

export function listUpstreamResourceTemplates(client: Client) {
  return collectPages(async (cursor) => {
    const page = await client.listResourceTemplates({ cursor });
    return { items: page.resourceTemplates, nextCursor: page.nextCursor };
  });
}
/**
 * Exports tools or prompts as `<prefix>_<upstream name>`. The tool allowlist applies only
 * when `applyAllowlist` is set; resources are passed through by URI (see session.ts).
 */
export function exposeMember<T extends { name: string }>(
  member: McpServerSetMember,
  items: T[],
  applyAllowlist: boolean
): { exportedName: string; item: T }[] {
  const allowed = applyAllowlist && member.tools ? new Set(member.tools) : null;
  const prefix = getMcpSetMemberPrefix(member);
  return items
    .filter((item) => !allowed || allowed.has(item.name))
    .map((item) => ({ exportedName: `${prefix}_${item.name}`, item }));
}
