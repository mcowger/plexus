import { afterEach, beforeEach, describe, expect, it, spyOn, test } from 'bun:test';
import path from 'path';

import Fastify from 'fastify';

import { asFetch } from '../../../../test/test-utils';
import {
  ModelConfigSchema,
  PlexusConfig,
  ProviderConfigSchema,
  setConfigForTesting,
} from '../../../config';
import { ModelMetadataManager } from '../../../services/models/model-metadata-manager';
import { OAuthAuthManager } from '../../../services/oauth/oauth-auth-manager';
import { resetCodexModelDiscoveryForTesting } from '../../../services/providers/provider-model-discovery';
import { registerModelsRoute } from '../models';

const FIXTURES = path.join(__dirname, '../../../utils/__tests__/fixtures');
const openrouterMetadataFixture = path.join(FIXTURES, 'openrouter-metadata-sample.json');
const openrouterPricingFixture = path.join(FIXTURES, 'openrouter-models.json');

afterEach(() => {
  ModelMetadataManager.resetForTesting();
});

// ─── Basic alias listing (backward-compat) ──────────────

describe('GET /v1/models', () => {
  it('lists shared aliases and follows nested targets for the authenticated key', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    const provider = ProviderConfigSchema.parse({
      api_base_url: 'https://example.org',
      api_key: 'upstream',
    });
    const shared = { provider: 'shared', model: 'one' };
    const reserved = { provider: 'reserved', model: 'two' };
    setConfigForTesting({
      keys: {
        dedicated: { secret: 'private', allowedProviders: ['reserved'] },
        other: { secret: 'dedicated' },
      },
      providers: { shared: provider, reserved: { ...provider, allowedKeys: ['dedicated'] } },
      models: {
        standard: ModelConfigSchema.parse({ targets: [shared, reserved] }),
        public: ModelConfigSchema.parse({ targets: [shared] }),
        special: ModelConfigSchema.parse({ targets: [reserved] }),
        nested: ModelConfigSchema.parse({ targets: [{ alias: 'special' }] }),
      },
      failover: { enabled: true, retryableStatusCodes: [], retryableErrors: [] },
      quotas: [],
    });
    const list = async (headers: Record<string, string>, url = '/v1/models') => {
      const result = await fastify.inject({ url, headers });
      expect(result.statusCode).toBe(200);
      return result.json().data.map((model: { id: string }) => model.id);
    };
    try {
      expect(await list({})).toEqual(['standard', 'public']);
      expect(await list({ authorization: 'Bearer private:agent' })).toEqual([
        'standard',
        'special',
        'nested',
      ]);
      expect(await list({ 'x-api-key': 'dedicated' })).toEqual(['standard', 'public']);
      expect(await list({}, '/v1/models?key=dedicated')).toEqual(['standard', 'special', 'nested']);
      expect(await list({ authorization: 'Bearer dedicated' }, '/v1/models?key=dedicated')).toEqual(
        []
      );
    } finally {
      await fastify.close();
    }
  });
  it('filters by bearer secret and key name without widening either scope', async () => {
    const app = Fastify();
    await registerModelsRoute(app);
    setConfigForTesting({
      keys: {
        client: {
          secret: 'sk-client',
          allowedModels: [' fast ', 'nested', 'blocked'],
          excludedModels: ['blocked'],
        },
        'Team A': { secret: 'sk-team', allowedProviders: ['a'], excludedModels: ['fast'] },
        disabled: { secret: 'sk-disabled', disabledAt: 1 },
      },
      providers: { a: {}, b: {} },
      models: {
        fast: { target_groups: [{ targets: [{ provider: 'a', model: 'one' }] }] },
        nested: { target_groups: [{ targets: [{ alias: 'fast' }] }] },
        blocked: { target_groups: [{ targets: [{ provider: 'a', model: 'two' }] }] },
        other: { target_groups: [{ targets: [{ provider: 'b', model: 'three' }] }] },
      },
    } as unknown as PlexusConfig);

    const headers = { authorization: 'Bearer sk-client:editor' };
    const url = '/v1/models?key=Team%20A';
    const ids = (response: { json(): { data: { id: string }[] } }) =>
      response.json().data.map((model) => model.id);
    const catalog = await app.inject('/v1/models');
    const client = await app.inject({
      url: '/v1/models',
      headers: { ...headers, 'if-modified-since': String(catalog.headers['last-modified']) },
    });
    expect(ids(client)).toEqual(['fast', 'nested']);
    expect(ids(await app.inject(url))).toEqual(['nested', 'blocked']);
    expect(ids(await app.inject({ url, headers }))).toEqual(['nested']);
    expect(
      (await app.inject({ url, headers: { authorization: 'Bearer unknown' } })).statusCode
    ).toBe(401);
    for (const name of ['sk-client', 'disabled', 'constructor']) {
      expect((await app.inject(`/v1/models?key=${name}`)).statusCode).toBe(404);
    }
    expect((await app.inject('/v1/models?key=client&key=disabled')).statusCode).toBe(400);
    await app.close();
  });

  it('should return only primary aliases (not additional_aliases)', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    const mockConfig = {
      models: {
        'gpt-4': {
          targets: [],
          additional_aliases: ['gpt-4-alias', 'my-gpt'],
        },
        'claude-3': {
          targets: [],
          // No additional aliases
        },
      },
    } as unknown as PlexusConfig;

    setConfigForTesting(mockConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/models',
    });

    expect(response.statusCode).toBe(200);
    const json = response.json();
    expect(json.object).toBe('list');
    const modelIds = json.data.map((m: any) => m.id);
    expect(modelIds).toContain('gpt-4');
    expect(modelIds).not.toContain('gpt-4-alias');
    expect(modelIds).not.toContain('my-gpt');
    expect(modelIds).toContain('claude-3');
    expect(modelIds.length).toBe(2);
  });

  it('should handle models without additional aliases', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    const mockConfig = {
      models: {
        'simple-model': {
          targets: [],
        },
      },
    } as unknown as PlexusConfig;

    setConfigForTesting(mockConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/models',
    });

    expect(response.statusCode).toBe(200);
    const json = response.json();
    const modelIds = json.data.map((m: any) => m.id);
    expect(modelIds).toEqual(['simple-model']);
  });

  it('should infer preferred APIs from model families while preserving explicit values', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'claude-sonnet-4-5': { targets: [] },
        'gpt-5.2': { targets: [] },
        'gemini-2.5-pro': { targets: [] },
        'gemini-embedding-001': { targets: [], type: 'embeddings' },
        'mistral-large': { targets: [] },
        'gpt-explicit': { targets: [], preferred_api: ['chat_completions'] },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    const models = new Map(response.json().data.map((model: any) => [model.id, model]));

    expect((models.get('claude-sonnet-4-5') as any).preferred_api).toEqual(['messages']);
    expect((models.get('gpt-5.2') as any).preferred_api).toEqual(['responses']);
    expect((models.get('gemini-2.5-pro') as any).preferred_api).toEqual(['gemini']);
    expect((models.get('gemini-embedding-001') as any).preferred_api).toBeUndefined();
    expect((models.get('mistral-large') as any).preferred_api).toEqual(['chat_completions']);
    expect((models.get('gpt-explicit') as any).preferred_api).toEqual(['chat_completions']);
  });

  it('should infer safe metadata defaults for aliases without metadata config', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'plain-model': { targets: [] },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const model = response.json().data[0];
    expect(model.id).toBe('plain-model');
    expect(model.object).toBe('model');
    expect(model.owned_by).toBe('plexus');
    expect(typeof model.created).toBe('number');
    expect(model.name).toBe('Plain Model');
    expect(model.architecture.input_modalities).toEqual(['text']);
    expect(model.architecture.output_modalities).toEqual(['text']);
    expect(model.context_length).toBeUndefined();
    expect(model.pricing).toBeUndefined();
  });

  it('should return only base fields when metadata enrichment is disabled', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'plain-model': { targets: [], metadata: { source: 'disabled' } },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    const model = response.json().data[0];
    expect(model.id).toBe('plain-model');
    expect(model.name).toBeUndefined();
    expect(model.architecture).toBeUndefined();
  });
});

