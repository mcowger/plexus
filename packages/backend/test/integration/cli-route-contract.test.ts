import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import Fastify, { type FastifyInstance } from 'fastify';

import { run, type Runtime } from '../../../cli/src/cli';
import { CLI_RESOURCE_ROUTES } from '../../../cli/src/commands';
import { getConfig, setConfigForTesting } from '../../src/config';
import { registerManagementRoutes } from '../../src/routes/management';
import { ConfigService } from '../../src/services/configuration/config-service';
import type { Dispatcher } from '../../src/services/dispatch/dispatcher';
import { DebugManager } from '../../src/services/observability/debug-manager';
import type { UsageStorageService } from '../../src/services/observability/usage-storage';
import type { ProbeService } from '../../src/services/probes/probe-service';
import type { QuotaEnforcer } from '../../src/services/quota/quota-enforcer';
import { CooldownManager } from '../../src/services/runtime/cooldown-manager';
import { asFetch } from '../test-utils';

const TEST_ADMIN_KEY = 'cli-contract-admin-key';
const originalAdminKey = process.env.ADMIN_KEY;
const originalConfig = structuredClone(getConfig());

function createInMemoryState() {
  const providers = new Map<string, Record<string, unknown>>();
  const aliases = new Map<string, Record<string, unknown>>();
  const keys = new Map<string, Record<string, unknown>>();
  const mcpServers = new Map<string, Record<string, unknown>>();
  const quotas = new Map<string, Record<string, unknown>>();
  const settings = new Map<string, unknown>();

  return {
    providers,
    aliases,
    keys,
    mcpServers,
    quotas,
    settings,
    reset() {
      providers.clear();
      aliases.clear();
      keys.clear();
      mcpServers.clear();
      quotas.clear();
      settings.clear();
    },
  };
}

function createInjectRuntime(fastify: FastifyInstance, isTTY = false) {
  let stdout = '';
  let stderr = '';
  const runtime: Runtime = {
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          headers[key] = value;
        });
      }
      const res = await fastify.inject({
        method: (init?.method ?? 'GET') as any,
        url: `${url.pathname}${url.search}`,
        headers,
        payload: typeof init?.body === 'string' ? init.body : undefined,
      });
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (typeof value === 'string') responseHeaders.set(key, value);
        else if (Array.isArray(value)) responseHeaders.set(key, value.join(', '));
      }
      return new Response(res.body, {
        status: res.statusCode,
        headers: responseHeaders,
      });
    },
    stdin: async () => '',
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    isTTY,
    confirm: async () => false,
  };

  return {
    runtime,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    clear() {
      stdout = '';
      stderr = '';
    },
  };
}

