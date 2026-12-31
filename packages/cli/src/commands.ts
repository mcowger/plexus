import { formatOutput, type Json, type OutputFormat } from './format';
import { paginateAll } from './pagination';

export const RESOURCE_COMMANDS = new Set([
  'status',
  'test-model',
  'test-route',
  'providers',
  'aliases',
  'keys',
  'quotas',
  'usage',
  'errors',
  'debug',
  'logs',
  'cooldowns',
  'mcp-servers',
  'settings',
]);

const SETTINGS_CATEGORIES = {
  failover: '/v0/management/config/failover',
  cooldown: '/v0/management/config/cooldown',
  timeout: '/v0/management/config/timeout',
  stall: '/v0/management/config/stall',
  trusted_proxies: '/v0/management/config/trusted-proxies',
  vision_fallthrough: '/v0/management/config/vision-fallthrough',
  background_exploration: '/v0/management/config/background-exploration',
  exploration: '/v0/management/config/exploration-rate',
} as const;

const EXTRA_SETTINGS_CATEGORIES: Record<string, string> = {
  exploration_rate: '/v0/management/config/exploration-rate',
  compaction: '/v0/management/config/compaction',
  capture_trace_on_error: '/v0/management/config/capture-trace-on-error',
  mcp_enabled: '/v0/management/config/mcp-enabled',
};

/**
 * Every backend route pattern invoked by first-class resource commands.
 * Verified against the real Fastify route table in backend integration tests
 * so route renames/removals cannot silently break the CLI.
 */
export const CLI_RESOURCE_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  // status
  { method: 'GET', path: '/v0/management/config/status' },
  // test-model
  { method: 'POST', path: '/v0/management/test' },
  { method: 'POST', path: '/v0/management/test-route' },
  { method: 'GET', path: '/v0/management/cooldowns' },
  { method: 'GET', path: '/v0/management/debug' },
  // providers
  { method: 'GET', path: '/v0/management/providers' },
  { method: 'GET', path: '/v0/management/providers/*' },
  { method: 'PUT', path: '/v0/management/providers/*' },
  { method: 'PATCH', path: '/v0/management/providers/*' },
  { method: 'DELETE', path: '/v0/management/providers/*' },
  { method: 'POST', path: '/v0/management/providers/fetch-models' },
  // aliases
  { method: 'GET', path: '/v0/management/aliases' },
  { method: 'GET', path: '/v0/management/aliases/*' },
  { method: 'PUT', path: '/v0/management/aliases/*' },
  { method: 'PATCH', path: '/v0/management/aliases/*' },
  { method: 'DELETE', path: '/v0/management/models/*' },
  { method: 'DELETE', path: '/v0/management/models' },
  // keys
  { method: 'GET', path: '/v0/management/keys' },
  { method: 'GET', path: '/v0/management/keys/:name' },
  { method: 'PUT', path: '/v0/management/keys/:name' },
  { method: 'PATCH', path: '/v0/management/keys/:name' },
  { method: 'POST', path: '/v0/management/keys/:name/disable' },
  { method: 'DELETE', path: '/v0/management/keys/:name' },
  // quotas
  { method: 'GET', path: '/v0/management/user-quotas' },
  { method: 'GET', path: '/v0/management/user-quotas/:name' },
  { method: 'PUT', path: '/v0/management/user-quotas/:name' },
  { method: 'PATCH', path: '/v0/management/user-quotas/:name' },
  { method: 'DELETE', path: '/v0/management/user-quotas/:name' },
  { method: 'GET', path: '/v0/management/quota/status/:key' },
  { method: 'POST', path: '/v0/management/quota/clear' },
  { method: 'POST', path: '/v0/management/quota/recompute' },
  // usage & errors
  { method: 'GET', path: '/v0/management/usage' },
  { method: 'GET', path: '/v0/management/usage/summary' },
  { method: 'DELETE', path: '/v0/management/usage/:requestId' },
  { method: 'GET', path: '/v0/management/errors' },
  // debug
  { method: 'PATCH', path: '/v0/management/debug' },
  { method: 'GET', path: '/v0/management/debug/logs' },
  { method: 'GET', path: '/v0/management/debug/logs/:requestId' },
  { method: 'DELETE', path: '/v0/management/debug/logs/:requestId' },
  { method: 'DELETE', path: '/v0/management/debug/logs' },
  // logs
  { method: 'GET', path: '/v0/system/logs/recent' },
  { method: 'GET', path: '/v0/system/logs/stream' },
  { method: 'GET', path: '/v0/management/logging/level' },
  { method: 'PUT', path: '/v0/management/logging/level' },
  { method: 'DELETE', path: '/v0/management/logging/level' },
  // cooldowns
  { method: 'DELETE', path: '/v0/management/cooldowns' },
  { method: 'DELETE', path: '/v0/management/cooldowns/*' },
  // mcp-servers
  { method: 'GET', path: '/v0/management/mcp-servers' },
  { method: 'GET', path: '/v0/management/mcp-servers/:serverName' },
  { method: 'PUT', path: '/v0/management/mcp-servers/:serverName' },
  { method: 'PATCH', path: '/v0/management/mcp-servers/:serverName' },
  { method: 'DELETE', path: '/v0/management/mcp-servers/:serverName' },
  { method: 'GET', path: '/v0/management/mcp-servers/:serverName/status' },
  { method: 'GET', path: '/v0/management/mcp-servers/:serverName/process-logs' },
  { method: 'GET', path: '/v0/management/mcp-servers/:serverName/tools' },
  { method: 'POST', path: '/v0/management/mcp-servers/:serverName/start' },
  { method: 'POST', path: '/v0/management/mcp-servers/:serverName/stop' },
  { method: 'POST', path: '/v0/management/mcp-servers/:serverName/restart' },
  // settings
  ...Object.values(SETTINGS_CATEGORIES).map((path) => ({ method: 'GET', path })),
  ...Object.values(EXTRA_SETTINGS_CATEGORIES).map((path) => ({ method: 'GET', path })),
];

