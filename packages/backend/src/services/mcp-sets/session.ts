import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  type ClientCapabilities,
  CompleteRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  type Prompt,
  ReadResourceRequestSchema,
  type RequestId,
  type Resource,
  type ResourceTemplate,
  RootsListChangedNotificationSchema,
  type ServerCapabilities,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  type Tool,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  getMcpSetMemberPrefix,
  type McpServerSetConfig,
  type McpServerSetMember,
} from '@plexus/shared';

import { logger } from '../../utils/logger';
import {
  connectMcpUpstream,
  exposeMember,
  listUpstreamPrompts,
  listUpstreamResources,
  listUpstreamResourceTemplates,
  listUpstreamTools,
  type UpstreamCall,
  type UpstreamEvents,
  type UpstreamForward,
} from './upstream';

/** Upstream tools may run long; this matches the direct proxy far better than the SDK's 60s. */
const TOOL_CALL_TIMEOUT_MS = 10 * 60_000;

type Capability = 'tools' | 'prompts' | 'resources';
type CacheKind = 'tools' | 'prompts' | 'resources' | 'resourceTemplates';
type Exposed<T> = { exportedName: string; item: T }[];

/**
 * One downstream MCP session for a set. It holds one upstream client per member, the
 * capabilities those members advertise, and per-member listings. Listings are reloaded
 * only after an upstream list_changed notification.
 */
export class McpSetSession {
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly server: Server;
  /** Downstream session id, assigned by the transport on initialize. */
  id: string | undefined;
  lastUsedAt = Date.now();
  /** Open SSE responses; the idle sweeper keeps a session with any of them alive. */
  openStreams = 0;

  private closed = false;
  /** The downstream request whose handler is running, so member requests ride its stream. */
  private readonly activeRequest = new AsyncLocalStorage<RequestId>();

  private readonly clients = new Map<string, Promise<Client | null>>();
  private readonly listings = new Map<string, Map<CacheKind, Promise<unknown[]>>>();
  private readonly subscriptions = new Set<string>();
  private readonly declared = new Set<string>();

  private readonly forward: UpstreamForward;

  private readonly events: UpstreamEvents = {
    onListChanged: (server, kind) => {
      this.invalidate(server, kind);
      this.notifyListChanged(kind);
    },
    onResourceUpdated: (params) => {
      if (this.subscriptions.has(params.uri)) this.notify(this.server.sendResourceUpdated(params));
    },
    onLogMessage: (params) => this.notify(this.server.sendLoggingMessage(params)),
  };