describe('GET /v1/models – service_tiers', () => {
  it('publishes canonical target unions even when metadata enrichment is disabled', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        plus: {
          auto_compat: true,
          api_base_url: { responses: 'https://example.test/v1' },
          pi_ai_quirks: {
            responses: {
              api: 'openai-codex-responses',
              models: {
                custom: {
                  serviceTierMap: { standard: 'default', priority: 'priority', flex: null },
                },
              },
            },
          },
        },
        api: {
          auto_compat: true,
          api_base_url: { messages: 'https://example.test/v1' },
          pi_ai_quirks: {
            messages: {
              api: 'anthropic-messages',
              models: { custom: { serviceTierMap: { priority: 'fast' } } },
            },
          },
        },
        direct: {
          auto_compat: true,
          api_base_url: { responses: 'https://example.test/v1' },
          pi_ai_quirks: {
            responses: {
              api: 'openai-responses',
              models: { custom: { serviceTierMap: { flex: 'flex' } } },
            },
          },
        },
      },
      models: {
        mixed: {
          metadata: { source: 'disabled' },
          target_groups: [
            {
              name: 'main',
              selector: 'in_order',
              targets: [
                { provider: 'plus', model: 'custom' },
                { provider: 'api', model: 'custom' },
                { alias: 'child' },
              ],
            },
          ],
        },
        child: {
          target_groups: [
            {
              name: 'main',
              selector: 'in_order',
              targets: [{ provider: 'direct', model: 'custom' }],
            },
          ],
        },
        unknown: { targets: [] },
      },
    } as unknown as PlexusConfig);
    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    const models = response.json().data;
    expect(models.find((model: any) => model.id === 'mixed').service_tiers).toEqual([
      'standard',
      'flex',
      'priority',
    ]);
    expect(models.find((model: any) => model.id === 'child').service_tiers).toEqual(['flex']);
    expect(models.find((model: any) => model.id === 'unknown')).not.toHaveProperty('service_tiers');
    expect(models.find((model: any) => model.id === 'mixed')).not.toHaveProperty('name');
    const cached = await fastify.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { 'if-none-match': response.headers.etag! },
    });
    expect(cached.statusCode).toBe(304);
    await fastify.close();
  });
});

// ─── Reasoning options from the pi-ai catalog ──────────────

