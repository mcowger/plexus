import { afterEach, beforeEach, describe, expect, it, jest, type Mock, mock, test } from 'bun:test';

import { registerSpy } from '../../../test/test-utils';
import { ProviderConfigSchema } from '../../config';
import { buildAnthropicRequest } from '../../transformers/anthropic/request-builder';
import { parseResponsesRequest } from '../../transformers/responses/request-parser';
import type { UnifiedChatRequest } from '../../types/unified';
import { logger } from '../../utils/logger';
import { Dispatcher } from '../dispatch/dispatcher';
import {
  applyNativeAnthropicCompat,
  applyQuirkOverlay,
  applyRegistryAutoCompat,
} from '../dispatch/dispatcher-auto-compat';
import { prepareOAuthNativeRequest } from '../oauth/oauth-native-request';
import * as piAiRegistry from '../pi-ai/registry';
import type { RouteResult } from '../routing/router';

function route(overrides: Partial<RouteResult> = {}): RouteResult {
  return {
    provider: 'test-provider',
    model: 'provider-model',
    config: {
      api_base_url: 'https://example.test/v1',
      api_key: 'test-key',
      auto_compat: true,
      pi_ai_provider: 'openai',
    } as any,
    modelConfig: {
      pricing: { source: 'simple', input: 0, output: 0 },
      pi_ai_model_id: 'registry-model',
    } as any,
    ...overrides,
  };
}

function request(overrides: Partial<UnifiedChatRequest> = {}): UnifiedChatRequest {
  return {
    model: 'alias-model',
    messages: [{ role: 'user', content: 'hello' }],
    incomingApiType: 'chat',
    ...overrides,
  };
}

function piModel(overrides: Record<string, any> = {}) {
  return {
    id: 'registry-model',
    provider: 'openai',
    api: 'openai-completions',
    reasoning: true,
    thinkingLevelMap: { off: 'none', low: 'low', medium: 'medium', high: 'high' },
    compat: { supportsReasoningEffort: true, supportsTemperature: true },
    maxTokens: 4096,
    ...overrides,
  } as any;
}

let resolvePiAiModel: Mock<typeof piAiRegistry.resolvePiAiModel>;