describe('plexus-cli ↔ backend management contract', () => {
  const state = createInMemoryState();
  let fastify: FastifyInstance;
  let registeredRoutes: Set<string>;
  let usageStorage: UsageStorageService;
  let quotaEnforcer: QuotaEnforcer;

  beforeEach(async () => {
    state.reset();
    process.env.ADMIN_KEY = TEST_ADMIN_KEY;
    DebugManager.getInstance().resetForTesting();
    DebugManager.getInstance().setEnabled(false);
    await CooldownManager.getInstance().clearCooldown();

    setConfigForTesting({
      providers: {},
      models: {},
      keys: {},
      failover: {
        enabled: false,
        retryableStatusCodes: [429, 500, 502, 503, 504],
        retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
      },
      quotas: [],
      user_quotas: {},
    } as any);

    spyOn(ConfigService, 'getInstance').mockImplementation((() => ({
      getConfig: () => ({
        providers: Object.fromEntries(state.providers.entries()),
        models: Object.fromEntries(state.aliases.entries()),
        keys: Object.fromEntries(state.keys.entries()),
        user_quotas: Object.fromEntries(state.quotas.entries()),
        mcp_servers: Object.fromEntries(state.mcpServers.entries()),
        failover: {
          enabled: false,
          retryableStatusCodes: [429, 500, 502, 503, 504],
          retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
        },
        quotas: [],
      }),
      getSetting: mock(async (key: string, defaultValue?: unknown) =>
        state.settings.has(key) ? state.settings.get(key) : defaultValue
      ),
      setSetting: mock(async (key: string, value: unknown) => {
        state.settings.set(key, value);
      }),
      getRepository: () => ({
        getAllProviders: mock(async () => Object.fromEntries(state.providers.entries())),
        getProvider: mock(async (slug: string) => state.providers.get(slug) ?? null),
        getAllAliases: mock(async () => Object.fromEntries(state.aliases.entries())),
        getAlias: mock(async (slug: string) => state.aliases.get(slug) ?? null),
        getAllKeys: mock(async () => Object.fromEntries(state.keys.entries())),
        getKey: mock(async (name: string) => state.keys.get(name) ?? null),
        getAllMcpServers: mock(async () => Object.fromEntries(state.mcpServers.entries())),
        getMcpServerDetail: mock(async (name: string) => {
          const server = state.mcpServers.get(name);
          return server ? { name, mode: 'remote_http', ...server } : null;
        }),
        getAllMcpServerSets: mock(async () => ({})),
        getAllUserQuotas: mock(async () => Object.fromEntries(state.quotas.entries())),
        getUserQuota: mock(async (name: string) => state.quotas.get(name) ?? null),
        getFailoverPolicy: mock(async () => ({ enabled: false })),
        getCaptureTraceOnError: mock(async () => false),
        getTrustedProxies: mock(async () => []),
        getCooldownPolicy: mock(async () => ({ initialMinutes: 2 })),
        getBackgroundExplorationConfig: mock(async () => ({ enabled: false })),
        getTimeoutConfig: mock(async () => ({ requestTimeoutMs: 300000 })),
        getStallConfig: mock(async () => ({ enabled: false })),
        getCompactionConfig: mock(async () => ({ enabled: false })),
      }),
      flush: mock(async () => {}),
      saveProvider: mock(async (slug: string, provider: Record<string, unknown>) => {
        state.providers.set(slug, provider);
      }),
      deleteProvider: mock(async (slug: string) => {
        state.providers.delete(slug);
      }),
      saveAlias: mock(async (slug: string, alias: Record<string, unknown>) => {
        state.aliases.set(slug, alias);
      }),
      deleteAlias: mock(async (slug: string) => {
        state.aliases.delete(slug);
      }),
      deleteAllAliases: mock(async () => {
        state.aliases.clear();
      }),
      saveKey: mock(async (name: string, key: Record<string, unknown>) => {
        state.keys.set(name, key);
      }),
      deleteKey: mock(async (name: string) => {
        state.keys.delete(name);
      }),
      disableTimeBoundKey: mock(async (name: string) => state.keys.has(name)),
      saveMcpServer: mock(async (name: string, server: Record<string, unknown>) => {
        state.mcpServers.set(name, server);
      }),
      deleteMcpServer: mock(async (name: string) => {
        state.mcpServers.delete(name);
      }),
      saveUserQuota: mock(async (name: string, quota: Record<string, unknown>) => {
        state.quotas.set(name, quota);
      }),
      deleteUserQuota: mock(async (name: string) => {
        state.quotas.delete(name);
      }),
      reload: mock(async () => {}),
    })) as any);

    usageStorage = {
      getUsage: mock(async (options?: { limit?: number; offset?: number }) => {
        const all = [{ requestId: 'req-1' }, { requestId: 'req-2' }];
        const offset = options?.offset ?? 0;
        const limit = options?.limit ?? all.length;
        return { data: all.slice(offset, offset + limit), total: all.length };
      }),
      getUsageSummary: mock(async () => ({ totalRequests: 2 })),
      getDb: mock(() => ({
        select: mock(() => ({
          from: mock(() => ({
            where: mock(() => ({
              groupBy: mock(() => ({ orderBy: mock(async () => []) })),
            })),
          })),
        })),
      })),
      deleteUsageLog: mock(async () => true),
      getErrors: mock(async () => ({
        data: [{ id: 1, requestId: 'req-err-1', errorMessage: 'boom' }],
        total: 1,
      })),
      getDebugLogs: mock(async () => [
        { requestId: 'req-dbg-1', createdAt: 1000, responseStatus: 200 },
      ]),
      getDebugLog: mock(async (requestId: string) =>
        requestId === 'req-dbg-1' ? { requestId, createdAt: 1000, responseStatus: 200 } : null
      ),
      deleteDebugLog: mock(async () => true),
      deleteAllDebugLogs: mock(async () => true),
    } as unknown as UsageStorageService;

    quotaEnforcer = {
      loadQuotaContext: mock(async () => ({ checks: [] })),
      clearQuota: mock(async () => {}),
      recomputeQuota: mock(async () => ({
        recomputed: true,
        usage: 5,
        windowStartMs: 1700000000000,
      })),
    } as unknown as QuotaEnforcer;

    registeredRoutes = new Set<string>();
    fastify = Fastify();
    fastify.addHook('onRoute', (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) {
        registeredRoutes.add(`${method.toUpperCase()} ${route.url}`);
      }
    });

    await registerManagementRoutes(
      fastify,
      usageStorage,
      {} as Dispatcher,
      {} as ProbeService,
      {} as any,
      {} as any,
      quotaEnforcer
    );
    await fastify.ready();
  });

  afterEach(async () => {
    await fastify.close();
    DebugManager.getInstance().resetForTesting();
    DebugManager.getInstance().setEnabled(false);
    await CooldownManager.getInstance().clearCooldown();
    process.env.ADMIN_KEY = originalAdminKey;
    setConfigForTesting(structuredClone(originalConfig));
  });

  afterAll(() => {
    if (originalAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = originalAdminKey;
  });

  async function execCli(argv: string[]) {
    const io = createInjectRuntime(fastify);
    const code = await run(
      argv,
      { PLEXUS_URL: 'http://plexus.test', PLEXUS_ADMIN_KEY: TEST_ADMIN_KEY },
      io.runtime
    );
    return { code, stdout: io.stdout, stderr: io.stderr };
  }

  it('registers every route and HTTP method declared in CLI_RESOURCE_ROUTES', () => {
    const missing = CLI_RESOURCE_ROUTES.map(
      ({ method, path }) => `${method.toUpperCase()} ${path}`
    ).filter((entry) => !registeredRoutes.has(entry));
    expect(missing).toEqual([]);
  });

  it('executes status end-to-end against real management routes', async () => {
    const res = await execCli(['status', '--json']);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toHaveProperty('config');
    expect(parsed).toHaveProperty('cooldowns');
    expect(parsed.debug).toMatchObject({ enabled: false });
  });

  it('executes providers CRUD, deep-merge update, and fetch-models against real Zod validation', async () => {
    const createRes = await execCli([
      'providers',
      'put',
      'org/wokey',
      '--body',
      JSON.stringify({
        api_base_url: 'https://api.example.com/v1/chat/completions',
        api_key: 'sk-wokey',
        models: { 'model-a': {} },
      }),
    ]);
    expect(createRes.code).toBe(0);

    // Deep-merge update should preserve model-a while adding model-b
    const updateRes = await execCli([
      'providers',
      'update',
      'org/wokey',
      '--body',
      JSON.stringify({ models: { 'model-b': {} } }),
    ]);
    expect(updateRes.code).toBe(0);

    const getRes = await execCli(['providers', 'get', 'org/wokey', '--json']);
    expect(getRes.code).toBe(0);
    expect(Object.keys(JSON.parse(getRes.stdout).models)).toEqual(['model-a', 'model-b']);

    // fetch-models sends { provider: 'org/wokey' } through real fetchModelsSchema validation
    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async () => Response.json({ data: [{ id: 'wokey-1' }] }))
    );
    const modelsRes = await execCli(['providers', 'fetch-models', 'org/wokey', '--json']);
    expect(modelsRes.code).toBe(0);
    expect(JSON.parse(modelsRes.stdout)).toEqual({ data: [{ id: 'wokey-1' }] });

    const delRes = await execCli(['providers', 'delete', 'org/wokey', '-y']);
    expect(delRes.code).toBe(0);
    expect(state.providers.has('org/wokey')).toBe(false);
  });

  it('executes aliases, keys, and quotas commands against real validation schemas', async () => {
    // Aliases
    const putAlias = await execCli([
      'aliases',
      'put',
      'org/fast',
      '--body',
      JSON.stringify({ targets: [{ provider: 'wokey', model: 'm1' }] }),
    ]);
    expect(putAlias.code).toBe(0);

    const listAliases = await execCli(['aliases', 'list', '--json']);
    expect(listAliases.code).toBe(0);
    expect(JSON.parse(listAliases.stdout)).toHaveProperty('org/fast');

    const delAlias = await execCli(['aliases', 'delete', 'org/fast', '-y']);
    expect(delAlias.code).toBe(0);

    // Quotas (create definition first so dev-key can reference it)
    const putQuota = await execCli([
      'quotas',
      'put',
      'daily',
      '--body',
      JSON.stringify({ type: 'daily', limitType: 'requests', limit: 100 }),
    ]);
    expect(putQuota.code).toBe(0);

    // Keys
    const putKey = await execCli([
      'keys',
      'put',
      'dev-key',
      '--body',
      JSON.stringify({ secret: 'sk-dev-123', comment: 'Dev', quotas: ['daily'] }),
    ]);
    expect(putKey.code).toBe(0);

    const updateKey = await execCli([
      'keys',
      'update',
      'dev-key',
      '--body',
      JSON.stringify({ comment: 'Dev Updated' }),
    ]);
    expect(updateKey.code).toBe(0);

    const getKey = await execCli(['keys', 'get', 'dev-key', '--json']);
    expect(getKey.code).toBe(0);
    expect(JSON.parse(getKey.stdout)).toMatchObject({ comment: 'Dev Updated' });

    const disableKey = await execCli(['keys', 'disable', 'dev-key', '-y']);
    expect(disableKey.code).toBe(0);

    const statusQuota = await execCli(['quotas', 'status', 'dev-key', '--json']);
    expect(statusQuota.code).toBe(0);
    expect(JSON.parse(statusQuota.stdout)).toMatchObject({ key: 'dev-key' });

    const clearQuota = await execCli(['quotas', 'clear', 'dev-key', '--quota', 'daily', '-y']);
    expect(clearQuota.code).toBe(0);

    const recomputeQuota = await execCli([
      'quotas',
      'recompute',
      'dev-key',
      '--quota',
      'daily',
      '--json',
    ]);
    expect(recomputeQuota.code).toBe(0);
    expect(JSON.parse(recomputeQuota.stdout)).toMatchObject({
      success: true,
      key: 'dev-key',
      quota: 'daily',
      usage: 5,
    });

    // MCP servers
    const putMcp = await execCli([
      'mcp-servers',
      'put',
      'docs-mcp',
      '--body',
      JSON.stringify({ upstream_url: 'https://mcp.example.com/mcp', enabled: true }),
    ]);
    expect(putMcp.code).toBe(0);

    const updateMcp = await execCli([
      'mcp-servers',
      'update',
      'docs-mcp',
      '--body',
      JSON.stringify({ enabled: false }),
    ]);
    expect(updateMcp.code).toBe(0);

    const getMcp = await execCli(['mcp-servers', 'get', 'docs-mcp', '--json']);
    expect(getMcp.code).toBe(0);
    expect(JSON.parse(getMcp.stdout)).toMatchObject({
      name: 'docs-mcp',
      mode: 'remote_http',
      enabled: false,
    });

    const delMcp = await execCli(['mcp-servers', 'delete', 'docs-mcp', '-y']);
    expect(delMcp.code).toBe(0);
  });

  it('executes usage, errors, debug, logs, cooldowns, and settings round-trips', async () => {
    const usageRes = await execCli(['usage', 'list', '--all', '--limit', '1', '--json']);
    expect(usageRes.code).toBe(0);
    expect(JSON.parse(usageRes.stdout).data).toHaveLength(2);

    const errorsRes = await execCli(['errors', 'list', '--limit', '10', '--json']);
    expect(errorsRes.code).toBe(0);
    expect(JSON.parse(errorsRes.stdout).data[0]).toMatchObject({ requestId: 'req-err-1' });

    expect((await execCli(['debug', 'on'])).code).toBe(0);
    expect(JSON.parse((await execCli(['debug', 'state', '--json'])).stdout).enabled).toBe(true);
    expect((await execCli(['debug', 'off'])).code).toBe(0);
    expect((await execCli(['debug', 'get', 'req-dbg-1', '--json'])).code).toBe(0);

    expect((await execCli(['logs', 'level', 'debug'])).code).toBe(0);
    expect(JSON.parse((await execCli(['logs', 'level', '--json'])).stdout).level).toBe('debug');
    expect((await execCli(['logs', 'level', 'reset', '-y'])).code).toBe(0);
    expect((await execCli(['logs', 'recent', '--limit', '5', '--json'])).code).toBe(0);

    // Cooldowns with slash-containing provider ID
    await CooldownManager.getInstance().markProviderFailure('org/wokey', 'gpt-5', 60_000);
    expect(JSON.parse((await execCli(['cooldowns', 'list', '--json'])).stdout)).toHaveLength(1);
    expect(
      (await execCli(['cooldowns', 'clear', 'org/wokey', '--model', 'gpt-5', '-y'])).code
    ).toBe(0);
    expect(JSON.parse((await execCli(['cooldowns', 'list', '--json'])).stdout)).toHaveLength(0);

    // Settings
    expect((await execCli(['settings', 'get', 'exploration_rate', '--json'])).code).toBe(0);
    const allSettings = await execCli(['settings', 'get', '--json']);
    expect(allSettings.code).toBe(0);
    expect(JSON.parse(allSettings.stdout)).toHaveProperty('failover');
    expect(JSON.parse(allSettings.stdout)).toHaveProperty('exploration');
  });
});