describe('GET /v1/models – account-scoped Codex efforts', () => {
  it('intersects native target choices, follows nested aliases, and shares account discovery', async () => {
    const fastify = Fastify();
    const credentials = spyOn(OAuthAuthManager.getInstance(), 'getApiKey');
    const fetchModels = spyOn(globalThis, 'fetch');
    const token = (account: string) =>
      `header.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: account } })).toString('base64url')}.signature`;
    const workToken = token('work');
    credentials.mockImplementation(async (_provider, account) =>
      account === 'work' ? workToken : token('offline')
    );
    fetchModels.mockImplementation(
      asFetch(async (_url, init) => {
        if (new Headers(init?.headers).get('chatgpt-account-id') !== 'work') {
          return new Response(null, { status: 503 });
        }
        return Response.json({
          models: [
            {
              slug: 'codex-model',
              supported_reasoning_levels: ['none', 'minimal', 'low', 'high', 'special'].map(
                (effort) => ({ effort })
              ),
              supports_reasoning_effort_updates: true,
            },
            {
              slug: 'downlevel-model',
              supported_reasoning_levels: [{ effort: 'high' }],
              supports_reasoning_effort_updates: false,
            },
            {
              slug: 'gpt-6.2-astra',
              supported_reasoning_levels: [],
              supports_reasoning_effort_updates: false,
            },
          ],
        });
      })
    );

    const codex = { provider: 'work', model: 'codex-model' };
    const direct = { provider: 'direct', model: 'actual' };
    const groups = (
      ...targets: { provider?: string; model?: string; alias?: string; enabled?: boolean }[]
    ) => ({
      target_groups: [{ name: 'primary', selector: 'in_order', targets }],
    });

    try {
      resetCodexModelDiscoveryForTesting();
      setConfigForTesting({
        providers: {
          work: {
            api_base_url: 'oauth://openai-codex',
            oauth_provider: 'openai-codex',
            oauth_account: 'work',
          },
          offline: {
            api_base_url: 'oauth://openai-codex',
            oauth_provider: 'openai-codex',
            oauth_account: 'offline',
          },
          disabled: {
            api_base_url: 'oauth://openai-codex',
            oauth_provider: 'openai-codex',
            enabled: false,
          },
          direct: {
            api_base_url: { responses: 'https://example.test/v1' },
            auto_compat: true,
            pi_ai_provider: 'openai',
            models: {
              actual: { pi_ai_model_id: 'gpt-5.6-luna' },
              ineligible: { type: 'decisions' },
            },
            pi_ai_quirks: {
              responses: {
                api: 'openai-responses',
                reasoning: true,
                models: {
                  actual: { thinkingLevelMap: { off: 'none', minimal: 'low', high: 'high' } },
                  disjoint: { thinkingLevelMap: { medium: 'medium' } },
                },
              },
            },
          },
          unmapped: { api_base_url: { responses: 'https://unmapped.example/v1' } },
        },
        models: {
          nested: {
            ...groups(
              codex,
              { ...direct, model: 'ineligible' },
              { ...codex, provider: 'disabled' }
            ),
            additional_aliases: ['nested-copy'],
          },
          mixed: {
            pi_model: { provider: 'anthropic', model_id: 'claude-test' },
            ...groups({ alias: 'nested-copy' }, direct, {
              ...direct,
              model: 'unknown',
              enabled: false,
            }),
          },
          disjoint: groups(codex, { ...direct, model: 'disjoint' }),
          downlevel: groups(codex, { ...codex, model: 'downlevel-model' }),
          unknown: {
            pi_model: { provider: 'openai', model_id: 'gpt-5.6-luna' },
            ...groups(codex, { ...codex, model: 'missing-codex-model' }),
          },
          'unknown-direct': groups(codex, { provider: 'unmapped', model: 'unknown' }),
          unverified: groups(codex, { provider: 'offline', model: 'gpt-6.2-sol' }),
          'bundled-offline': groups({ provider: 'offline', model: 'gpt-6.2-sol' }),
          'bundled-not-listed': groups({ provider: 'work', model: 'gpt-6.2-sol' }),
          'live-empty': {
            pi_model: { provider: 'openai', model_id: 'gpt-5.6-luna' },
            ...groups({ provider: 'work', model: 'gpt-6.2-astra' }),
          },
          'unknown-offline': groups({ provider: 'offline', model: 'missing-codex-model' }),
        },
      } as unknown as PlexusConfig);
      await registerModelsRoute(fastify);
      const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
      expect(response.statusCode).toBe(200);
      const listed = new Map(
        response.json().data.map((model: { id: string }) => [model.id, model])
      );
      expect(listed.get('mixed')).toMatchObject({
        reasoning_options: [{ type: 'effort', values: ['off', 'low', 'high'] }],
        pi_options: { supportsConfigurationUpdate: false },
      });
      expect(listed.get('nested')).toMatchObject({
        reasoning_options: [
          { type: 'effort', values: ['off', 'minimal', 'low', 'high', 'special'] },
        ],
        pi_options: { supportsConfigurationUpdate: true },
      });
      expect(listed.get('downlevel')).toMatchObject({
        reasoning_options: [{ type: 'effort', values: ['high'] }],
        pi_options: { supportsConfigurationUpdate: false },
      });
      expect(listed.has('nested-copy')).toBe(false);
      for (const alias of ['disjoint', 'live-empty']) {
        expect(listed.get(alias)).not.toHaveProperty('reasoning_options');
        expect(listed.get(alias)).toMatchObject({
          pi_options: { supportsConfigurationUpdate: false },
        });
      }
      expect(listed.get('unknown-direct')).toMatchObject({
        reasoning_options: [
          { type: 'effort', values: ['off', 'minimal', 'low', 'high', 'special'] },
        ],
        pi_options: { supportsConfigurationUpdate: false },
      });
      expect(listed.get('unverified')).toMatchObject({
        reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
        pi_options: { supportsConfigurationUpdate: false },
      });
      for (const alias of ['bundled-offline', 'bundled-not-listed']) {
        expect(listed.get(alias)).toMatchObject({
          reasoning_options: [
            { type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
          ],
          reasoning: { supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          pi_options: { supportsConfigurationUpdate: false },
        });
      }
      expect(listed.get('unknown')).toMatchObject({
        reasoning_options: [
          { type: 'effort', values: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
        ],
        pi_options: { supportsConfigurationUpdate: false },
      });
      expect(listed.get('unknown-offline')).not.toHaveProperty('reasoning_options');
      expect(credentials).toHaveBeenCalledTimes(2);
      expect(fetchModels).toHaveBeenCalledTimes(2);
    } finally {
      credentials.mockRestore();
      fetchModels.mockRestore();
      resetCodexModelDiscoveryForTesting();
      await fastify.close();
    }
  });
});

describe('GET /v1/models – reasoning_options', () => {
  it('exposes canonical effort levels for auto-identified reasoning models', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        // Auto-identifies to the pi-ai catalog (openai / gpt-5.6-luna), which
        // is reasoning-capable with a gpt-5.6 thinkingLevelMap.
        'gpt-5.6-luna': { targets: [] },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const model = response.json().data[0];
    expect(model.reasoning_options).toEqual([
      {
        type: 'effort',
        values: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
    ]);
    expect(model.reasoning).toEqual({
      supported_efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('omits reasoning_options when the resolved pi model is not reasoning-capable', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'claude-alias': {
          targets: [],
          pi_model: { provider: 'anthropic', model_id: 'claude-test' },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    const model = response.json().data[0];
    expect(model.pi_model).toBe('claude-test');
    expect(model.reasoning_options).toBeUndefined();
    expect(model).not.toHaveProperty('reasoning');
  });

  it('omits reasoning_options when no pi model can be resolved', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'plain-model': { targets: [] },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    const model = response.json().data[0];
    expect(model.reasoning_options).toBeUndefined();
  });
});

describe('GET /v1/models – inline compatibility metadata', () => {
  it('uses exact target model quirks without fabricating pi-ai identities', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        proxy: {
          api_base_url: { chat: 'https://example.test/v1', responses: 'https://example.test/v1' },
          api_key: 'sk-test',
          pi_ai_quirks: {
            chat: {
              api: 'openai-completions',
              reasoning: true,
              thinkingLevelMap: { off: 'none', high: 'high' },
              compat: { supportsTemperature: false },
              models: {
                'upstream/special': {
                  reasoning: false,
                  compat: { maxTokensField: 'max_completion_tokens' },
                },
              },
            },
            responses: { api: 'openai-responses', maxTokens: 128 },
          },
        },
      },
      models: {
        'gpt-5.6-luna': {
          preferred_api: ['chat_completions'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'proxy', model: 'upstream/special' }],
            },
          ],
        },
        'custom-reasoning': {
          preferred_api: ['chat_completions'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'proxy', model: 'upstream/other' }],
            },
          ],
        },
        'ambiguous-api': {
          preferred_api: ['chat_completions', 'responses'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'proxy', model: 'upstream/other' }],
            },
          ],
        },
        'explicit-link': {
          pi_model: { provider: 'anthropic', model_id: 'claude-test' },
          preferred_api: ['chat_completions'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'proxy', model: 'upstream/other' }],
            },
          ],
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    const listed = new Map(response.json().data.map((model: { id: string }) => [model.id, model]));
    expect(listed.get('gpt-5.6-luna')).toMatchObject({
      pi_options: { supportsTemperature: false, maxTokensField: 'max_completion_tokens' },
    });
    expect(listed.get('gpt-5.6-luna')).not.toHaveProperty('pi_provider');
    expect(listed.get('gpt-5.6-luna')).not.toHaveProperty('pi_model');
    expect(listed.get('gpt-5.6-luna')).not.toHaveProperty('reasoning_options');
    expect(listed.get('custom-reasoning')).toMatchObject({
      reasoning_options: [{ type: 'effort', values: ['off', 'high'] }],
      pi_options: { supportsTemperature: false },
    });
    expect(listed.get('custom-reasoning')).not.toHaveProperty('pi_provider');
    expect(listed.get('ambiguous-api')).not.toHaveProperty('pi_options');
    expect(listed.get('ambiguous-api')).not.toHaveProperty('reasoning_options');
    expect(listed.get('explicit-link')).toMatchObject({
      pi_provider: 'anthropic',
      pi_model: 'claude-test',
    });
    await fastify.close();
  });

  it('overlays quirks onto a resolvable builtin instead of skipping it', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        'builtin-proxy': {
          api_base_url: { responses: 'https://example.test/v1' },
          api_key: 'sk-test',
          pi_ai_provider: 'openai',
          pi_ai_quirks: {
            responses: {
              api: 'openai-responses',
              compat: { supportsTemperature: false },
            },
          },
        },
      },
      models: {
        'builtin-overlay': {
          preferred_api: ['responses'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'builtin-proxy', model: 'gpt-5.6-luna' }],
            },
          ],
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    const model = response.json().data[0];
    // The builtin is still resolved and advertised...
    expect(model).toMatchObject({
      pi_provider: 'openai',
      pi_model: 'gpt-5.6-luna',
      reasoning_options: [
        { type: 'effort', values: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
      ],
    });
    // ...with the target's quirks overlaid onto its compat.
    expect(model.pi_options).toMatchObject({ supportsTemperature: false });
    await fastify.close();
  });

  it('overlays quirks when an explicit pi_model link is configured, stripping the Plexus-only tier format', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        'explicit-proxy': {
          api_base_url: { responses: 'https://example.test/v1' },
          api_key: 'sk-test',
          pi_ai_provider: 'openai',
          pi_ai_quirks: {
            responses: {
              api: 'openai-responses',
              compat: { supportsTemperature: false, serviceTierFormat: 'service-tier' },
            },
          },
        },
      },
      models: {
        'explicit-overlay': {
          pi_model: { provider: 'openai', model_id: 'gpt-5.6-luna' },
          preferred_api: ['responses'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'explicit-proxy', model: 'gpt-5.6-luna' }],
            },
          ],
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    const model = response.json().data[0];
    expect(model).toMatchObject({ pi_provider: 'openai', pi_model: 'gpt-5.6-luna' });
    // The explicit link is overlaid with the target's quirks...
    expect(model.pi_options).toMatchObject({ supportsTemperature: false });
    // ...but `serviceTierFormat` is a dispatch hint, not a client-facing option.
    expect(model.pi_options).not.toHaveProperty('serviceTierFormat');
    await fastify.close();
  });

  it('advertises OMP history compat flags from inline quirks without a pi-ai provider', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        remote: {
          api_base_url: { chat: 'https://example.test/v1' },
          api_key: 'sk-test',
          pi_ai_quirks: {
            chat: {
              api: 'openai-completions',
              reasoning: true,
              compat: {
                replayReasoningContent: true,
                qwenPreserveThinking: true,
                requiresAssistantContentForToolCalls: false,
                allowsSyntheticReasoningContentForToolCalls: false,
                syntheticReasoningContentFallback: '',
                requiresReasoningContentForToolCalls: true,
                requiresReasoningContentForAllAssistantTurns: true,
                filterReasoningHistory: false,
                reasoningContentField: 'reasoning_content',
              },
            },
          },
        },
      },
      models: {
        'remote-reasoner': {
          preferred_api: ['chat_completions'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'remote', model: 'qwen-remote' }],
            },
          ],
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    expect(response.json().data[0].pi_options).toMatchObject({
      replayReasoningContent: true,
      qwenPreserveThinking: true,
      requiresAssistantContentForToolCalls: false,
      allowsSyntheticReasoningContentForToolCalls: false,
      syntheticReasoningContentFallback: '',
      requiresReasoningContentForToolCalls: true,
      requiresReasoningContentForAllAssistantTurns: true,
      filterReasoningHistory: false,
      reasoningContentField: 'reasoning_content',
    });
    await fastify.close();
  });

  it('advertises quirks from the first enabled target when multiple targets are enabled', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        strata: {
          api_base_url: { chat: 'https://example.test/v1' },
          api_key: 'sk-test',
          pi_ai_quirks: {
            chat: {
              api: 'openai-completions',
              compat: { replayReasoningContent: true, qwenPreserveThinking: true },
            },
          },
        },
        fallback: {
          api_base_url: { chat: 'https://example.test/v1' },
          api_key: 'sk-test',
        },
      },
      models: {
        'multi-target-reasoner': {
          preferred_api: ['chat_completions'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [
                { provider: 'strata', model: 'qwen-remote' },
                { provider: 'fallback', model: 'qwen-fallback' },
              ],
            },
          ],
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    expect(response.json().data[0].pi_options).toMatchObject({
      replayReasoningContent: true,
      qwenPreserveThinking: true,
    });
    await fastify.close();
  });

  it('suppresses compat for a dynamic selector with multiple enabled targets', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        primary: {
          api_base_url: { chat: 'https://example.test/v1' },
          api_key: 'sk-test',
          pi_ai_quirks: {
            chat: {
              api: 'openai-completions',
              compat: { replayReasoningContent: true },
            },
          },
        },
        secondary: {
          api_base_url: { chat: 'https://example.test/v1' },
          api_key: 'sk-test',
        },
      },
      models: {
        'random-reasoner': {
          preferred_api: ['chat_completions'],
          target_groups: [
            {
              name: 'primary',
              selector: 'random',
              targets: [
                { provider: 'primary', model: 'qwen-remote' },
                { provider: 'secondary', model: 'qwen-other' },
              ],
            },
          ],
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    // A dynamic selector picks among the targets at request time, so the first
    // declared target's quirks are not a reliable advertisement source.
    expect(response.json().data[0]).not.toHaveProperty('pi_options');
    await fastify.close();
  });

  it('suppresses compat when the first serving group holds only an alias ref', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        nested: {
          api_base_url: { chat: 'https://example.test/v1' },
          api_key: 'sk-test',
        },
        quirksProvider: {
          api_base_url: { chat: 'https://example.test/v1' },
          api_key: 'sk-test',
          pi_ai_quirks: {
            chat: {
              api: 'openai-completions',
              compat: { replayReasoningContent: true },
            },
          },
        },
      },
      models: {
        'nested-reasoner': {
          preferred_api: ['chat_completions'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ alias: 'nested-child' }],
            },
            {
              name: 'fallback',
              selector: 'in_order',
              targets: [{ provider: 'quirksProvider', model: 'qwen-remote' }],
            },
          ],
        },
        'nested-child': {
          preferred_api: ['chat_completions'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'nested', model: 'qwen-nested' }],
            },
          ],
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    const listed = new Map(response.json().data.map((model: { id: string }) => [model.id, model]));
    // The first serving group expands to the nested alias, whose quirks are not
    // resolvable from the parent; the fallback group's quirks must not leak.
    expect(listed.get('nested-reasoner')).not.toHaveProperty('pi_options');
    await fastify.close();
  });

  it('selects the quirks block matching the resolved builtin when preferred APIs are ambiguous', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      providers: {
        'multi-proxy': {
          api_base_url: {
            chat: 'https://example.test/v1',
            responses: 'https://example.test/v1',
          },
          api_key: 'sk-test',
          pi_ai_provider: 'openai',
          pi_ai_quirks: {
            chat: {
              api: 'openai-completions',
              compat: { maxTokensField: 'max_completion_tokens' },
            },
            responses: {
              api: 'openai-responses',
              compat: { supportsTemperature: false },
            },
          },
        },
      },
      models: {
        'multi-api': {
          pi_model: { provider: 'openai', model_id: 'gpt-5.6-luna' },
          preferred_api: ['chat_completions', 'responses'],
          target_groups: [
            {
              name: 'primary',
              selector: 'in_order',
              targets: [{ provider: 'multi-proxy', model: 'gpt-5.6-luna' }],
            },
          ],
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    const model = response.json().data[0];
    // The builtin is an openai-responses model, so the `responses` quirks block
    // wins over the arbitrary first preferred API (`chat_completions`).
    expect(model.pi_options).toMatchObject({ supportsTemperature: false });
    expect(model.pi_options).not.toHaveProperty('maxTokensField');
    await fastify.close();
  });
});