export interface CommandArgs {
  positionals: string[];
  url: string;
  adminKey?: string;
  output?: OutputFormat;
  yes: boolean;
  all: boolean;
  showSecrets: boolean;
  params: Map<string, Json>;
  flags: Map<string, string>;
  body?: string;
  bodyFile?: string;
  merge?: 'deep' | 'replace';
  help: boolean;
  version: boolean;
}

export interface CommandRuntime {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  stdin: () => Promise<string>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
  confirm: (message: string) => Promise<boolean>;
}

export interface CommandContext {
  baseUrl: string;
  args: CommandArgs;
  output: OutputFormat;
  runtime: CommandRuntime;
  createError: (message: string, exitCode?: number) => Error;
  readBody: (required: boolean) => Promise<string | undefined>;
}

export function encodePathPreservingSlashes(value: string): string {
  return value
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function buildHeaders(adminKey: string | undefined, hasBody: boolean): Headers {
  const headers = new Headers();
  if (adminKey) headers.set('x-admin-key', adminKey);
  if (hasBody) headers.set('content-type', 'application/json');
  return headers;
}

function buildQuery(
  params: Map<string, Json>,
  extra?: Record<string, string | undefined>
): URLSearchParams {
  const query = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (value === undefined || value === null) continue;
    query.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined && value !== '') query.set(key, value);
    }
  }
  return query;
}

function appendQuery(path: string, query: URLSearchParams): string {
  return query.size > 0 ? `${path}?${query}` : path;
}