  private constructor(
    readonly setName: string,
    private readonly config: McpServerSetConfig,
    readonly keyName: string | null,
    clientCapabilities: ClientCapabilities,
    private readonly onCall?: (call: UpstreamCall) => void
  ) {
    this.server = new Server(
      { name: `plexus-set-${setName}`, version: '1.0.0' },
      { capabilities: {}, instructions: config.description }
    );
    const { sampling, elicitation, roots } = clientCapabilities;
    this.forward = {
      capabilities: {
        ...(sampling && { sampling }),
        ...(elicitation && { elicitation }),
        ...(roots && { roots }),
      },
      createMessage: (params, signal) =>
        this.server.createMessage(params, {
          signal,
          relatedRequestId: this.activeRequest.getStore(),
        }),
      elicit: (params, signal) =>
        this.server.elicitInput(params, {
          signal,
          relatedRequestId: this.activeRequest.getStore(),
        }),
      listRoots: (signal) =>
        this.server.listRoots(undefined, {
          signal,
          relatedRequestId: this.activeRequest.getStore(),
        }),
    };
    this.transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        this.id = id;
      },
    });
  }

  /**
   * Connects every member, derives the downstream capability set from what they advertise,
   * and starts the transport. Members that fail to connect are skipped and retried lazily.
   */
  static async open(
    setName: string,
    config: McpServerSetConfig,
    keyName: string | null,
    clientCapabilities: ClientCapabilities,
    onCall?: (call: UpstreamCall) => void
  ): Promise<McpSetSession> {
    const session = new McpSetSession(setName, config, keyName, clientCapabilities, onCall);
    try {
      await Promise.all(config.members.map((member) => session.clientFor(member.server)));
      session.declareCapabilities();
      session.registerHandlers();
      await session.server.connect(session.transport);
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  touch(): void {
    this.lastUsedAt = Date.now();
  }

  streamOpened(): void {
    this.openStreams++;
  }

  streamClosed(): void {
    this.openStreams--;
    this.touch();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.server.close().catch(() => {});
    const clients = [...this.clients.values()];
    this.clients.clear();
    this.listings.clear();
    await Promise.all(clients.map((client) => client.then((c) => c?.close()).catch(() => {})));
  }

  /**
   * Always advertises the full surface so a member that is down at initialize can still
   * contribute once it recovers. Members lacking a capability are skipped per request.
   */
  private declareCapabilities(): void {
    for (const capability of ['tools', 'prompts', 'resources', 'logging']) {
      this.declared.add(capability);
    }
    this.server.registerCapabilities({
      tools: { listChanged: true },
      prompts: { listChanged: true },
      resources: { listChanged: true, subscribe: true },
      logging: {},
      completions: {},
    });
  }

  private registerHandlers(): void {
    this.server.setRequestHandler(CompleteRequestSchema, async ({ params }) => {
      const { ref, argument, context } = params;
      if (ref.type === 'ref/prompt') {
        const owner = await this.findOwner('prompts', ref.name);
        if (!owner) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${ref.name}`);
        return owner.client.complete({
          ref: { ...ref, name: owner.upstreamName },
          argument,
          context,
        });
      }
      const client = await this.templateOwner(ref.uri);
      if (!client)
        throw new McpError(ErrorCode.InvalidParams, `Unknown resource template: ${ref.uri}`);
      return client.complete({ ref, argument, context });
    });

    if (this.forward.capabilities.roots?.listChanged) {
      this.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
        const clients = await Promise.all([...this.clients.values()]);
        await Promise.all(
          clients
            .filter((client): client is Client => client !== null)
            .map((client) => client.sendRootsListChanged().catch(() => undefined))
        );
      });
    }

    if (this.declared.has('tools')) {
      this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: await this.listTools(),
      }));
      this.server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
        const owner = await this.findOwner('tools', params.name);
        if (!owner) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${params.name}`);
        const progressToken = params._meta?.progressToken;
        return this.activeRequest.run(extra.requestId, () =>
          this.guarded(
            owner.server,
            () =>
              owner.client.callTool(
                { name: owner.upstreamName, arguments: params.arguments },
                undefined,
                {
                  signal: extra.signal,
                  timeout: TOOL_CALL_TIMEOUT_MS,
                  resetTimeoutOnProgress: true,
                  ...(progressToken !== undefined && {
                    onprogress: (progress) =>
                      this.notify(
                        this.server.notification(
                          {
                            method: 'notifications/progress',
                            params: { ...progress, progressToken },
                          },
                          { relatedRequestId: extra.requestId }
                        )
                      ),
                  }),
                }
              ),
            extra.signal
          )
        );
      });
    }

    if (this.declared.has('prompts')) {
      this.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
        prompts: await this.listPrompts(),
      }));
      this.server.setRequestHandler(GetPromptRequestSchema, async ({ params }) => {
        const owner = await this.findOwner('prompts', params.name);
        if (!owner) {
          throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${params.name}`);
        }
        return owner.client.getPrompt({ name: owner.upstreamName, arguments: params.arguments });
      });
    }

    if (this.declared.has('resources')) {
      this.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: await this.listResources(),
      }));
      this.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
        resourceTemplates: await this.listResourceTemplates(),
      }));
      this.server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) =>
        this.onResourceOwner(params.uri, (client) => client.readResource({ uri: params.uri }))
      );
      this.server.setRequestHandler(SubscribeRequestSchema, async ({ params }) => {
        await this.onResourceOwner(params.uri, (client) =>
          client.subscribeResource({ uri: params.uri })
        );
        this.subscriptions.add(params.uri);
        return {};
      });
      this.server.setRequestHandler(UnsubscribeRequestSchema, async ({ params }) => {
        this.subscriptions.delete(params.uri);
        await this.onResourceOwner(params.uri, (client) =>
          client.unsubscribeResource({ uri: params.uri })
        ).catch((error) => logger.debug(`[mcp-sets:${this.setName}] unsubscribe: ${error}`));
        return {};
      });
    }

    if (this.declared.has('logging')) {
      this.server.setRequestHandler(SetLevelRequestSchema, async ({ params }) => {
        const clients = await this.loggingClients();
        const results = await Promise.allSettled(
          clients.map((client) => client.setLoggingLevel(params.level))
        );
        for (const result of results) {
          if (result.status === 'rejected') {
            logger.warn(`[mcp-sets:${this.setName}] setLevel failed: ${result.reason}`);
          }
        }
        return {};
      });
    }
  }

  private async listTools(): Promise<Tool[]> {
    return this.withCapability('tools', async (member, client) =>
      (await this.exposedTools(member, client)).map(({ exportedName, item }) => ({
        ...item,
        name: exportedName,
      }))
    );
  }

  private async listPrompts(): Promise<Prompt[]> {
    return this.withCapability('prompts', async (member, client) =>
      (await this.exposedPrompts(member, client)).map(({ exportedName, item }) => ({
        ...item,
        name: exportedName,
      }))
    );
  }

  private listResources(): Promise<Resource[]> {
    return this.withCapability('resources', (member, client) =>
      this.cached(member.server, 'resources', () => listUpstreamResources(client))
    );
  }

  private listResourceTemplates(): Promise<ResourceTemplate[]> {
    return this.withCapability('resources', (member, client) =>
      this.cached(member.server, 'resourceTemplates', () => listUpstreamResourceTemplates(client))
    );
  }

  private exposedTools(member: McpServerSetMember, client: Client): Promise<Exposed<Tool>> {
    return this.cached(member.server, 'tools', () => listUpstreamTools(client)).then((listing) =>
      exposeMember(member, listing, true)
    );
  }

  private exposedPrompts(member: McpServerSetMember, client: Client): Promise<Exposed<Prompt>> {
    return this.cached(member.server, 'prompts', () => listUpstreamPrompts(client)).then(
      (listing) => exposeMember(member, listing, false)
    );
  }

  /**
   * Finds the member that exports `exportedName` (tool or prompt) right now. Allowlist
   * filtering happens here, so hidden tools cannot be called.
   */
  private async findOwner(
    kind: 'tools' | 'prompts',
    exportedName: string
  ): Promise<{ client: Client; server: string; upstreamName: string } | null> {
    for (const member of this.config.members) {
      // Exported names are always `<prefix>_<name>`, so other members cannot own this one.
      if (!exportedName.startsWith(`${getMcpSetMemberPrefix(member)}_`)) continue;
      const client = await this.clientFor(member.server);
      if (!client?.getServerCapabilities()?.[kind]) continue;
      try {
        const exposed =
          kind === 'tools'
            ? await this.exposedTools(member, client)
            : await this.exposedPrompts(member, client);
        const hit = exposed.find((entry) => entry.exportedName === exportedName);
        if (hit) return { client, server: member.server, upstreamName: hit.item.name };
      } catch (error) {
        this.evictOnTransportError(member.server, error);
        logger.warn(
          `[mcp-sets:${this.setName}] ${member.server} ${kind} listing failed: ${(error as Error).message}`
        );
      }
    }
    return null;
  }

  /** Resource URIs are not prefixed. The owner is the member whose listing contains the URI. */
  private async onResourceOwner<T>(
    uri: string,
    action: (client: Client) => Promise<T>
  ): Promise<T> {
    let lastError: unknown = new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
    for (const client of await this.resourceCandidates(uri)) {
      try {
        return await action(client);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  private async resourceCandidates(uri: string): Promise<Client[]> {
    const owners: Client[] = [];
    const others: Client[] = [];
    for (const member of this.config.members) {
      const client = await this.clientFor(member.server);
      if (!client?.getServerCapabilities()?.resources) continue;
      const listing = await this.cached(member.server, 'resources', () =>
        listUpstreamResources(client)
      ).catch(() => []);
      (listing.some((resource) => resource.uri === uri) ? owners : others).push(client);
    }
    return [...owners, ...others];
  }

  private async withCapability<T>(
    capability: Capability,
    fn: (member: McpServerSetMember, client: Client) => Promise<T[]>
  ): Promise<T[]> {
    const results = await Promise.all(
      this.config.members.map(async (member) => {
        const client = await this.clientFor(member.server);
        if (!client?.getServerCapabilities()?.[capability]) return [];
        try {
          return await fn(member, client);
        } catch (error) {
          this.evictOnTransportError(member.server, error);
          logger.warn(
            `[mcp-sets:${this.setName}] ${member.server} ${capability} listing failed: ${(error as Error).message}`
          );
          return [];
        }
      })
    );
    return results.flat();
  }

  private async loggingClients(): Promise<Client[]> {
    const clients = await Promise.all(
      this.config.members.map((member) => this.clientFor(member.server))
    );
    return clients.filter(
      (client): client is Client => client !== null && !!client.getServerCapabilities()?.logging
    );
  }

  /** The member whose resource template list contains `uriTemplate`. */
  private async templateOwner(uriTemplate: string): Promise<Client | null> {
    for (const member of this.config.members) {
      const client = await this.clientFor(member.server);
      if (!client?.getServerCapabilities()?.resources) continue;
      const templates = await this.cached(member.server, 'resourceTemplates', () =>
        listUpstreamResourceTemplates(client)
      ).catch(() => []);
      if (templates.some((template) => template.uriTemplate === uriTemplate)) return client;
    }
    return null;
  }

  private async guarded<T>(
    server: string,
    call: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!signal?.aborted) this.evictOnTransportError(server, error);
      throw error;
    }
  }

  /** A JSON-RPC error comes from a healthy upstream; anything else means its connection is gone. */
  private evictOnTransportError(server: string, error: unknown): void {
    if (!(error instanceof McpError)) this.evict(server);
  }

  /** Drops a member client so the next request reconnects with a fresh upstream session. */
  private evict(server: string): void {
    const entry = this.clients.get(server);
    this.clients.delete(server);
    this.listings.delete(server);
    void entry?.then((client) => client?.close()).catch(() => undefined);
  }

  private clientFor(server: string): Promise<Client | null> {
    if (this.closed) return Promise.resolve(null);
    const existing = this.clients.get(server);
    if (existing) return existing;

    const pending: Promise<Client | null> = connectMcpUpstream(
      server,
      this.events,
      this.onCall,
      this.forward
    ).then(
      (client) => {
        client.onclose = () => {
          // An evicted client closing must not drop its replacement.
          if (this.clients.get(server) !== pending) return;
          this.clients.delete(server);
          this.listings.delete(server);
        };
        return client;
      },
      (error) => {
        this.clients.delete(server);
        logger.warn(
          `[mcp-sets:${this.setName}] member ${server} unavailable: ${(error as Error).message}`
        );
        return null;
      }
    );
    this.clients.set(server, pending);
    return pending;
  }

  /** Caches a successful listing per member. Failed loads are not cached. */
  private cached<T>(server: string, kind: CacheKind, load: () => Promise<T[]>): Promise<T[]> {
    let perServer = this.listings.get(server);
    if (!perServer) {
      perServer = new Map();
      this.listings.set(server, perServer);
    }
    const cache = perServer;
    const existing = cache.get(kind);
    if (existing) return existing as Promise<T[]>;

    const pending = load();
    cache.set(kind, pending);
    pending.catch(() => {
      if (cache.get(kind) === pending) cache.delete(kind);
    });
    return pending;
  }

  private invalidate(server: string, kind: Capability): void {
    const kinds: CacheKind[] = kind === 'resources' ? ['resources', 'resourceTemplates'] : [kind];
    const perServer = this.listings.get(server);
    for (const k of kinds) perServer?.delete(k);
  }

  private notifyListChanged(kind: Capability): void {
    if (!this.declared.has(kind)) return;
    if (kind === 'tools') this.notify(this.server.sendToolListChanged());
    else if (kind === 'prompts') this.notify(this.server.sendPromptListChanged());
    else this.notify(this.server.sendResourceListChanged());
  }

  private notify(promise: Promise<void>): void {
    promise.catch((error) => logger.debug(`[mcp-sets:${this.setName}] notify failed: ${error}`));
  }
}