// ─── Vision fallthrough modality injection ──────────────

describe('GET /v1/models – vision fallthrough modalities', () => {
  it('should add image to input_modalities when use_image_fallthrough is true without metadata', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      vision_fallthrough: { descriptor_model: 'test-descriptor', descriptor_provider: 'openai' },
      models: {
        'vf-model': { targets: [], use_image_fallthrough: true },
        'no-vf-model': { targets: [] },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const data = response.json().data;
    const vfModel = data.find((m: any) => m.id === 'vf-model');
    const noVfModel = data.find((m: any) => m.id === 'no-vf-model');

    expect(vfModel.architecture.input_modalities).toEqual(['text', 'image']);
    expect(vfModel.architecture.output_modalities).toEqual(['text']);
    expect(noVfModel.architecture.input_modalities).toEqual(['text']);
    expect(noVfModel.architecture.output_modalities).toEqual(['text']);
  });

  it('should not add image when vision_fallthrough is not configured globally', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'vf-model': { targets: [], use_image_fallthrough: true },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const model = response.json().data[0];
    expect(model.architecture.input_modalities).toEqual(['text']);
    expect(model.architecture.output_modalities).toEqual(['text']);
  });

  it('should inject image into existing modalities when metadata is present', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      vision_fallthrough: { descriptor_model: 'test-descriptor', descriptor_provider: 'openai' },
      models: {
        'text-only-model': {
          targets: [],
          use_image_fallthrough: true,
          metadata: {
            source: 'custom',
            overrides: {
              name: 'Text Only Model',
              architecture: {
                input_modalities: ['text'],
                output_modalities: ['text'],
              },
            },
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const model = response.json().data[0];
    expect(model.architecture.input_modalities).toContain('image');
    expect(model.architecture.input_modalities).toContain('text');
    expect(model.architecture.output_modalities).toEqual(['text']);
  });

  it('should not duplicate image if already in input_modalities', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      vision_fallthrough: { descriptor_model: 'test-descriptor', descriptor_provider: 'openai' },
      models: {
        'vision-model': {
          targets: [],
          use_image_fallthrough: true,
          metadata: {
            source: 'custom',
            overrides: {
              name: 'Vision Model',
              architecture: {
                input_modalities: ['text', 'image'],
                output_modalities: ['text'],
              },
            },
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const model = response.json().data[0];
    const imageCount = model.architecture.input_modalities.filter(
      (m: string) => m === 'image'
    ).length;
    expect(imageCount).toBe(1);
  });
});

// ─── Metadata enrichment ───────────────────────────────────

describe('GET /v1/models – with metadata', () => {
  it('should include enriched fields when metadata is configured and source is loaded', async () => {
    // Pre-load the openrouter metadata
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'claude-alias': {
          targets: [],
          metadata: {
            source: 'openrouter',
            source_path: 'anthropic/claude-3.5-sonnet',
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const model = response.json().data[0];
    expect(model.id).toBe('claude-alias');
    expect(model.object).toBe('model');
    expect(model.owned_by).toBe('plexus');
    // Enriched fields
    expect(model.name).toBe('Anthropic: Claude 3.5 Sonnet');
    expect(model.description).toContain('Claude 3.5 Sonnet');
    expect(model.context_length).toBe(200000);
    expect(model.pricing.prompt).toBe('0.000003');
    expect(model.pricing.completion).toBe('0.000015');
    expect(model.pricing.tiers).toEqual([
      {
        input_tokens_above: 272000,
        prompt: '0.000010',
        completion: '0.000045',
        input_cache_read: '0.000001',
        input_cache_write: '0.0000125',
      },
    ]);
    expect(model.architecture.input_modalities).toContain('text');
    expect(model.supported_parameters).toContain('temperature');
    expect(model.top_provider.max_completion_tokens).toBe(8192);
  });

  it('allows alias metadata to override catalog long-context pricing tiers', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      models: {
        'claude-alias': {
          targets: [],
          metadata: {
            source: 'openrouter',
            source_path: 'anthropic/claude-3.5-sonnet',
            overrides: {
              pricing: {
                tiers: [{ input_tokens_above: 272000, prompt: '0.000020' }],
              },
            },
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    expect(response.json().data[0].pricing.tiers).toEqual([
      { input_tokens_above: 272000, prompt: '0.000020' },
    ]);
  });

  it('derives short_name from the catalog name when no override is set', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      models: {
        'claude-alias': {
          targets: [],
          metadata: {
            source: 'openrouter',
            source_path: 'anthropic/claude-3.5-sonnet',
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    const model = response.json().data[0];
    expect(model.name).toBe('Anthropic: Claude 3.5 Sonnet');
    expect(model.short_name).toBe('3.5 Sonnet');
  });

  it('prefers an explicit short_name override over the derived default', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({
      models: {
        'claude-alias': {
          targets: [],
          metadata: {
            source: 'openrouter',
            source_path: 'anthropic/claude-3.5-sonnet',
            overrides: { short_name: 'Sonnet L' },
          },
        },
        'custom-alias': {
          targets: [],
          metadata: {
            source: 'custom',
            overrides: { name: 'DeepSeek: DeepSeek V4.1 Flash', short_name: '  ' },
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);
    const byId = Object.fromEntries(response.json().data.map((m: any) => [m.id, m]));
    // Explicit override wins.
    expect(byId['claude-alias'].short_name).toBe('Sonnet L');
    // Blank override falls back to the derived default.
    expect(byId['custom-alias'].short_name).toBe('DS 4.1 F');
  });

  it('should return base fields when metadata source_path is not found in catalog', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'unknown-model': {
          targets: [],
          metadata: {
            source: 'openrouter',
            source_path: 'nonexistent/model-that-doesnt-exist',
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const model = response.json().data[0];
    expect(model.id).toBe('unknown-model');
    expect(model.name).toBeUndefined();
    expect(model.context_length).toBeUndefined();
  });

  it('additional_aliases are excluded from /v1/models', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'claude-alias': {
          targets: [],
          additional_aliases: ['claude-alias-v2'],
          metadata: {
            source: 'openrouter',
            source_path: 'anthropic/claude-3.5-sonnet',
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    const data = response.json().data;
    expect(data.length).toBe(1);

    const primaryAlias = data.find((m: any) => m.id === 'claude-alias');
    expect(primaryAlias).toBeDefined();
    expect(primaryAlias.name).toBe('Anthropic: Claude 3.5 Sonnet');
    expect(primaryAlias.context_length).toBe(200000);

    const additionalAlias = data.find((m: any) => m.id === 'claude-alias-v2');
    expect(additionalAlias).toBeUndefined();
  });

  it('should return base fields when metadata source is not yet initialized', async () => {
    // Manager not loaded for any source
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'some-model': {
          targets: [],
          metadata: {
            source: 'openrouter',
            source_path: 'anthropic/claude-3.5-sonnet',
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(200);

    const model = response.json().data[0];
    // Falls back to base fields when metadata source not loaded
    expect(model.id).toBe('some-model');
    expect(model.name).toBeUndefined();
  });
});

describe('GET /v1/models - Caching', () => {
  it('should return ETag and Last-Modified headers and support 304 Not Modified', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'cached-model': { targets: [] },
      },
    } as unknown as PlexusConfig);

    // Initial request
    const response1 = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(response1.statusCode).toBe(200);
    expect(response1.headers['cache-control']).toBe('no-cache');
    const etag = response1.headers.etag;
    const lastModified = response1.headers['last-modified'];
    expect(etag).toBeDefined();
    expect(lastModified).toBeDefined();

    // Second request with If-None-Match
    const response2 = await fastify.inject({
      method: 'GET',
      url: '/v1/models',
      headers: {
        'if-none-match': etag as string,
      },
    });
    expect(response2.statusCode).toBe(304);
    expect(response2.headers['cache-control']).toBe('no-cache');

    // Third request with If-Modified-Since
    const response3 = await fastify.inject({
      method: 'GET',
      url: '/v1/models',
      headers: {
        'if-modified-since': lastModified as string,
      },
    });
    expect(response3.statusCode).toBe(304);
  });
});

// ─── GET /v1/metadata/search ──────────────────────────────

describe('GET /v1/metadata/search', () => {
  it('should return 400 when source param is missing', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/search',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('source');
  });

  it('should return 400 when source param is invalid', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/search?source=unknown-source',
    });
    expect(response.statusCode).toBe(400);
  });

  it('should return 503 when source is not yet initialized', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/search?source=openrouter',
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toContain('not yet loaded');
  });

  it('should return search results when source is initialized', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/search?source=openrouter&q=claude',
    });
    expect(response.statusCode).toBe(200);

    const json = response.json();
    expect(Array.isArray(json.data)).toBe(true);
    expect(json.count).toBeGreaterThan(0);
    // All results should match "claude"
    expect(
      json.data.every(
        (r: any) => r.id.toLowerCase().includes('claude') || r.name.toLowerCase().includes('claude')
      )
    ).toBe(true);
    // Each result has id and name
    expect(json.data[0]).toHaveProperty('id');
    expect(json.data[0]).toHaveProperty('name');
  });

  it('should return OpenRouter non-chat models matched by modality or description', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const audioResponse = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/search?source=openrouter&q=audio',
    });
    expect(audioResponse.statusCode).toBe(200);
    expect(audioResponse.json().data.map((r: any) => r.id)).toContain('openai/gpt-audio');

    const transcriptionResponse = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/search?source=openrouter&q=transcribe',
    });
    expect(transcriptionResponse.statusCode).toBe(200);
    expect(transcriptionResponse.json().data.map((r: any) => r.id)).toContain(
      'mistralai/voxtral-small-24b-2507'
    );
  });

  it('should return all models when no q param given', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/search?source=openrouter',
    });
    expect(response.statusCode).toBe(200);

    const json = response.json();
    expect(json.count).toBe(mgr.getAllIds('openrouter').length);
  });

  it('should respect the limit query parameter', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/search?source=openrouter&limit=1',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().count).toBe(1);
    expect(response.json().data.length).toBe(1);
  });
});