function appendParams(path: string, params: Map<string, Json>): string {
  if (params.size === 0) return path;
  const separatorIndex = path.indexOf('?');
  const base = separatorIndex === -1 ? path : path.slice(0, separatorIndex);
  const query = new URLSearchParams();
  for (const [key, value] of params) {
    if (value !== undefined && value !== null) {
      query.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
  }
  if (separatorIndex !== -1) {
    for (const [key, value] of new URLSearchParams(path.slice(separatorIndex + 1))) {
      query.set(key, value);
    }
  }
  return `${base}${query.size ? `?${query}` : ''}`;
}

const MERGE_COMMANDS: Record<string, true> = {
  'providers:update': true,
  'providers:add-model': true,
  'providers:remove-model': true,
  'aliases:update': true,
  'keys:update': true,
  'quotas:update': true,
  'mcp-servers:update': true,
};

const DEEP_MERGE_COMMANDS: Record<string, true> = {
  'providers:add-model': true,
  'providers:remove-model': true,
};

function mergeSuffix(ctx: CommandContext, resource: string, action: string): string {
  const merge = ctx.args.merge ?? 'deep';
  if (DEEP_MERGE_COMMANDS[`${resource}:${action}`] && merge === 'replace') {
    throw ctx.createError(`'${resource} ${action}' requires deep merge; omit --merge replace`, 2);
  }
  return merge === 'deep' ? '?merge=deep' : '';
}

function requireArg(ctx: CommandContext, value: string | undefined, usage: string): string {
  if (!value) throw ctx.createError(`Missing argument. Usage: ${usage}`, 2);
  return value;
}

async function confirmRisky(ctx: CommandContext, description: string): Promise<void> {
  if (ctx.args.yes) return;
  const approved = await ctx.runtime.confirm(`Run risky ${description}?`);
  if (!approved) throw ctx.createError('Operation cancelled', 2);
}

function formatHttpError(status: number, rawText: string): string {
  const base = `HTTP ${status}: ${rawText}`;
  if (status === 404 || status === 405) {
    return `${base}\nHint: this server may not support this shortcut; run 'plexus-cli api list' to see supported endpoints.`;
  }
  return base;
}

async function requestJson(
  ctx: CommandContext,
  method: string,
  path: string,
  body?: string
): Promise<{ status: number; data: unknown; rawText: string }> {
  const response = await ctx.runtime.fetch(`${ctx.baseUrl}${appendParams(path, ctx.args.params)}`, {
    method,
    headers: buildHeaders(ctx.args.adminKey, body !== undefined),
    body,
  });
  const rawText = await response.text();
  if (!response.ok) {
    throw ctx.createError(formatHttpError(response.status, rawText), 1);
  }
  if (!rawText) return { status: response.status, data: undefined, rawText: '' };
  try {
    return { status: response.status, data: JSON.parse(rawText), rawText };
  } catch {
    return { status: response.status, data: rawText, rawText };
  }
}

async function fetchProviderModels(ctx: CommandContext, slug: string): Promise<unknown> {
  const provider = await requestJson(
    ctx,
    'GET',
    `/v0/management/providers/${encodePathPreservingSlashes(slug)}`
  );
  if (!provider.data || typeof provider.data !== 'object' || Array.isArray(provider.data)) {
    return undefined;
  }
  return (provider.data as Record<string, unknown>).models;
}

function printResult(ctx: CommandContext, result: { data: unknown; rawText: string }): void {
  if (result.rawText === '') return;
  if (typeof result.data === 'string' && result.data === result.rawText) {
    ctx.runtime.stdout(`${result.rawText}\n`);
  } else {
    ctx.runtime.stdout(formatOutput(result.data, ctx.output, ctx.args.showSecrets));
  }
}

async function sendAndPrint(
  ctx: CommandContext,
  method: string,
  path: string,
  body?: string
): Promise<number> {
  const result = await requestJson(ctx, method, path, body);
  printResult(ctx, result);
  return 0;
}

async function fetchPaginated(
  ctx: CommandContext,
  path: string,
  query: URLSearchParams
): Promise<number> {
  let result: unknown;
  if (!ctx.args.all) {
    const response = await requestJson(ctx, 'GET', appendQuery(path, query));
    if (response.rawText === '') return 0;
    result = response.data;
  } else {
    result = await paginateAll({
      initialOffset: Number(query.get('offset') ?? 0),
      initialLimit: query.has('limit') ? Number(query.get('limit')) : undefined,
      createError: ctx.createError,
      fetchPage: async (offset) => {
        const pageQuery = new URLSearchParams(query);
        pageQuery.set('offset', String(offset));
        const { data } = await requestJson(ctx, 'GET', appendQuery(path, pageQuery));
        return data;
      },
    });
  }

  ctx.runtime.stdout(formatOutput(result, ctx.output, ctx.args.showSecrets));
  return 0;
}

function formatLogEvent(raw: string, output: OutputFormat): string {
  if (output === 'json') return `${raw}\n`;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const ts = typeof parsed.timestamp === 'string' ? parsed.timestamp : '';
    const level = typeof parsed.level === 'string' ? parsed.level.toUpperCase() : 'LOG';
    const message = typeof parsed.message === 'string' ? parsed.message : raw;
    return ts ? `[${ts}] ${level}: ${message}\n` : `${level}: ${message}\n`;
  } catch {
    return `${raw}\n`;
  }
}

async function streamLogs(ctx: CommandContext): Promise<number> {
  const headers = buildHeaders(ctx.args.adminKey, false);
  headers.set('accept', 'text/event-stream');
  const response = await ctx.runtime.fetch(`${ctx.baseUrl}/v0/system/logs/stream`, {
    method: 'GET',
    headers,
  });
  if (!response.ok) {
    const text = await response.text();
    throw ctx.createError(formatHttpError(response.status, text), 1);
  }
  if (!response.body) return 0;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        ctx.runtime.stdout(formatLogEvent(payload, ctx.output));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return 0;
}

async function handleStatus(ctx: CommandContext): Promise<number> {
  const [config, cooldowns, debug] = await Promise.all([
    requestJson(ctx, 'GET', '/v0/management/config/status'),
    requestJson(ctx, 'GET', '/v0/management/cooldowns'),
    requestJson(ctx, 'GET', '/v0/management/debug'),
  ]);
  ctx.runtime.stdout(
    formatOutput(
      {
        config: config.data,
        cooldowns: cooldowns.data,
        debug: debug.data,
      },
      ctx.output,
      ctx.args.showSecrets
    )
  );
  return 0;
}

export const TEST_MODEL_API_TYPES = [
  'chat',
  'messages',
  'gemini',
  'responses',
  'embeddings',
  'images',
  'decisions',
  'speech',
  'oauth',
] as const;

async function handleTestModel(ctx: CommandContext, modelSlug?: string): Promise<number> {
  const usage = 'plexus-cli test-model <model_slug> [--provider ID] [--api-type TYPE]';
  const model = requireArg(ctx, modelSlug, usage);
  const extraPositional = ctx.args.positionals[2];
  if (extraPositional !== undefined) {
    throw ctx.createError(`Unexpected argument '${extraPositional}'. Usage: ${usage}`, 2);
  }

  const provider = ctx.args.flags.get('provider')?.trim();
  if (provider !== undefined && !provider) {
    throw ctx.createError('--provider must be a non-empty string', 2);
  }

  const apiType = (ctx.args.flags.get('api-type') ?? 'chat').toLowerCase();
  if (!(TEST_MODEL_API_TYPES as readonly string[]).includes(apiType)) {
    throw ctx.createError(
      `Invalid API type '${apiType}'. Must be one of: ${TEST_MODEL_API_TYPES.join(', ')}`,
      2
    );
  }

  const payload: Record<string, string> = { model, apiType };
  if (provider) payload.provider = provider;

  const result = await requestJson(ctx, 'POST', '/v0/management/test', JSON.stringify(payload));
  printResult(ctx, result);

  if (
    result.data &&
    typeof result.data === 'object' &&
    'success' in result.data &&
    result.data.success === false
  ) {
    return 1;
  }
  return 0;
}