describe('Dispatcher registry auto-compat', () => {
  beforeEach(() => {
    resolvePiAiModel = registerSpy(piAiRegistry, 'resolvePiAiModel');
    resolvePiAiModel.mockReturnValue(piModel());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('translates Responses effort and budget through native Anthropic masking', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        id: 'claude-opus-5-5',
        api: 'anthropic-messages',
        provider: 'anthropic',
        maxTokens: 64000,
        compat: { forceAdaptiveThinking: true },
      })
    );
    const input = {
      model: 'alias-model',
      input: 'hello',
      instructions: 'caller system prompt',
      reasoning_effort: 'medium',
      temperature: 1,
    };
    const unified = await parseResponsesRequest(input as any);
    const built = await buildAnthropicRequest({ ...unified, model: 'claude-opus-5-5' });
    const translated = applyNativeAnthropicCompat(built, unified, 'claude-opus-5-5');
    const outbound = prepareOAuthNativeRequest(
      'anthropic',
      'claude-opus-5-5',
      { mode: 'oauth', token: 'sk-ant-oat-test' },
      translated,
      false
    ).body;
    expect(outbound.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(outbound.output_config.effort).toBe('medium');
    expect(outbound.max_tokens).toBe(64000);
    expect(outbound.temperature).toBeUndefined();
    expect(JSON.stringify(outbound.messages).match(/<system-reminder>/g)).toHaveLength(1);
    expect(JSON.stringify(outbound.messages)).toContain(input.instructions);
    expect(JSON.stringify(outbound.system)).not.toContain(input.instructions);
  });

  test('native masking route applies translation even when auto-compat is disabled', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        id: 'claude-opus-5-5',
        api: 'anthropic-messages',
        maxTokens: 64000,
        compat: { forceAdaptiveThinking: true },
      })
    );
    const input = { model: 'alias-model', input: 'hello', reasoning_effort: 'medium' };
    const unified = await parseResponsesRequest(input as any);
    const dispatcher = new Dispatcher() as any;
    const result = await dispatcher.transformRequestPayload(
      unified,
      route({
        model: 'claude-opus-5-5',
        config: {
          api_base_url: 'https://api.anthropic.com',
          api_key: 'test-key',
          useClaudeMasking: true,
        } as any,
      }),
      {
        transformRequest: (req: UnifiedChatRequest) =>
          buildAnthropicRequest({ ...req, model: 'claude-opus-5-5' }),
      },
      'messages',
      []
    );
    expect(result.payload.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(result.payload.output_config.effort).toBe('medium');
    expect(result.payload.max_tokens).toBe(64000);
  });

  test('native Anthropic preserves explicit limits and hidden reasoning', () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        api: 'anthropic-messages',
        maxTokens: 64000,
        compat: { forceAdaptiveThinking: true },
      })
    );
    const req = request({
      incomingApiType: 'responses',
      max_tokens: 12345,
      originalBody: { reasoning: { effort: 'high', summary: 'none' }, max_output_tokens: 12345 },
    });
    const result = applyNativeAnthropicCompat(
      { model: 'provider-model', max_tokens: 12345 },
      req,
      'provider-model'
    );
    expect(result.max_tokens).toBe(12345);
    expect(result.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
  });

  test('applies registry reasoning fields on the passthrough path', async () => {
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning_effort: 'medium',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.bypassTransformation).toBe(true);
    expect(result.payload.model).toBe('provider-model');
    expect(result.payload.reasoning_effort).toBe('medium');
  });

  test('applies registry reasoning fields on the transformed Anthropic path', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        api: 'anthropic-messages',
        provider: 'anthropic',
        compat: { supportsTemperature: true },
      })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        reasoning: { effort: 'high', enabled: true },
        temperature: 0.7,
      }),
      route({
        config: {
          api_base_url: 'https://api.anthropic.com',
          api_key: 'test-key',
          auto_compat: true,
          pi_ai_provider: 'anthropic',
        } as any,
      }),
      {
        transformRequest: mock(async () => ({
          model: 'provider-model',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          max_tokens: 4096,
          temperature: 0.7,
        })),
      },
      'messages',
      []
    );

    expect(result.bypassTransformation).toBe(false);
    expect(result.payload.thinking).toEqual({
      type: 'enabled',
      budget_tokens: 16384,
      display: 'summarized',
    });
    expect(result.payload.temperature).toBeUndefined();
  });

  test('clamps minimal effort to low for Anthropic adaptive thinking models', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        api: 'anthropic-messages',
        provider: 'anthropic',
        compat: { forceAdaptiveThinking: true },
      })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        reasoning: { effort: 'minimal', enabled: true },
      }),
      route({
        config: {
          api_base_url: 'https://api.anthropic.com',
          api_key: 'test-key',
          auto_compat: true,
          pi_ai_provider: 'anthropic',
        } as any,
      }),
      {
        transformRequest: mock(async () => ({
          model: 'provider-model',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          max_tokens: 4096,
        })),
      },
      'messages',
      []
    );

    expect(result.payload.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    });
    expect(result.payload.output_config).toEqual({ effort: 'low' });
  });

  test('clamps disabled thinking to adaptive with low effort for Opus 5 cannot-disable model', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        id: 'claude-opus-5',
        api: 'anthropic-messages',
        provider: 'anthropic',
        thinkingLevelMap: { off: null, xhigh: 'xhigh', max: 'max' },
        compat: { forceAdaptiveThinking: true },
      })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        reasoning: { enabled: false },
      }),
      route({
        model: 'claude-opus-5',
        config: {
          api_base_url: 'https://api.anthropic.com',
          api_key: 'test-key',
          auto_compat: true,
          pi_ai_provider: 'anthropic',
        } as any,
      }),
      {
        transformRequest: mock(async () => ({
          model: 'claude-opus-5',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          max_tokens: 4096,
        })),
      },
      'messages',
      []
    );

    expect(result.payload.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    });
    expect(result.payload.output_config).toEqual({ effort: 'low' });
  });

  test('maps transformed payload output_config.effort off to disabled thinking on supported model', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        id: 'claude-sonnet-4-6',
        api: 'anthropic-messages',
        provider: 'anthropic',
        compat: { forceAdaptiveThinking: true },
      })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({}),
      route({
        model: 'claude-sonnet-4-6',
        config: {
          api_base_url: 'https://api.anthropic.com',
          api_key: 'test-key',
          auto_compat: true,
          pi_ai_provider: 'anthropic',
        } as any,
      }),
      {
        transformRequest: mock(async () => ({
          model: 'claude-sonnet-4-6',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          max_tokens: 4096,
          output_config: { effort: 'off' },
        })),
      },
      'messages',
      []
    );

    expect(result.payload.thinking).toEqual({ type: 'disabled' });
    expect(result.payload.output_config).toBeUndefined();
  });

  test('clamps transformed payload output_config.effort off to adaptive low effort on Opus 5', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        id: 'claude-opus-5',
        api: 'anthropic-messages',
        provider: 'anthropic',
        thinkingLevelMap: { off: null, xhigh: 'xhigh', max: 'max' },
        compat: { forceAdaptiveThinking: true },
      })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({}),
      route({
        model: 'claude-opus-5',
        config: {
          api_base_url: 'https://api.anthropic.com',
          api_key: 'test-key',
          auto_compat: true,
          pi_ai_provider: 'anthropic',
        } as any,
      }),
      {
        transformRequest: mock(async () => ({
          model: 'claude-opus-5',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          max_tokens: 4096,
          output_config: { effort: 'off' },
        })),
      },
      'messages',
      []
    );

    expect(result.payload.thinking).toEqual({ type: 'adaptive' });
    expect(result.payload.output_config).toEqual({ effort: 'low' });
  });

  test('applies inline chat quirks by exact upstream model without pi-ai IDs', async () => {
    const dispatcher = new Dispatcher() as any;
    const config = {
      api_base_url: { chat: 'https://example.test/v1', responses: 'https://example.test/v1' },
      api_key: 'test-key',
      auto_compat: true,
      pi_ai_quirks: {
        chat: {
          api: 'openai-completions',
          reasoning: true,
          thinkingLevelMap: { off: 'none', high: 'high' },
          compat: {
            thinkingFormat: 'openrouter',
            maxTokensField: 'max_completion_tokens',
            supportsTemperature: false,
          },
          models: {
            'upstream/special': {
              thinkingLevelMap: { high: 'hard' },
              compat: { supportsTemperature: true },
              maxTokens: 64,
            },
          },
        },
        responses: { api: 'openai-responses', maxTokens: 128 },
      },
    } as any;
    const originalBody = {
      model: 'alias-model',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'high' },
      temperature: 0.4,
      max_tokens: 256,
    };
    const dispatch = (model: string, targetApiType = 'chat') =>
      dispatcher.transformRequestPayload(
        request({ originalBody }),
        route({
          model,
          config,
          modelConfig: { pricing: { source: 'simple', input: 0, output: 0 } } as any,
        }),
        { transformRequest: mock(async () => ({ ...originalBody, model })) },
        targetApiType,
        []
      );

    const special = (await dispatch('upstream/special')).payload;
    expect(special).toMatchObject({
      model: 'upstream/special',
      max_completion_tokens: 64,
      reasoning: { effort: 'hard' },
      temperature: 0.4,
    });
    expect(special.max_tokens).toBeUndefined();
    const other = (await dispatch('upstream/other')).payload;
    expect(other).toMatchObject({
      max_completion_tokens: 256,
      reasoning: { effort: 'high' },
    });
    expect(other.temperature).toBeUndefined();
    const responses = (await dispatch('upstream/special', 'responses')).payload;
    expect(responses.max_output_tokens).toBe(128);
    expect(responses.max_completion_tokens).toBeUndefined();
    expect(resolvePiAiModel).not.toHaveBeenCalled();
  });

  test('model reasoning:false removes inherited map without suppressing unrelated quirks', async () => {
    const body = {
      model: 'alias-model',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'high' },
      max_tokens: 256,
      temperature: 0.5,
    };
    const config = ProviderConfigSchema.parse({
      api_base_url: { chat: 'https://example.test/v1' },
      api_key: 'test-key',
      auto_compat: true,
      pi_ai_quirks: {
        chat: {
          api: 'openai-completions',
          reasoning: true,
          thinkingLevelMap: { high: 'mapped' },
          compat: { maxTokensField: 'max_completion_tokens', thinkingFormat: 'openrouter' },
          models: {
            'upstream/no-reasoning': { reasoning: false, compat: { supportsTemperature: false } },
          },
        },
      },
    });
    const dispatch = (model: string) =>
      applyRegistryAutoCompat(
        { ...body, model },
        request({ originalBody: body }),
        route({ model, config, modelConfig: undefined }),
        'chat'
      );

    const disabled = dispatch('upstream/no-reasoning');
    expect(disabled).toMatchObject({
      model: 'upstream/no-reasoning',
      reasoning: { effort: 'high' },
      max_completion_tokens: 256,
    });
    expect(disabled.reasoning_effort).toBeUndefined();
    expect(disabled.temperature).toBeUndefined();
    expect(disabled.max_tokens).toBeUndefined();

    const unknown = dispatch('upstream/unknown');
    expect(unknown).toMatchObject({
      reasoning: { effort: 'mapped' },
      max_completion_tokens: 256,
      temperature: 0.5,
    });
    expect(unknown.reasoning_effort).toBeUndefined();
  });

  test('does not infer Anthropic limits from an inline model name without declared traits', () => {
    const payload = {
      model: 'claude-opus-5',
      messages: [{ role: 'user', content: 'hello' }],
      thinking: { type: 'disabled' },
      output_config: { effort: 'off' },
    };
    const config = ProviderConfigSchema.parse({
      api_base_url: { messages: 'https://example.test/v1' },
      api_key: 'test-key',
      auto_compat: true,
      pi_ai_quirks: { messages: { api: 'anthropic-messages' } },
    });

    const outbound = applyRegistryAutoCompat(
      payload,
      request({ incomingApiType: 'messages', originalBody: payload }),
      route({ model: 'claude-opus-5', config, modelConfig: undefined }),
      'messages'
    );
    expect(outbound).toBe(payload);
    expect(outbound.thinking).toEqual({ type: 'disabled' });
    expect(outbound.output_config).toEqual({ effort: 'off' });
  });

  test('leaves inline requests unchanged when auto-compat is off or no traits match target', async () => {
    const payload = {
      model: 'alias-model',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 256,
      temperature: 0.4,
    };
    const config = {
      api_base_url: 'https://example.test/v1',
      api_key: 'test-key',
      pi_ai_quirks: {
        chat: { api: 'openai-completions', compat: { maxTokensField: 'max_completion_tokens' } },
      },
    } as any;
    const transformer = { transformRequest: mock(async () => payload) };
    const dispatch = (
      auto_compat: boolean,
      targetApiType: string,
      quirks?: typeof config.pi_ai_quirks
    ) =>
      (new Dispatcher() as any).transformRequestPayload(
        request({ originalBody: payload }),
        route({ config: { ...config, pi_ai_quirks: quirks, auto_compat }, modelConfig: undefined }),
        transformer,
        targetApiType,
        []
      );
    expect((await dispatch(false, 'chat', config.pi_ai_quirks)).payload.max_tokens).toBe(256);
    expect((await dispatch(true, 'messages', config.pi_ai_quirks)).payload.max_tokens).toBe(256);
    expect((await dispatch(true, 'chat', undefined)).payload.max_tokens).toBe(256);
    expect(resolvePiAiModel).not.toHaveBeenCalled();
  });

  test('resolves the exact route model when the provider is selected but unlinked', async () => {
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning_effort: 'high',
        },
      }),
      route({
        model: 'provider-model',
        modelConfig: { pricing: { source: 'simple', input: 0, output: 0 } } as any,
      }),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning_effort).toBe('high');
    // Provider selected but model unlinked: the catalog lookup uses the exact
    // upstream model, matching GET /v1/models' automatic identity.
    expect(resolvePiAiModel).toHaveBeenCalledWith('openai', 'provider-model');
  });

  test('does not borrow the route model when an explicit pi_ai_model_id link is invalid', async () => {
    resolvePiAiModel.mockReturnValue(null);
    const config = ProviderConfigSchema.parse({
      api_base_url: { chat: 'https://example.test/v1' },
      api_key: 'test-key',
      auto_compat: true,
      pi_ai_provider: 'openai',
      pi_ai_quirks: {
        chat: { api: 'openai-completions', compat: { maxTokensField: 'max_completion_tokens' } },
      },
    });

    const outbound = applyRegistryAutoCompat(
      {
        model: 'upstream/model',
        messages: [],
        max_tokens: 256,
      },
      request({
        originalBody: { model: 'upstream/model', messages: [], max_tokens: 256 },
      }),
      route({
        model: 'upstream/model',
        config,
        modelConfig: {
          pricing: { source: 'simple', input: 0, output: 0 },
          pi_ai_model_id: 'missing-catalog-model',
        } as any,
      }),
      'chat'
    );

    // The explicit but unresolved link stays invalid; only the explicit quirks
    // apply, and no `route.model` catalog lookup happens.
    expect(resolvePiAiModel).toHaveBeenCalledTimes(1);
    expect(resolvePiAiModel).toHaveBeenCalledWith('openai', 'missing-catalog-model');
    expect(outbound.max_completion_tokens).toBe(256);
  });

  test('drops temperature when registry compat marks it unsupported', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        reasoning: false,
        compat: { supportsTemperature: false },
      })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          temperature: 0.5,
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.temperature).toBeUndefined();
  });

  test('model-level auto_compat enables compat when provider-level is off', async () => {
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning_effort: 'low',
        },
      }),
      route({
        config: {
          api_base_url: 'https://example.test/v1',
          api_key: 'test-key',
          auto_compat: false,
          pi_ai_provider: 'openai',
        } as any,
        modelConfig: {
          pricing: { source: 'simple', input: 0, output: 0 },
          auto_compat: true,
          pi_ai_model_id: 'registry-model',
        } as any,
      }),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning_effort).toBe('low');
  });

  test('translates a client-sent reasoning object to reasoning_effort on the default format', async () => {
    // Strict OpenAI-compatible upstreams (e.g. the Meta Model API) hard-400 on
    // the Responses-style `reasoning` object; the projection must emit ONLY the
    // translated `reasoning_effort` and strip the leftover object.
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: { effort: 'high' },
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning).toBeUndefined();
    expect(result.payload.reasoning_effort).toBe('high');
  });

  test('openrouter format emits the reasoning object and strips stale reasoning_effort', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({ compat: { supportsReasoningEffort: true, thinkingFormat: 'openrouter' } })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning_effort: 'medium',
        },
      }),
      route({ provider: 'openrouter' }),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning).toEqual({ effort: 'medium' });
    expect(result.payload.reasoning_effort).toBeUndefined();
  });

  test('qwen format translates to enable_thinking and strips both OpenAI-style notations', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({ compat: { supportsReasoningEffort: true, thinkingFormat: 'qwen' } })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: { effort: 'low' },
          reasoning_effort: 'low',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.enable_thinking).toBe(true);
    expect(result.payload.reasoning).toBeUndefined();
    expect(result.payload.reasoning_effort).toBeUndefined();
  });

  test('strips stale reasoning_effort when the dialect cannot express it (zai)', async () => {
    // zai with supportsReasoningEffort=false: the intent lands on `thinking`
    // alone, and the client's untranslated `reasoning_effort` must be REMOVED
    // — leaving it would resend an unsupported field to the strict upstream.
    resolvePiAiModel.mockReturnValue(
      piModel({ compat: { supportsReasoningEffort: false, thinkingFormat: 'zai' } })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning_effort: 'medium',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.thinking).toEqual({ type: 'enabled', clear_thinking: false });
    expect(result.payload.reasoning_effort).toBeUndefined();
    expect(result.payload.reasoning).toBeUndefined();
  });

  test('fills missing reasoning_content on assistant messages when the model requires passback', () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        compat: {
          supportsReasoningEffort: true,
          thinkingFormat: 'deepseek',
          requiresReasoningContentOnAssistantMessages: true,
        },
      })
    );
    const bareAssistant = {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
    };
    const payload = {
      model: 'provider-model',
      messages: [
        { role: 'user', content: 'go' },
        bareAssistant,
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        { role: 'assistant', content: 'done', reasoning_content: 'real thought' },
        { role: 'assistant', content: 'also done', reasoning_content: '' },
      ],
    };

    const outbound = applyRegistryAutoCompat(
      payload,
      request({ originalBody: payload }),
      route(),
      'chat'
    );

    expect(outbound.messages[1].reasoning_content).toBe('');
    expect(outbound.messages[3].reasoning_content).toBe('real thought');
    expect(outbound.messages[4].reasoning_content).toBe('');
    expect(outbound.messages[0]).not.toHaveProperty('reasoning_content');
    expect(outbound.messages[2]).not.toHaveProperty('reasoning_content');
    // Copy-on-write: the caller's payload is not mutated.
    expect(bareAssistant).not.toHaveProperty('reasoning_content');
  });

  test('does not fill reasoning_content when the model does not declare the requirement', () => {
    const payload = {
      model: 'provider-model',
      messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1' }] }],
    };

    const outbound = applyRegistryAutoCompat(
      payload,
      request({ originalBody: payload }),
      route(),
      'chat'
    );

    expect(outbound.messages[0]).not.toHaveProperty('reasoning_content');
  });

  test('does not fill reasoning_content for a non-reasoning model even when the flag is set', () => {
    resolvePiAiModel.mockReturnValue(
      piModel({ reasoning: false, compat: { requiresReasoningContentOnAssistantMessages: true } })
    );
    const payload = {
      model: 'provider-model',
      messages: [{ role: 'assistant', content: 'hi' }],
    };

    const outbound = applyRegistryAutoCompat(
      payload,
      request({ originalBody: payload }),
      route(),
      'chat'
    );

    expect(outbound.messages[0]).not.toHaveProperty('reasoning_content');
  });

  test('inline quirks can declare the reasoning_content passback requirement', () => {
    const payload = {
      model: 'upstream/model',
      messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1' }] }],
    };

    const outbound = applyRegistryAutoCompat(
      payload,
      request({ originalBody: payload }),
      route({
        model: 'upstream/model',
        modelConfig: undefined,
        config: {
          api_base_url: 'https://example.test/v1',
          api_key: 'test-key',
          auto_compat: true,
          pi_ai_quirks: {
            chat: {
              api: 'openai-completions',
              reasoning: true,
              compat: { requiresReasoningContentOnAssistantMessages: true },
            },
          },
        } as any,
      }),
      'chat'
    );

    expect(outbound.messages[0].reasoning_content).toBe('');
  });

  test('fills reasoning_content for an uncatalogued DeepSeek model when thinking is engaged', () => {
    resolvePiAiModel.mockReturnValue(null);
    const payload = {
      model: 'deepseek-v4-flash',
      reasoning_effort: 'high',
      messages: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1' }] },
        { role: 'assistant', content: 'done', reasoning_content: 'real thought' },
      ],
    };

    const outbound = applyRegistryAutoCompat(
      payload,
      request({ originalBody: payload }),
      route({
        provider: 'custom-deepseek',
        model: 'deepseek-v4-flash',
        modelConfig: undefined,
        config: {
          api_base_url: 'https://api.deepseek.com',
          api_key: 'test-key',
          auto_compat: true,
        } as any,
      }),
      'chat'
    );

    expect(outbound.messages[0].reasoning_content).toBe('');
    expect(outbound.messages[1].reasoning_content).toBe('real thought');
  });

  test('leaves an uncatalogued DeepSeek history untouched when thinking is not engaged', () => {
    resolvePiAiModel.mockReturnValue(null);
    const payload = {
      model: 'deepseek-v4-flash',
      messages: [{ role: 'assistant', content: 'hi' }],
    };

    const outbound = applyRegistryAutoCompat(
      payload,
      request({ originalBody: payload }),
      route({
        provider: 'custom-deepseek',
        model: 'deepseek-v4-flash',
        modelConfig: undefined,
        config: {
          api_base_url: 'https://api.deepseek.com',
          api_key: 'test-key',
          auto_compat: true,
        } as any,
      }),
      'chat'
    );

    expect(outbound.messages[0]).not.toHaveProperty('reasoning_content');
  });

  test('ant-ling drops the unified reasoning notation when the intent is a disable it cannot express', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({ compat: { supportsReasoningEffort: true, thinkingFormat: 'ant-ling' } })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: { enabled: false },
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning).toBeUndefined();
    expect(result.payload.reasoning_effort).toBeUndefined();
  });

  test('ant-ling emits its own reasoning object and strips reasoning_effort when enabled', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({ compat: { supportsReasoningEffort: true, thinkingFormat: 'ant-ling' } })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning_effort: 'high',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning).toEqual({ effort: 'high' });
    expect(result.payload.reasoning_effort).toBeUndefined();
  });

  test('default format passes the client reasoning_effort through when support is unknown', async () => {
    // compat.supportsReasoningEffort is undefined (unknown, not false): the
    // default dialect natively speaks reasoning_effort, so an untranslatable
    // client value passes through instead of being silently dropped.
    resolvePiAiModel.mockReturnValue(
      piModel({
        thinkingLevelMap: {},
        compat: {},
      })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning_effort: 'medium',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning_effort).toBe('medium');
    expect(result.payload.reasoning).toBeUndefined();
  });

  test('default format strips reasoning_effort when the dialect provably lacks support', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        thinkingLevelMap: {},
        compat: { supportsReasoningEffort: false },
      })
    );
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning_effort: 'medium',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning_effort).toBeUndefined();
    expect(result.payload.reasoning).toBeUndefined();
  });

  test('default format drops stale reasoning_effort that contradicts a recognized reasoning object', async () => {
    // Client sent BOTH fields with conflicting values: reasoning.enabled=false
    // is authoritative (checked before reasoning_effort), so after deleting the
    // reasoning object the surviving 'high' effort would reverse the intent.
    resolvePiAiModel.mockReturnValue(piModel({ compat: {} }));
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: { enabled: false },
          reasoning_effort: 'high',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning).toBeUndefined();
    expect(result.payload.reasoning_effort).toBeUndefined();
  });

  test('default format drops stale reasoning_effort when null reasoning falls back to request intent', async () => {
    resolvePiAiModel.mockReturnValue(piModel({ compat: {} }));
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        reasoning: { enabled: false },
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: null,
          reasoning_effort: 'high',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning).toBeUndefined();
    expect(result.payload.reasoning_effort).toBeUndefined();
  });

  test('default format ignores a malformed non-object reasoning value as intent source', async () => {
    // A string `reasoning` is not a recognized intent source for the
    // extractor, so reasoning_effort remains the authoritative intent and
    // passes through when provider support is unknown. (The malformed field
    // itself still goes upstream on this path; the reactive strip-and-retry
    // is the guard against a strict upstream rejecting it.)
    resolvePiAiModel.mockReturnValue(piModel({ compat: {} }));
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: 'high', // malformed — extractor skips non-objects
          reasoning_effort: 'medium',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning_effort).toBe('medium');
  });

  test('array-valued reasoning is not a recognized intent source', async () => {
    // `typeof [] === 'object'` would otherwise mark this as an authoritative
    // reasoning object; array values must pass through the same way as other
    // malformed values without making a valid reasoning_effort look stale.
    resolvePiAiModel.mockReturnValue(piModel({ compat: {} }));
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: [],
          reasoning_effort: 'medium',
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning_effort).toBe('medium');
  });

  test('leaves untranslated reasoning fields untouched when no intent is recognized', async () => {
    // With model.reasoning disabled there is nothing to translate — the
    // projection is a no-op passthrough and must NOT strip the field (it may
    // be handled by the reactive unsupported-param strip-and-retry instead).
    resolvePiAiModel.mockReturnValue(piModel({ reasoning: false }));
    const dispatcher = new Dispatcher() as any;

    const result = await dispatcher.transformRequestPayload(
      request({
        originalBody: {
          model: 'alias-model',
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: { effort: 'high' },
        },
      }),
      route(),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.reasoning).toEqual({ effort: 'high' });
    expect(result.payload.reasoning_effort).toBeUndefined();
  });
});