// ─── GET /v1/metadata/lookup ──────────────────────────────

describe('GET /v1/metadata/lookup', () => {
  it('should return 400 when source param is missing', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/lookup?source_path=anthropic/claude-3.5-sonnet',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('source');
  });

  it('should return 400 when source_path param is missing', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/lookup?source=openrouter',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('source_path');
  });

  it('should return 503 when source is not yet initialized', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/lookup?source=openrouter&source_path=anthropic/claude-3.5-sonnet',
    });
    expect(response.statusCode).toBe(503);
  });

  it('should return 404 when source_path is not found', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/lookup?source=openrouter&source_path=does/not-exist',
    });
    expect(response.statusCode).toBe(404);
  });

  it('should return full normalized metadata for a known model', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/metadata/lookup?source=openrouter&source_path=anthropic/claude-3.5-sonnet',
    });
    expect(response.statusCode).toBe(200);

    const meta = response.json().data;
    expect(meta.id).toBe('anthropic/claude-3.5-sonnet');
    expect(meta.name).toBe('Anthropic: Claude 3.5 Sonnet');
    expect(meta.context_length).toBe(200000);
    expect(meta.pricing.prompt).toBe('0.000003');
    expect(meta.pricing.completion).toBe('0.000015');
    expect(meta.architecture.input_modalities).toContain('image');
    expect(meta.supported_parameters).toContain('tools');
    expect(meta.top_provider.max_completion_tokens).toBe(8192);
  });
});