async function handleTestRoute(ctx: CommandContext, slugArg?: string): Promise<number> {
  const usage = 'plexus-cli test-route <slug> --key NAME [--api-type TYPE]';
  const slug = requireArg(ctx, slugArg, usage);
  const extra = ctx.args.positionals[2];
  if (extra !== undefined) {
    throw ctx.createError(`Unexpected argument '${extra}'. Usage: ${usage}`, 2);
  }
  const keyName = ctx.args.flags.get('key');
  if (!keyName?.trim()) throw ctx.createError(`--key requires a key name. Usage: ${usage}`, 2);
  const apiType = ctx.args.flags.get('api-type');
  const payload = { slug, keyName, ...(apiType === undefined ? {} : { apiType }) };
  return sendAndPrint(ctx, 'POST', '/v0/management/test-route', JSON.stringify(payload));
}

async function handleProviders(ctx: CommandContext, action?: string, id?: string): Promise<number> {
  switch (action) {
    case 'list':
      return sendAndPrint(ctx, 'GET', '/v0/management/providers');
    case 'get': {
      const slug = requireArg(ctx, id, 'plexus-cli providers get <id>');
      return sendAndPrint(
        ctx,
        'GET',
        `/v0/management/providers/${encodePathPreservingSlashes(slug)}`
      );
    }
    case 'put':
    case 'create': {
      const slug = requireArg(ctx, id, `plexus-cli providers ${action} <id> --body '{...}'`);
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PUT',
        `/v0/management/providers/${encodePathPreservingSlashes(slug)}`,
        body
      );
    }
    case 'update': {
      const slug = requireArg(ctx, id, "plexus-cli providers update <id> --body '{...}'");
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PATCH',
        `/v0/management/providers/${encodePathPreservingSlashes(slug)}${mergeSuffix(ctx, 'providers', 'update')}`,
        body
      );
    }
    case 'add-model': {
      const slug = requireArg(
        ctx,
        id,
        "plexus-cli providers add-model <id> <model> [--body '{...}']"
      );
      const model = requireArg(
        ctx,
        ctx.args.positionals[3],
        "plexus-cli providers add-model <id> <model> [--body '{...}']"
      );
      const suffix = mergeSuffix(ctx, 'providers', 'add-model');
      const supplied = ctx.args.body !== undefined || ctx.args.bodyFile !== undefined;
      const rawDefinition = supplied ? await ctx.readBody(false) : undefined;
      const definition = rawDefinition ? JSON.parse(rawDefinition) : {};
      if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
        throw ctx.createError('The model definition body must be a JSON object', 2);
      }
      const existingModels = await fetchProviderModels(ctx, slug);
      // Deep merge replaces arrays wholesale, so convert the legacy string[]
      // form to a map first; otherwise adding one model would drop the rest.
      const models: Record<string, unknown> = Array.isArray(existingModels)
        ? Object.fromEntries(
            existingModels
              .filter((entry): entry is string => typeof entry === 'string')
              .map((id) => [id, {}])
          )
        : {};
      models[model] = definition;
      return sendAndPrint(
        ctx,
        'PATCH',
        `/v0/management/providers/${encodePathPreservingSlashes(slug)}${suffix}`,
        JSON.stringify({ models })
      );
    }
    case 'remove-model': {
      const slug = requireArg(ctx, id, 'plexus-cli providers remove-model <id> <model>');
      const model = requireArg(
        ctx,
        ctx.args.positionals[3],
        'plexus-cli providers remove-model <id> <model>'
      );
      const suffix = mergeSuffix(ctx, 'providers', 'remove-model');
      const existingModels = await fetchProviderModels(ctx, slug);
      const models = Array.isArray(existingModels)
        ? existingModels.filter((entry) => entry !== model)
        : { [model]: null };
      return sendAndPrint(
        ctx,
        'PATCH',
        `/v0/management/providers/${encodePathPreservingSlashes(slug)}${suffix}`,
        JSON.stringify({ models })
      );
    }
    case 'delete': {
      const slug = requireArg(ctx, id, 'plexus-cli providers delete <id>');
      await confirmRisky(ctx, `DELETE /v0/management/providers/${slug}`);
      const query = buildQuery(ctx.args.params);
      return sendAndPrint(
        ctx,
        'DELETE',
        appendQuery(`/v0/management/providers/${encodePathPreservingSlashes(slug)}`, query)
      );
    }
    case 'fetch-models': {
      const body = await ctx.readBody(false);
      if (body) {
        return sendAndPrint(ctx, 'POST', '/v0/management/providers/fetch-models', body);
      }
      const slug = requireArg(ctx, id, 'plexus-cli providers fetch-models <id>');
      return sendAndPrint(
        ctx,
        'POST',
        '/v0/management/providers/fetch-models',
        JSON.stringify({ provider: slug })
      );
    }
    default:
      throw ctx.createError(
        'Usage: plexus-cli providers <list|get|put|create|update|add-model|remove-model|delete|fetch-models> [id] [model]',
        2
      );
  }
}