describe('Registry overlay quirks + service tiers', () => {
  beforeEach(() => {
    resolvePiAiModel = registerSpy(piAiRegistry, 'resolvePiAiModel');
    resolvePiAiModel.mockReturnValue(piModel());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const overlayConfig = (quirks: any) =>
    ProviderConfigSchema.parse({
      api_base_url: { chat: 'https://example.test/v1', messages: 'https://example.test/v1' },
      api_key: 'test-key',
      auto_compat: true,
      pi_ai_provider: 'openai',
      pi_ai_quirks: quirks,
    });

  test('maps a tier through the target overlay onto the resolved builtin', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({ originalBody: { model: 'provider-model', messages: [], service_tier: 'flex' } }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { standard: 'default', priority: 'priority' },
          },
        }),
      }),
      'chat'
    );

    // flex unsupported -> standard -> native default; the rejected flex must
    // never leak upstream.
    expect(outbound.service_tier).toBe('default');
  });

  test('normalizes a legacy @standard tier to OpenAI default without a serviceTierMap', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'standard' },
      request({
        serviceTier: 'standard',
        originalBody: { model: 'provider-model', messages: [], service_tier: 'standard' },
      }),
      route(),
      'chat'
    );

    expect(outbound.service_tier).toBe('default');
  });

  test('normalizes a legacy @ultrafast tier to OpenAI priority without a serviceTierMap', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        serviceTier: 'ultrafast',
        originalBody: { model: 'provider-model', messages: [], service_tier: 'ultrafast' },
      }),
      route(),
      'chat'
    );

    expect(outbound.service_tier).toBe('priority');
  });

  test('normalizes a legacy @fast tier to OpenAI priority without a serviceTierMap', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'fast' },
      request({
        serviceTier: 'fast',
        originalBody: { model: 'provider-model', messages: [], service_tier: 'fast' },
      }),
      route(),
      'chat'
    );

    // `fast` is Plexus's alias for `priority` and has no OpenAI wire spelling;
    // leaking it makes OpenAI-compatible upstreams (e.g. Meta) reject the
    // request with `unknown variant 'fast'`.
    expect(outbound.service_tier).toBe('priority');
  });

  test('a key-default fast tier is stripped for an unmapped model (never sent as fast)', () => {
    const outbound = applyRegistryAutoCompat(
      // Post-injection state: the legacy writer emitted the key default.
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        originalBody: { model: 'provider-model', messages: [] },
        metadata: {
          plexus_metadata: { defaultServiceTier: 'fast' },
        } as UnifiedChatRequest['metadata'],
      }),
      route(),
      'chat'
    );

    // No declared support: omit and let the provider native default apply
    // rather than risk an upstream `unknown variant` rejection.
    expect(outbound).not.toHaveProperty('service_tier');
  });

  test('an explicit client tier still passes through on an unmapped model', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({
        originalBody: { model: 'provider-model', messages: [], service_tier: 'flex' },
      }),
      route(),
      'chat'
    );

    expect(outbound.service_tier).toBe('flex');
  });

  test('a non-auto-compat route without declared support strips an injected key default', () => {
    const plain = route({
      config: {
        api_base_url: 'https://example.test/v1',
        api_key: 'test-key',
      } as any,
      modelConfig: undefined,
    });

    const stripped = applyRegistryAutoCompat(
      // Post-injection state: the legacy writer emitted the `flex` default.
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({
        originalBody: { model: 'provider-model', messages: [] },
        metadata: {
          plexus_metadata: { defaultServiceTier: 'flex' },
        } as UnifiedChatRequest['metadata'],
      }),
      plain,
      'chat'
    );
    expect(stripped).not.toHaveProperty('service_tier');
  });

  test('a non-auto-compat route with a declared map keeps the key default value', () => {
    const declared = route({
      config: {
        api_base_url: 'https://example.test/v1',
        api_key: 'test-key',
        pi_ai_quirks: {
          chat: { serviceTierMap: { priority: 'priority', standard: 'default' } },
        },
      } as any,
      modelConfig: undefined,
    });

    const kept = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        originalBody: { model: 'provider-model', messages: [] },
        metadata: {
          plexus_metadata: { defaultServiceTier: 'fast' },
        } as UnifiedChatRequest['metadata'],
      }),
      declared,
      'chat'
    );
    expect(kept.service_tier).toBe('priority');
  });

  test('a null-only map counts as no declared support', () => {
    const none = route({
      config: {
        api_base_url: 'https://example.test/v1',
        api_key: 'test-key',
        pi_ai_quirks: {
          chat: { serviceTierMap: { flex: null, priority: null } },
        },
      } as any,
      modelConfig: undefined,
    });

    const stripped = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({
        originalBody: { model: 'provider-model', messages: [] },
        metadata: {
          plexus_metadata: { defaultServiceTier: 'flex' },
        } as UnifiedChatRequest['metadata'],
      }),
      none,
      'chat'
    );
    expect(stripped).not.toHaveProperty('service_tier');
  });

  test('an unresolvable route strips an injected key default but keeps an explicit tier', () => {
    resolvePiAiModel.mockReturnValue(null);
    const noBase = route({
      config: {
        api_base_url: 'https://example.test/v1',
        api_key: 'test-key',
        auto_compat: true,
      } as any,
      modelConfig: undefined,
    });

    const stripped = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        originalBody: { model: 'provider-model', messages: [] },
        metadata: {
          plexus_metadata: { defaultServiceTier: 'fast' },
        } as UnifiedChatRequest['metadata'],
      }),
      noBase,
      'chat'
    );
    expect(stripped).not.toHaveProperty('service_tier');

    const kept = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({
        originalBody: { model: 'provider-model', messages: [], service_tier: 'flex' },
        metadata: {
          plexus_metadata: { defaultServiceTier: 'priority' },
        } as UnifiedChatRequest['metadata'],
      }),
      noBase,
      'chat'
    );
    expect(kept.service_tier).toBe('flex');
  });

  test('a mapped ultrafast tier is preserved rather than collapsed to priority', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        serviceTier: 'ultrafast',
        originalBody: { model: 'provider-model', messages: [], service_tier: 'ultrafast' },
      }),
      route({
        config: overlayConfig({
          chat: { api: 'openai-completions', serviceTierMap: { ultrafast: 'ultra' } },
        }),
      }),
      'chat'
    );

    expect(outbound.service_tier).toBe('ultra');
  });

  test('strips a tier with no supported fallback', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({ originalBody: { model: 'provider-model', messages: [], service_tier: 'flex' } }),
      route({
        config: overlayConfig({
          chat: { api: 'openai-completions', serviceTierMap: { standard: null } },
        }),
      }),
      'chat'
    );

    expect(outbound).not.toHaveProperty('service_tier');
  });

  test('an exact model serviceTierMap overrides the target map', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        originalBody: { model: 'provider-model', messages: [], service_tier: 'priority' },
      }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { priority: 'priority' },
            models: { 'provider-model': { serviceTierMap: { priority: 'fast' } } },
          },
        }),
      }),
      'chat'
    );

    expect(outbound.service_tier).toBe('fast');
  });

  test('explicit quirks still map tiers when the model has no pi_ai_model_id link', () => {
    const config = overlayConfig({
      chat: { api: 'openai-completions', serviceTierMap: { standard: 'default' } },
    });
    const outbound = applyRegistryAutoCompat(
      { model: 'upstream/unlinked', messages: [], service_tier: 'flex' },
      request({
        originalBody: { model: 'upstream/unlinked', messages: [], service_tier: 'flex' },
      }),
      route({ model: 'upstream/unlinked', config, modelConfig: undefined }),
      'chat'
    );

    expect(outbound.service_tier).toBe('default');
    expect(resolvePiAiModel).toHaveBeenCalledWith('openai', 'upstream/unlinked');
  });

  test('map-only overlay reasoning inherits the unlinked builtin capability', () => {
    const config = overlayConfig({
      chat: { api: 'openai-completions', thinkingLevelMap: { high: 'hard' } },
    });
    const outbound = applyRegistryAutoCompat(
      { model: 'upstream/unlinked', messages: [], reasoning_effort: 'high' },
      request({
        originalBody: { model: 'upstream/unlinked', messages: [], reasoning_effort: 'high' },
      }),
      route({ model: 'upstream/unlinked', config, modelConfig: undefined }),
      'chat'
    );

    // The map declares no `reasoning`, so the resolved builtin's reasoning
    // capability is inherited rather than assumed off from a map alone.
    expect(outbound.reasoning_effort).toBe('hard');
    expect(resolvePiAiModel).toHaveBeenCalledWith('openai', 'upstream/unlinked');
  });

  test('target reasoning:false drops the inherited builtin thinking map', () => {
    const overlayed = applyQuirkOverlay(
      piModel(),
      { chat: { api: 'openai-completions', reasoning: false } } as any,
      'chat',
      'provider-model'
    );

    expect(overlayed.reasoning).toBe(false);
    expect(overlayed.thinkingLevelMap).toBeUndefined();
  });

  test('an overlay thinking map with omitted reasoning inherits builtin reasoning', () => {
    const warnSpy = registerSpy(logger, 'warn');
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], reasoning_effort: 'high' },
      request({
        originalBody: { model: 'provider-model', messages: [], reasoning_effort: 'high' },
      }),
      route({
        config: overlayConfig({
          chat: { api: 'openai-completions', thinkingLevelMap: { high: 'hard' } },
        }),
      }),
      'chat'
    );

    expect(outbound.reasoning_effort).toBe('hard');
    // A resolved builtin supplies the reasoning capability, so the overlay's
    // omitted `reasoning` is inheritance, not a no-op worth warning about.
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('warns when inline quirks declare a thinking map without reasoning: true', () => {
    resolvePiAiModel.mockReturnValue(null);
    const warnSpy = registerSpy(logger, 'warn');

    const outbound = applyRegistryAutoCompat(
      { model: 'upstream/unlinked', messages: [], reasoning_effort: 'high' },
      request({
        originalBody: { model: 'upstream/unlinked', messages: [], reasoning_effort: 'high' },
      }),
      route({
        model: 'upstream/unlinked',
        config: overlayConfig({
          chat: { api: 'openai-completions', thinkingLevelMap: { high: 'hard' } },
        }),
        modelConfig: undefined,
      }),
      'chat'
    );

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('thinkingLevelMap without reasoning: true')
    );
    // The inline map is a no-op without `reasoning: true`; the intent passes
    // through untranslated rather than being silently mapped.
    expect(outbound.reasoning_effort).toBe('high');
  });

  test('a target dialect override projects Anthropic speed and clears a cross-dialect capacity service_tier', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        originalBody: { model: 'provider-model', messages: [], service_tier: 'priority' },
      }),
      route({
        config: overlayConfig({
          messages: { api: 'anthropic-messages', serviceTierMap: { priority: 'fast' } },
        }),
      }),
      'messages'
    );

    expect(outbound.speed).toBe('fast');
    // `priority` is an OpenAI spelling, not a native Anthropic capacity value;
    // it must not survive alongside the projected `speed`.
    expect(outbound).not.toHaveProperty('service_tier');
  });

  test('a suffix on native Messages keeps an independently valid capacity service_tier', () => {
    const outbound = applyRegistryAutoCompat(
      {
        model: 'provider-model',
        messages: [],
        speed: 'fast',
        service_tier: 'standard_only',
      },
      request({
        serviceTier: 'priority',
        incomingApiType: 'messages',
        originalBody: {
          model: 'provider-model',
          messages: [],
          service_tier: 'standard_only',
        },
      }),
      route({
        config: overlayConfig({
          messages: { api: 'anthropic-messages', serviceTierMap: { priority: 'fast' } },
        }),
      }),
      'messages'
    );

    expect(outbound.speed).toBe('fast');
    // `standard_only` is a real native Anthropic capacity value, so it survives
    // the independent speed projection.
    expect(outbound.service_tier).toBe('standard_only');
  });

  test('a service-tier format clears native speed that supplied the tier intent', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], speed: 'fast' },
      request({
        incomingApiType: 'messages',
        originalBody: { model: 'provider-model', messages: [], speed: 'fast' },
      }),
      route({
        config: overlayConfig({
          messages: {
            api: 'anthropic-messages',
            serviceTierMap: { priority: 'priority' },
            compat: { serviceTierFormat: 'service-tier' },
          },
        }),
      }),
      'messages'
    );

    // The tier is projected into `service_tier`; the native `speed` that
    // supplied it must be gone so no fast-mode beta is emitted alongside.
    expect(outbound.service_tier).toBe('priority');
    expect(outbound).not.toHaveProperty('speed');
  });

  test('a suffix overrides native speed without leaving conflicting gateway controls', () => {
    for (const target of ['chat', 'messages'] as const) {
      const outbound = applyRegistryAutoCompat(
        { model: 'provider-model', messages: [], speed: 'fast' },
        request({ incomingApiType: 'messages', serviceTier: 'standard' }),
        route({
          config: overlayConfig({
            [target]: {
              api: target === 'chat' ? 'openai-completions' : 'anthropic-messages',
              serviceTierMap: { standard: 'default', priority: 'priority' },
              compat: { serviceTierFormat: 'service-tier' },
            },
          }),
        }),
        target
      );

      expect(outbound.service_tier).toBe('default');
      expect(outbound).not.toHaveProperty('speed');
    }
  });

  test('native Messages speed wins over a co-sent capacity service_tier', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], speed: 'fast', service_tier: 'auto' },
      request({
        incomingApiType: 'messages',
        originalBody: {
          model: 'provider-model',
          messages: [],
          speed: 'fast',
          service_tier: 'auto',
        },
      }),
      route({
        config: overlayConfig({
          messages: {
            api: 'anthropic-messages',
            serviceTierMap: { auto: 'auto', priority: 'fast' },
          },
        }),
      }),
      'messages'
    );

    // `speed: fast` is the tier intent (mapped to fast); the capacity
    // `service_tier: auto` is preserved independently rather than deleted.
    expect(outbound.speed).toBe('fast');
    expect(outbound.service_tier).toBe('auto');
  });

  test('a Messages service-tier format writes service_tier, never speed', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        incomingApiType: 'messages',
        originalBody: { model: 'provider-model', messages: [], service_tier: 'priority' },
      }),
      route({
        config: overlayConfig({
          messages: {
            api: 'anthropic-messages',
            serviceTierMap: { priority: 'priority' },
            compat: { serviceTierFormat: 'service-tier' },
          },
        }),
      }),
      'messages'
    );

    expect(outbound.service_tier).toBe('priority');
    expect(outbound).not.toHaveProperty('speed');
  });

  test('anthropic-speed on a non-Messages API is ignored (bad config guard)', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'priority' },
      request({
        originalBody: { model: 'provider-model', messages: [], service_tier: 'priority' },
      }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { priority: 'fast' },
            compat: { serviceTierFormat: 'anthropic-speed' },
          },
        }),
      }),
      'chat'
    );

    // The mapping is guarded off, so the client's OpenAI `service_tier`
    // passes through untouched and no `speed` is fabricated.
    expect(outbound.service_tier).toBe('priority');
    expect(outbound).not.toHaveProperty('speed');
  });

  test('applies the key default through the serviceTierMap when the client requested no tier', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [] },
      request({
        metadata: {
          plexus_metadata: { defaultServiceTier: 'ultrafast' },
        } as UnifiedChatRequest['metadata'],
      }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { ultrafast: 'ultra', standard: 'default' },
          },
        }),
      }),
      'chat'
    );

    // The canonical `ultrafast` must reach the map; a legacy wire alias would
    // have collapsed it to `priority` before the map saw it.
    expect(outbound.service_tier).toBe('ultra');
  });

  test('applies the key default as Anthropic speed when the client requested no tier', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [] },
      request({
        incomingApiType: 'messages',
        metadata: {
          plexus_metadata: { defaultServiceTier: 'priority' },
        } as UnifiedChatRequest['metadata'],
      }),
      route({
        config: overlayConfig({
          messages: { api: 'anthropic-messages', serviceTierMap: { priority: 'fast' } },
        }),
      }),
      'messages'
    );

    expect(outbound.speed).toBe('fast');
  });

  test('preserves a canonical key default through the full payload builder', async () => {
    const originalBody = {
      model: 'alias-model',
      messages: [{ role: 'user', content: 'hello' }],
    };
    const result = await (new Dispatcher() as any).transformRequestPayload(
      request({
        originalBody,
        metadata: { plexus_metadata: { defaultServiceTier: 'ultrafast' } },
      }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { ultrafast: 'ultra', priority: 'priority' },
          },
        }),
      }),
      { transformRequest: mock() },
      'chat',
      []
    );

    expect(result.payload.service_tier).toBe('ultra');
    expect(originalBody).not.toHaveProperty('service_tier');
  });

  test('preserves payload tier precedence over originalBody controls without a key default', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({
        originalBody: { messages: [], service_tier: 'flex', speed: 'fast' },
      }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { flex: 'flex', priority: 'priority' },
          },
        }),
      }),
      'chat'
    );

    expect(outbound.service_tier).toBe('flex');
  });

  test('an explicit payload tier beats the key default when originalBody is absent', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({
        metadata: {
          plexus_metadata: { defaultServiceTier: 'priority' },
        } as UnifiedChatRequest['metadata'],
      }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { flex: 'flex', priority: 'priority' },
          },
        }),
      }),
      'chat'
    );

    expect(outbound.service_tier).toBe('flex');
  });

  test('an explicit body tier beats the key default', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [], service_tier: 'flex' },
      request({
        originalBody: { model: 'provider-model', messages: [], service_tier: 'flex' },
        metadata: {
          plexus_metadata: { defaultServiceTier: 'priority' },
        } as UnifiedChatRequest['metadata'],
      }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { flex: 'flex', priority: 'priority' },
          },
        }),
      }),
      'chat'
    );

    expect(outbound.service_tier).toBe('flex');
  });

  test('an explicit @tier suffix beats the key default', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [] },
      request({
        serviceTier: 'flex',
        metadata: {
          plexus_metadata: { defaultServiceTier: 'priority' },
        } as UnifiedChatRequest['metadata'],
      }),
      route({
        config: overlayConfig({
          chat: {
            api: 'openai-completions',
            serviceTierMap: { flex: 'flex', priority: 'priority' },
          },
        }),
      }),
      'chat'
    );

    expect(outbound.service_tier).toBe('flex');
  });

  test('an explicit originalBody speed beats the key default', () => {
    const outbound = applyRegistryAutoCompat(
      { model: 'provider-model', messages: [] },
      request({
        incomingApiType: 'messages',
        originalBody: { model: 'provider-model', messages: [], speed: 'fast' },
        metadata: {
          plexus_metadata: { defaultServiceTier: 'standard' },
        } as UnifiedChatRequest['metadata'],
      }),
      route({
        config: overlayConfig({
          messages: {
            api: 'anthropic-messages',
            serviceTierMap: { priority: 'fast', standard: 'standard' },
          },
        }),
      }),
      'messages'
    );

    expect(outbound.speed).toBe('fast');
  });
});