// ─── GET /v1/openrouter/models ──────────────────────────────

describe('GET /v1/openrouter/models', () => {
  it('should return 503 when the catalog is not yet initialized', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const response = await fastify.inject({
      method: 'GET',
      url: '/v1/openrouter/models',
    });
    expect(response.statusCode).toBe(503);
  });

  it('should return slugs from the shared metadata catalog, filtered by q', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterPricingFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    const all = await fastify.inject({ method: 'GET', url: '/v1/openrouter/models' });
    expect(all.statusCode).toBe(200);
    expect(all.json().count).toBe(mgr.getAllIds('openrouter').length);

    const filtered = await fastify.inject({
      method: 'GET',
      url: '/v1/openrouter/models?q=claude',
    });
    expect(filtered.statusCode).toBe(200);
    const slugs = filtered.json().data;
    expect(slugs.length).toBeGreaterThan(0);
    expect(slugs.every((slug: string) => slug.toLowerCase().includes('claude'))).toBe(true);
  });

  it('should reflect catalog refreshes without a restart', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterPricingFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    // gpt-4.1-nano only exists in the metadata-sample fixture
    const before = await fastify.inject({
      method: 'GET',
      url: '/v1/openrouter/models?q=gpt-4.1-nano',
    });
    expect(before.json().data).toEqual([]);

    // Simulate a scheduled/manual catalog refresh swapping in new data
    await mgr.loadAll({
      openrouter: openrouterMetadataFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const after = await fastify.inject({
      method: 'GET',
      url: '/v1/openrouter/models?q=gpt-4.1-nano',
    });
    expect(after.json().data).toEqual(['openai/gpt-4.1-nano']);
  });
});