async function handleAliases(ctx: CommandContext, action?: string, id?: string): Promise<number> {
  switch (action) {
    case 'list':
      return sendAndPrint(ctx, 'GET', '/v0/management/aliases');
    case 'get': {
      const slug = requireArg(ctx, id, 'plexus-cli aliases get <id>');
      return sendAndPrint(
        ctx,
        'GET',
        `/v0/management/aliases/${encodePathPreservingSlashes(slug)}`
      );
    }
    case 'put':
    case 'create': {
      const slug = requireArg(ctx, id, `plexus-cli aliases ${action} <id> --body '{...}'`);
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PUT',
        `/v0/management/aliases/${encodePathPreservingSlashes(slug)}`,
        body
      );
    }
    case 'update': {
      const slug = requireArg(ctx, id, "plexus-cli aliases update <id> --body '{...}'");
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PATCH',
        `/v0/management/aliases/${encodePathPreservingSlashes(slug)}${mergeSuffix(ctx, 'aliases', 'update')}`,
        body
      );
    }
    case 'delete': {
      const slug = requireArg(ctx, id, 'plexus-cli aliases delete <id>');
      await confirmRisky(ctx, `DELETE /v0/management/models/${slug}`);
      return sendAndPrint(
        ctx,
        'DELETE',
        `/v0/management/models/${encodePathPreservingSlashes(slug)}`
      );
    }
    case 'delete-all': {
      await confirmRisky(ctx, 'DELETE /v0/management/models (all aliases)');
      return sendAndPrint(ctx, 'DELETE', '/v0/management/models');
    }
    default:
      throw ctx.createError(
        'Usage: plexus-cli aliases <list|get|put|create|update|delete|delete-all> [id]',
        2
      );
  }
}

async function handleKeys(ctx: CommandContext, action?: string, id?: string): Promise<number> {
  switch (action) {
    case 'list':
      return sendAndPrint(ctx, 'GET', '/v0/management/keys');
    case 'get': {
      const name = requireArg(ctx, id, 'plexus-cli keys get <id>');
      return sendAndPrint(ctx, 'GET', `/v0/management/keys/${encodeURIComponent(name)}`);
    }
    case 'put':
    case 'create': {
      const name = requireArg(ctx, id, `plexus-cli keys ${action} <id> --body '{...}'`);
      const body = await ctx.readBody(true);
      return sendAndPrint(ctx, 'PUT', `/v0/management/keys/${encodeURIComponent(name)}`, body);
    }
    case 'update': {
      const name = requireArg(ctx, id, "plexus-cli keys update <id> --body '{...}'");
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PATCH',
        `/v0/management/keys/${encodeURIComponent(name)}${mergeSuffix(ctx, 'keys', 'update')}`,
        body
      );
    }
    case 'disable': {
      const name = requireArg(ctx, id, 'plexus-cli keys disable <id>');
      await confirmRisky(ctx, `POST /v0/management/keys/${name}/disable`);
      return sendAndPrint(ctx, 'POST', `/v0/management/keys/${encodeURIComponent(name)}/disable`);
    }
    case 'delete': {
      const name = requireArg(ctx, id, 'plexus-cli keys delete <id>');
      await confirmRisky(ctx, `DELETE /v0/management/keys/${name}`);
      return sendAndPrint(ctx, 'DELETE', `/v0/management/keys/${encodeURIComponent(name)}`);
    }
    default:
      throw ctx.createError(
        'Usage: plexus-cli keys <list|get|put|create|update|disable|delete> [id]',
        2
      );
  }
}