describe('Responses configuration_update effort clamping', () => {
  beforeEach(() => {
    resolvePiAiModel = registerSpy(piAiRegistry, 'resolvePiAiModel');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('clamps unsupported minimal effort in configuration_update items to low without mutating input', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        id: 'gpt-6.2-sol',
        api: 'openai-responses',
        provider: 'openai',
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: 'xhigh',
          max: 'max',
        },
      })
    );

    const originalInput = [
      { type: 'configuration_update', reasoning: { effort: 'minimal' } },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'configuration_update', reasoning: { effort: 'high' } },
    ];
    const outbound = applyRegistryAutoCompat(
      {
        model: 'gpt-6.2-sol',
        input: originalInput,
        reasoning: { effort: 'high', summary: 'auto' },
      },
      request({
        incomingApiType: 'responses',
        reasoning: { effort: 'high', enabled: true },
      }),
      route({ provider: 'openai', model: 'gpt-6.2-sol' }),
      'responses'
    );

    expect(outbound.input[0]).toEqual({
      type: 'configuration_update',
      reasoning: { effort: 'low' },
    });
    expect(outbound.input[1]).toEqual(originalInput[1]);
    expect(outbound.input[2]).toEqual({
      type: 'configuration_update',
      reasoning: { effort: 'high' },
    });
    expect(originalInput[0]).toEqual({
      type: 'configuration_update',
      reasoning: { effort: 'minimal' },
    });
  });

  test('maps configuration_update effort through target thinkingLevelMap when defined', async () => {
    resolvePiAiModel.mockReturnValue(
      piModel({
        id: 'gpt-6.2-sol',
        api: 'openai-codex-responses',
        provider: 'openai-codex',
        thinkingLevelMap: {
          off: null,
          minimal: 'low',
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: 'xhigh',
          max: 'max',
        },
      })
    );

    const outbound = applyRegistryAutoCompat(
      {
        model: 'gpt-6.2-sol',
        input: [{ type: 'configuration_update', reasoning: { effort: 'minimal' } }],
        reasoning: { effort: 'high', summary: 'auto' },
      },
      request({
        incomingApiType: 'responses',
        reasoning: { effort: 'high', enabled: true },
      }),
      route({ provider: 'openai-codex', model: 'gpt-6.2-sol' }),
      'responses'
    );

    expect(outbound.input[0]).toEqual({
      type: 'configuration_update',
      reasoning: { effort: 'low' },
    });
  });

  test('clamps embedded-only configuration_update on an inline-quirks route with no top-level effort', () => {
    const config = ProviderConfigSchema.parse({
      api_base_url: { responses: 'https://example.test/v1' },
      api_key: 'test-key',
      auto_compat: true,
      pi_ai_quirks: {
        responses: {
          api: 'openai-responses',
          reasoning: true,
          thinkingLevelMap: {
            off: null,
            minimal: null,
            low: 'low',
            medium: 'medium',
            high: 'high',
          },
        },
      },
    });

    const outbound = applyRegistryAutoCompat(
      {
        model: 'provider-model',
        input: [{ type: 'configuration_update', reasoning: { effort: 'minimal' } }],
      },
      request({ incomingApiType: 'responses' }),
      route({ config, modelConfig: undefined }),
      'responses'
    );

    expect(resolvePiAiModel).not.toHaveBeenCalled();
    expect(outbound.reasoning).toBeUndefined();
    expect(outbound.input[0]).toEqual({
      type: 'configuration_update',
      reasoning: { effort: 'low' },
    });
  });

  test('skips projection when the builtin dialect cannot serve the target protocol', () => {
    // A pi-ai `meta` model is Responses-only, but a route can still advertise an
    // Anthropic Messages endpoint. Projecting the Responses dialect wrote
    // `reasoning`/`max_output_tokens`/`include` into a Messages body, and Meta
    // 400'd with `unknown parameter \`reasoning\``.
    resolvePiAiModel.mockReturnValue(
      piModel({
        id: 'muse-ember-1.1',
        api: 'openai-responses',
        thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: 'high' },
      })
    );
    const payload = {
      model: 'muse-ember-1.1',
      max_tokens: 32000,
      messages: [{ role: 'user', content: 'hello' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
    };

    const outbound = applyRegistryAutoCompat(
      payload,
      request({ incomingApiType: 'messages', originalBody: payload }),
      route({
        provider: 'meta',
        model: 'muse-ember-1.1',
        config: {
          api_base_url: { messages: 'https://api.meta.ai/v1' },
          api_key: 'test-key',
          auto_compat: true,
          pi_ai_provider: 'meta',
        } as any,
      }),
      'messages'
    );

    expect(outbound).toBe(payload);
    expect(outbound.reasoning).toBeUndefined();
    expect(outbound.include).toBeUndefined();
    expect(outbound.max_output_tokens).toBeUndefined();
  });
});