describe('GET /v1/openrouter/models - Caching', () => {
  it('should return ETag and Last-Modified headers and support 304 Not Modified', async () => {
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterPricingFixture,
      modelsDev: '/nonexistent',
      catwalk: '/nonexistent',
    });

    const fastify = Fastify();
    await registerModelsRoute(fastify);
    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    // Initial request
    const response1 = await fastify.inject({ method: 'GET', url: '/v1/openrouter/models' });
    expect(response1.statusCode).toBe(200);
    expect(response1.headers['cache-control']).toBe('no-cache');
    const etag = response1.headers.etag;
    const lastModified = response1.headers['last-modified'];
    expect(etag).toBeDefined();
    expect(lastModified).toBeDefined();

    // Second request with If-None-Match
    const response2 = await fastify.inject({
      method: 'GET',
      url: '/v1/openrouter/models',
      headers: {
        'if-none-match': etag as string,
      },
    });
    expect(response2.statusCode).toBe(304);
    expect(response2.headers['cache-control']).toBe('no-cache');

    // Third request with If-Modified-Since
    const response3 = await fastify.inject({
      method: 'GET',
      url: '/v1/openrouter/models',
      headers: {
        'if-modified-since': lastModified as string,
      },
    });
    expect(response3.statusCode).toBe(304);
  });
});