async function handleQuotas(ctx: CommandContext, action?: string, id?: string): Promise<number> {
  switch (action) {
    case 'list':
      return sendAndPrint(ctx, 'GET', '/v0/management/user-quotas');
    case 'get': {
      const name = requireArg(ctx, id, 'plexus-cli quotas get <id>');
      return sendAndPrint(ctx, 'GET', `/v0/management/user-quotas/${encodeURIComponent(name)}`);
    }
    case 'put':
    case 'create': {
      const name = requireArg(ctx, id, `plexus-cli quotas ${action} <id> --body '{...}'`);
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PUT',
        `/v0/management/user-quotas/${encodeURIComponent(name)}`,
        body
      );
    }
    case 'update': {
      const name = requireArg(ctx, id, "plexus-cli quotas update <id> --body '{...}'");
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PATCH',
        `/v0/management/user-quotas/${encodeURIComponent(name)}${mergeSuffix(ctx, 'quotas', 'update')}`,
        body
      );
    }
    case 'delete': {
      const name = requireArg(ctx, id, 'plexus-cli quotas delete <id>');
      await confirmRisky(ctx, `DELETE /v0/management/user-quotas/${name}`);
      return sendAndPrint(ctx, 'DELETE', `/v0/management/user-quotas/${encodeURIComponent(name)}`);
    }
    case 'status': {
      const key = requireArg(ctx, id, 'plexus-cli quotas status <key>');
      return sendAndPrint(ctx, 'GET', `/v0/management/quota/status/${encodeURIComponent(key)}`);
    }
    case 'clear': {
      const key = requireArg(ctx, id, 'plexus-cli quotas clear <key> [--quota <name>]');
      const quota = ctx.args.flags.get('quota');
      await confirmRisky(
        ctx,
        `POST /v0/management/quota/clear for key '${key}'${quota ? ` (quota '${quota}')` : ''}`
      );
      const payload = quota ? { key, quota } : { key };
      return sendAndPrint(ctx, 'POST', '/v0/management/quota/clear', JSON.stringify(payload));
    }
    case 'recompute': {
      const key = requireArg(ctx, id, 'plexus-cli quotas recompute <key> --quota <name>');
      const quota = ctx.args.flags.get('quota');
      if (!quota) {
        throw ctx.createError(
          'Missing required --quota <name>. Usage: plexus-cli quotas recompute <key> --quota <name>',
          2
        );
      }
      return sendAndPrint(
        ctx,
        'POST',
        '/v0/management/quota/recompute',
        JSON.stringify({ key, quota })
      );
    }
    default:
      throw ctx.createError(
        'Usage: plexus-cli quotas <list|get|put|create|update|delete|status|clear|recompute> [id]',
        2
      );
  }
}

async function handleUsage(ctx: CommandContext, action?: string, id?: string): Promise<number> {
  switch (action) {
    case 'list':
      return fetchPaginated(
        ctx,
        '/v0/management/usage',
        buildQuery(ctx.args.params, {
          limit: ctx.args.flags.get('limit'),
          offset: ctx.args.flags.get('offset'),
          provider: ctx.args.flags.get('provider'),
          incomingModelAlias: ctx.args.flags.get('model'),
          apiKey: ctx.args.flags.get('key'),
        })
      );
    case 'summary':
      return sendAndPrint(
        ctx,
        'GET',
        appendQuery(
          '/v0/management/usage/summary',
          buildQuery(ctx.args.params, {
            provider: ctx.args.flags.get('provider'),
            incomingModelAlias: ctx.args.flags.get('model'),
            apiKey: ctx.args.flags.get('key'),
          })
        )
      );
    case 'delete': {
      const requestId = requireArg(ctx, id, 'plexus-cli usage delete <requestId>');
      await confirmRisky(ctx, `DELETE /v0/management/usage/${requestId}`);
      return sendAndPrint(ctx, 'DELETE', `/v0/management/usage/${encodeURIComponent(requestId)}`);
    }
    default:
      throw ctx.createError('Usage: plexus-cli usage <list|summary|delete> [requestId]', 2);
  }
}

async function handleErrors(ctx: CommandContext, action?: string): Promise<number> {
  if (action !== 'list') {
    throw ctx.createError('Usage: plexus-cli errors list [--limit N] [--offset N] [--all]', 2);
  }
  const query = buildQuery(ctx.args.params, {
    limit: ctx.args.flags.get('limit'),
    offset: ctx.args.flags.get('offset'),
  });
  return fetchPaginated(ctx, '/v0/management/errors', query);
}

async function handleDebug(ctx: CommandContext, action?: string, id?: string): Promise<number> {
  switch (action) {
    case 'state':
      return sendAndPrint(ctx, 'GET', '/v0/management/debug');
    case 'on':
      return sendAndPrint(ctx, 'PATCH', '/v0/management/debug', JSON.stringify({ enabled: true }));
    case 'off':
      return sendAndPrint(ctx, 'PATCH', '/v0/management/debug', JSON.stringify({ enabled: false }));
    case 'update': {
      const body = await ctx.readBody(true);
      return sendAndPrint(ctx, 'PATCH', '/v0/management/debug', body);
    }
    case 'logs': {
      const query = buildQuery(ctx.args.params, {
        limit: ctx.args.flags.get('limit'),
        offset: ctx.args.flags.get('offset'),
      });
      return fetchPaginated(ctx, '/v0/management/debug/logs', query);
    }
    case 'get': {
      const requestId = requireArg(ctx, id, 'plexus-cli debug get <requestId>');
      return sendAndPrint(ctx, 'GET', `/v0/management/debug/logs/${encodeURIComponent(requestId)}`);
    }
    case 'delete': {
      const requestId = requireArg(ctx, id, 'plexus-cli debug delete <requestId>');
      await confirmRisky(ctx, `DELETE /v0/management/debug/logs/${requestId}`);
      return sendAndPrint(
        ctx,
        'DELETE',
        `/v0/management/debug/logs/${encodeURIComponent(requestId)}`
      );
    }
    case 'clear': {
      await confirmRisky(ctx, 'DELETE /v0/management/debug/logs (all debug logs)');
      return sendAndPrint(ctx, 'DELETE', '/v0/management/debug/logs');
    }
    default:
      throw ctx.createError(
        'Usage: plexus-cli debug <state|on|off|update|logs|get|delete|clear> [requestId]',
        2
      );
  }
}