// ─── GET /v1/models?ui ────────────────────────────────────

describe('GET /v1/models?ui', () => {
  const extractEmbeddedJson = (html: string) => {
    const match = html.match(
      /<script id="models-data" type="application\/json">([\s\S]*?)<\/script>/
    );
    expect(match).not.toBeNull();
    const raw = match![1];
    expect(raw).toBeDefined();
    return JSON.parse(raw as string);
  };

  it('should return a Plexus-styled HTML viewer instead of JSON', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({
      models: {
        'plain-model': { targets: [] },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models?ui' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['cache-control']).toBe('no-cache');

    const html = response.body;
    // Uses the vanilla-jsoneditor npm library (not a hand-rolled viewer).
    expect(html).toContain('vanilla-jsoneditor');
    expect(html).toContain('id="models-tree"');
    // Plexus theme tokens, but no admin UI shell.
    expect(html).toContain('#f59e0b');
    expect(html).toContain('Space Grotesk');
    expect(html).not.toContain('/ui/');
    expect(html).not.toContain('id="root"');

    // Embeds the exact same payload the JSON endpoint returns.
    const uiPayload = extractEmbeddedJson(html);
    expect(uiPayload.object).toBe('list');
    expect(uiPayload.data.map((m: any) => m.id)).toEqual(['plain-model']);

    const jsonResponse = await fastify.inject({ method: 'GET', url: '/v1/models' });
    expect(jsonResponse.headers['content-type']).toContain('application/json');
    expect(uiPayload).toEqual(jsonResponse.json());
  });

  it('should return the viewer for any ui query value', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    setConfigForTesting({ models: {} } as unknown as PlexusConfig);

    for (const url of ['/v1/models?ui=true', '/v1/models?ui=0']) {
      const response = await fastify.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
    }
  });

  it('should escape embedded script-breaking content without changing the payload', async () => {
    const fastify = Fastify();
    await registerModelsRoute(fastify);

    const description = 'x</script><script>alert(1)</script>';
    setConfigForTesting({
      models: {
        'tricky-model': {
          targets: [],
          metadata: {
            source: 'custom',
            overrides: { name: 'Tricky', description },
          },
        },
      },
    } as unknown as PlexusConfig);

    const response = await fastify.inject({ method: 'GET', url: '/v1/models?ui' });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('</script><script>');

    const uiPayload = extractEmbeddedJson(response.body);
    expect(uiPayload.data[0].description).toBe(description);
  });
});