async function handleLogs(ctx: CommandContext, action?: string, arg?: string): Promise<number> {
  switch (action) {
    case 'recent': {
      const query = buildQuery(ctx.args.params, {
        limit: ctx.args.flags.get('limit'),
        offset: ctx.args.flags.get('offset'),
        level: ctx.args.flags.get('level'),
      });
      return fetchPaginated(ctx, '/v0/system/logs/recent', query);
    }
    case 'tail':
      return streamLogs(ctx);
    case 'level': {
      if (!arg) {
        return sendAndPrint(ctx, 'GET', '/v0/management/logging/level');
      }
      if (arg === 'reset') {
        await confirmRisky(ctx, 'DELETE /v0/management/logging/level');
        return sendAndPrint(ctx, 'DELETE', '/v0/management/logging/level');
      }
      return sendAndPrint(
        ctx,
        'PUT',
        '/v0/management/logging/level',
        JSON.stringify({ level: arg })
      );
    }
    default:
      throw ctx.createError('Usage: plexus-cli logs <recent|tail|level> [level|reset]', 2);
  }
}

async function handleCooldowns(ctx: CommandContext, action?: string, id?: string): Promise<number> {
  switch (action) {
    case 'list':
      return sendAndPrint(ctx, 'GET', '/v0/management/cooldowns');
    case 'clear': {
      const provider = id ?? ctx.args.flags.get('provider');
      const model = ctx.args.flags.get('model');
      const target = provider
        ? `DELETE /v0/management/cooldowns/${provider}${model ? `?model=${model}` : ''}`
        : 'DELETE /v0/management/cooldowns (all cooldowns)';
      await confirmRisky(ctx, target);
      if (!provider) {
        return sendAndPrint(ctx, 'DELETE', '/v0/management/cooldowns');
      }
      const query = buildQuery(ctx.args.params, { model });
      return sendAndPrint(
        ctx,
        'DELETE',
        appendQuery(`/v0/management/cooldowns/${encodePathPreservingSlashes(provider)}`, query)
      );
    }
    default:
      throw ctx.createError('Usage: plexus-cli cooldowns <list|clear> [provider] [--model M]', 2);
  }
}

async function handleMcpServers(
  ctx: CommandContext,
  action?: string,
  id?: string
): Promise<number> {
  switch (action) {
    case 'list':
      return sendAndPrint(ctx, 'GET', '/v0/management/mcp-servers');
    case 'get': {
      const name = requireArg(ctx, id, 'plexus-cli mcp-servers get <id>');
      const query = ctx.args.showSecrets ? '?show_secrets=true' : '';
      return sendAndPrint(
        ctx,
        'GET',
        `/v0/management/mcp-servers/${encodeURIComponent(name)}${query}`
      );
    }
    case 'put':
    case 'create': {
      const name = requireArg(ctx, id, `plexus-cli mcp-servers ${action} <id> --body '{...}'`);
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PUT',
        `/v0/management/mcp-servers/${encodeURIComponent(name)}`,
        body
      );
    }
    case 'update': {
      const name = requireArg(ctx, id, "plexus-cli mcp-servers update <id> --body '{...}'");
      const body = await ctx.readBody(true);
      return sendAndPrint(
        ctx,
        'PATCH',
        `/v0/management/mcp-servers/${encodeURIComponent(name)}${mergeSuffix(ctx, 'mcp-servers', 'update')}`,
        body
      );
    }
    case 'delete': {
      const name = requireArg(ctx, id, 'plexus-cli mcp-servers delete <id>');
      await confirmRisky(ctx, `DELETE /v0/management/mcp-servers/${name}`);
      return sendAndPrint(ctx, 'DELETE', `/v0/management/mcp-servers/${encodeURIComponent(name)}`);
    }
    case 'status': {
      const name = requireArg(ctx, id, 'plexus-cli mcp-servers status <id>');
      return sendAndPrint(
        ctx,
        'GET',
        `/v0/management/mcp-servers/${encodeURIComponent(name)}/status`
      );
    }
    case 'logs': {
      const name = requireArg(ctx, id, 'plexus-cli mcp-servers logs <id>');
      return sendAndPrint(
        ctx,
        'GET',
        `/v0/management/mcp-servers/${encodeURIComponent(name)}/process-logs`
      );
    }
    case 'tools': {
      const name = requireArg(ctx, id, 'plexus-cli mcp-servers tools <id>');
      return sendAndPrint(
        ctx,
        'GET',
        `/v0/management/mcp-servers/${encodeURIComponent(name)}/tools`
      );
    }
    case 'start':
    case 'stop':
    case 'restart': {
      const name = requireArg(ctx, id, `plexus-cli mcp-servers ${action} <id>`);
      if (action !== 'start') {
        await confirmRisky(ctx, `POST /v0/management/mcp-servers/${name}/${action}`);
      }
      return sendAndPrint(
        ctx,
        'POST',
        `/v0/management/mcp-servers/${encodeURIComponent(name)}/${action}`
      );
    }
    default:
      throw ctx.createError(
        'Usage: plexus-cli mcp-servers <list|get|put|create|update|delete|status|start|stop|restart|logs|tools> [id]',
        2
      );
  }
}

async function handleSettings(
  ctx: CommandContext,
  action?: string,
  category?: string
): Promise<number> {
  if (action !== 'get') {
    throw ctx.createError('Usage: plexus-cli settings get [category]', 2);
  }
  if (!category || category === 'all') {
    const entries = await Promise.all(
      Object.entries(SETTINGS_CATEGORIES).map(async ([key, path]) => {
        const result = await requestJson(ctx, 'GET', path);
        return [key, result.data] as const;
      })
    );
    ctx.runtime.stdout(formatOutput(Object.fromEntries(entries), ctx.output, ctx.args.showSecrets));
    return 0;
  }

  const route =
    SETTINGS_CATEGORIES[category as keyof typeof SETTINGS_CATEGORIES] ??
    EXTRA_SETTINGS_CATEGORIES[category];
  if (!route) {
    const valid = [
      'all',
      ...Object.keys(SETTINGS_CATEGORIES),
      ...Object.keys(EXTRA_SETTINGS_CATEGORIES),
    ].join(', ');
    throw ctx.createError(`Unknown settings category '${category}'. Valid: ${valid}`, 2);
  }
  return sendAndPrint(ctx, 'GET', route);
}

const ALLOWED_FLAGS_BY_COMMAND: Record<string, readonly string[]> = {
  'test-model': ['provider', 'api-type'],
  'test-route': ['key', 'api-type'],
  'usage:list': ['limit', 'offset', 'provider', 'model', 'key'],
  'usage:summary': ['provider', 'model', 'key'],
  'errors:list': ['limit', 'offset'],
  'debug:logs': ['limit', 'offset'],
  'logs:recent': ['limit', 'offset', 'level'],
  'quotas:clear': ['quota'],
  'quotas:recompute': ['quota'],
  'cooldowns:clear': ['provider', 'model'],
};

function assertAllowedFlags(ctx: CommandContext, resource: string, action?: string): void {
  if (ctx.args.flags.size === 0) return;
  // These commands take a slug as their second positional, not an action.
  let key = resource;
  if (resource !== 'test-model' && resource !== 'test-route' && action)
    key = `${resource}:${action}`;
  const allowed = new Set(ALLOWED_FLAGS_BY_COMMAND[key] ?? []);
  for (const flag of ctx.args.flags.keys()) {
    if (!allowed.has(flag)) {
      const label = action ? `${resource} ${action}` : resource;
      throw ctx.createError(`Option --${flag} is not supported for '${label}'`, 2);
    }
  }
}

const PAGINATED_RESOURCE_COMMANDS: Record<string, true> = {
  'usage:list': true,
  'errors:list': true,
  'debug:logs': true,
  'logs:recent': true,
};

export async function runResourceCommand(ctx: CommandContext): Promise<number> {
  const [resource, action, target] = ctx.args.positionals;
  if (resource) {
    assertAllowedFlags(ctx, resource, action);
    if (ctx.args.all && !PAGINATED_RESOURCE_COMMANDS[`${resource}:${action ?? ''}`]) {
      throw ctx.createError(
        "Option --all is only supported for paginated list commands ('usage list', 'errors list', 'debug logs', 'logs recent') and 'api call'",
        2
      );
    }
    if (ctx.args.merge && !MERGE_COMMANDS[action ? `${resource}:${action}` : resource]) {
      throw ctx.createError(
        `Option --merge is only supported for update commands, not '${resource}${action ? ` ${action}` : ''}'`,
        2
      );
    }
  }
  switch (resource) {
    case 'status':
      return handleStatus(ctx);
    case 'test-model':
      return handleTestModel(ctx, action);
    case 'test-route':
      return handleTestRoute(ctx, action);
    case 'providers':
      return handleProviders(ctx, action, target);
    case 'aliases':
      return handleAliases(ctx, action, target);
    case 'keys':
      return handleKeys(ctx, action, target);
    case 'quotas':
      return handleQuotas(ctx, action, target);
    case 'usage':
      return handleUsage(ctx, action, target);
    case 'errors':
      return handleErrors(ctx, action);
    case 'debug':
      return handleDebug(ctx, action, target);
    case 'logs':
      return handleLogs(ctx, action, target);
    case 'cooldowns':
      return handleCooldowns(ctx, action, target);
    case 'mcp-servers':
      return handleMcpServers(ctx, action, target);
    case 'settings':
      return handleSettings(ctx, action, target);
    default:
      throw ctx.createError(`Unknown command: ${resource}`, 2);
  }
}
