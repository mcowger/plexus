import { afterAll, afterEach, beforeAll, describe, expect, jest, spyOn, test } from 'bun:test';
import path from 'path';

import { advanceTimersByTimeAsync, asFetch } from '../../../test/test-utils';
import type { MetadataOverrides, ModelConfig, ProviderConfig } from '../../config';
import {
  mergeOverrides,
  ModelMetadataManager,
  resolveModelMetadata,
} from '../models/model-metadata-manager';
import type { NormalizedModelMetadata } from '../models/model-metadata-manager';

const FIXTURES = path.join(__dirname, '../../utils/__tests__/fixtures');

const openrouterFixture = path.join(FIXTURES, 'openrouter-metadata-sample.json');
const modelsDevFixture = path.join(FIXTURES, 'models-dev-sample.json');
const catwalkFixture = path.join(FIXTURES, 'catwalk-sample.json');

// Reset the singleton between test suites so each describe block gets a fresh instance
afterAll(() => {
  ModelMetadataManager.resetForTesting();
});

afterEach(() => {
  jest.useRealTimers();
});

// ─── OpenRouter ──────────────────────────────────────────────────

describe('ModelMetadataManager – OpenRouter source', () => {
  let mgr: ModelMetadataManager;

  beforeAll(async () => {
    ModelMetadataManager.resetForTesting();
    mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterFixture,
      // skip other sources so maps stay empty
      modelsDev: '/dev/null-nonexistent',
      catwalk: '/dev/null-nonexistent',
    });
  });

  test('isInitialized returns true for openrouter after load', () => {
    expect(mgr.isInitialized('openrouter')).toBe(true);
  });

  test('isInitialized returns false for unloaded sources', () => {
    expect(mgr.isInitialized('models.dev')).toBe(false);
    expect(mgr.isInitialized('catwalk')).toBe(false);
  });

  test('getMetadata returns correct model for openrouter', () => {
    const meta = mgr.getMetadata('openrouter', 'anthropic/claude-3.5-sonnet');
    expect(meta).toBeDefined();
    expect(meta!.id).toBe('anthropic/claude-3.5-sonnet');
    expect(meta!.name).toBe('Anthropic: Claude 3.5 Sonnet');
    expect(meta!.context_length).toBe(200000);
    expect(meta!.description).toContain('Claude 3.5 Sonnet');
  });

  test('getMetadata returns pricing as per-token strings', () => {
    const meta = mgr.getMetadata('openrouter', 'anthropic/claude-3.5-sonnet');
    expect(meta!.pricing?.prompt).toBe('0.000003');
    expect(meta!.pricing?.completion).toBe('0.000015');
    expect(meta!.pricing?.input_cache_read).toBe('0.0000003');
  });

  test('getMetadata returns architecture with modalities', () => {
    const meta = mgr.getMetadata('openrouter', 'openai/gpt-4.1-nano');
    expect(meta!.architecture?.modality).toBe('text+image->text');
    expect(meta!.architecture?.input_modalities).toContain('text');
    expect(meta!.architecture?.input_modalities).toContain('image');
    expect(meta!.architecture?.output_modalities).toContain('text');
  });

  test('getMetadata preserves non-text OpenRouter modalities', () => {
    const meta = mgr.getMetadata('openrouter', 'openai/gpt-audio');
    expect(meta).toBeDefined();
    expect(meta!.architecture?.modality).toBe('text+audio->text+audio');
    expect(meta!.architecture?.input_modalities).toContain('audio');
    expect(meta!.architecture?.output_modalities).toContain('audio');
  });

  test('getMetadata returns supported_parameters', () => {
    const meta = mgr.getMetadata('openrouter', 'openai/gpt-4.1-nano');
    expect(meta!.supported_parameters).toContain('temperature');
    expect(meta!.supported_parameters).toContain('tools');
  });

  test('getMetadata returns top_provider', () => {
    const meta = mgr.getMetadata('openrouter', 'openai/gpt-4.1-nano');
    expect(meta!.top_provider?.context_length).toBe(1000000);
    expect(meta!.top_provider?.max_completion_tokens).toBe(32768);
  });

  test('getMetadata returns undefined for unknown path', () => {
    const meta = mgr.getMetadata('openrouter', 'nonexistent/model');
    expect(meta).toBeUndefined();
  });

  test('getMetadata returns undefined when querying wrong source', () => {
    // openrouter path shouldn't be found in models.dev map
    const meta = mgr.getMetadata('models.dev', 'anthropic/claude-3.5-sonnet');
    expect(meta).toBeUndefined();
  });

  test('search returns results matching substring', () => {
    const results = mgr.search('openrouter', 'claude');
    expect(results.length).toBeGreaterThan(0);
    expect(
      results.every(
        (r) => r.id.toLowerCase().includes('claude') || r.name.toLowerCase().includes('claude')
      )
    ).toBe(true);
  });

  test('search matches OpenRouter architecture modalities', () => {
    const results = mgr.search('openrouter', 'audio');
    expect(results.map((r) => r.id)).toContain('openai/gpt-audio');
  });

  test('search matches OpenRouter descriptions', () => {
    const results = mgr.search('openrouter', 'transcribe');
    expect(results.map((r) => r.id)).toContain('mistralai/voxtral-small-24b-2507');
  });

  test('search is case-insensitive', () => {
    const lower = mgr.search('openrouter', 'claude');
    const upper = mgr.search('openrouter', 'CLAUDE');
    expect(lower.map((r) => r.id).sort()).toEqual(upper.map((r) => r.id).sort());
  });

  test('search with empty query returns all models', () => {
    const all = mgr.search('openrouter', '');
    expect(all.length).toBe(mgr.getAllIds('openrouter').length);
  });

  test('search returns empty array for no matches', () => {
    const results = mgr.search('openrouter', 'zznotarealmodel9999');
    expect(results).toEqual([]);
  });

  test('search respects limit', () => {
    const results = mgr.search('openrouter', '', 1);
    expect(results.length).toBe(1);
  });

  test('getAllIds returns all loaded model paths', () => {
    const ids = mgr.getAllIds('openrouter');
    expect(ids).toContain('anthropic/claude-3.5-sonnet');
    expect(ids).toContain('openai/gpt-4.1-nano');
    expect(ids).toContain('google/gemini-pro');
  });

  test('loadAll merges OpenRouter embeddings and videos catalog endpoints', async () => {
    ModelMetadataManager.resetForTesting();
    const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/api/v1/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o', name: 'GPT-4o' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/v1/embeddings/models')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'google/gemini-embedding-2',
                  name: 'Google: Gemini Embedding 2',
                  description: 'Multimodal embedding model',
                  context_length: 8192,
                  architecture: {
                    modality: 'text+image+file+audio+video->embeddings',
                    input_modalities: ['text', 'image', 'file', 'audio', 'video'],
                    output_modalities: ['embeddings'],
                    tokenizer: 'Gemini',
                    instruct_type: null,
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/v1/videos/models')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'google/veo-3.1-fast',
                  name: 'Google: Veo 3.1 Fast',
                  description: 'Video generation model',
                  supported_durations: [4, 6, 8],
                  supported_resolutions: ['720p', '1080p'],
                  supported_aspect_ratios: ['16:9', '9:16'],
                  supported_frame_images: ['first_frame'],
                  generate_audio: true,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404, statusText: 'Not Found' });
      })
    );

    const manager = ModelMetadataManager.getInstance();
    await manager.loadAll({
      openrouter: 'https://openrouter.ai/api/v1/models',
      modelsDev: '/dev/null-nonexistent',
      catwalk: '/dev/null-nonexistent',
    });

    expect(manager.getAllIds('openrouter')).toEqual([
      'openai/gpt-4o',
      'google/gemini-embedding-2',
      'google/veo-3.1-fast',
    ]);
    expect(manager.search('openrouter', 'embed').map((r) => r.id)).toContain(
      'google/gemini-embedding-2'
    );
    expect(manager.search('openrouter', 'video').map((r) => r.id)).toContain('google/veo-3.1-fast');
    expect(manager.getMetadata('openrouter', 'google/veo-3.1-fast')?.architecture).toEqual({
      modality: 'text+image->video+audio',
      input_modalities: ['text', 'image'],
      output_modalities: ['video', 'audio'],
    });
    expect(manager.getMetadata('openrouter', 'google/veo-3.1-fast')?.video).toEqual({
      supported_durations: [4, 6, 8],
      supported_resolutions: ['720p', '1080p'],
      supported_aspect_ratios: ['16:9', '9:16'],
      supported_sizes: undefined,
      supported_frame_images: ['first_frame'],
      generate_audio: true,
    });
  });

  test('loadAll merges OpenRouter images catalog descriptors onto base entries', async () => {
    ModelMetadataManager.resetForTesting();
    const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/api/v1/images/models')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'bytedance-seed/seedream-4.5',
                  name: 'Seedream 4.5',
                  supported_parameters: {
                    resolution: { type: 'enum', values: ['1K', '2K'] },
                    aspect_ratio: { type: 'enum', values: ['16:9', '1:1'] },
                    n: { type: 'range', min: 1, max: 4 },
                    seed: { type: 'boolean' },
                    bogus: { type: 'unrecognized' },
                  },
                  supports_streaming: false,
                },
                {
                  id: 'black-forest-labs/flux-2',
                  name: 'Flux 2',
                  supported_parameters: {
                    input_references: { type: 'range', min: 0, max: 10 },
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/v1/models')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'bytedance-seed/seedream-4.5',
                  name: 'Seedream 4.5',
                  context_length: 131072,
                  pricing: { prompt: '0.000001', completion: '0.000002' },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404, statusText: 'Not Found' });
      })
    );

    const manager = ModelMetadataManager.getInstance();
    await manager.loadAll({
      openrouter: 'https://openrouter.ai/api/v1/models',
      modelsDev: '/dev/null-nonexistent',
      catwalk: '/dev/null-nonexistent',
    });

    const seedream = manager.getMetadata('openrouter', 'bytedance-seed/seedream-4.5');
    expect(seedream?.image?.supported_parameters).toEqual({
      resolution: { type: 'enum', values: ['1K', '2K'] },
      aspect_ratio: { type: 'enum', values: ['16:9', '1:1'] },
      n: { type: 'range', min: 1, max: 4 },
      seed: { type: 'boolean' },
    });
    expect(seedream?.image?.supports_streaming).toBe(false);
    // Base `/models` fields survive the media-catalog merge.
    expect(seedream?.context_length).toBe(131072);
    expect(seedream?.pricing?.prompt).toBe('0.000001');
    expect(seedream?.supported_parameters).toContain('aspect_ratio');

    const flux = manager.getMetadata('openrouter', 'black-forest-labs/flux-2');
    expect(flux?.architecture).toEqual({
      modality: 'text+image->image',
      input_modalities: ['text', 'image'],
      output_modalities: ['image'],
    });
    fetchMock.mockRestore();
  });
});

// ─── models.dev ───────────────────────────────────

describe('ModelMetadataManager – models.dev source', () => {
  let mgr: ModelMetadataManager;

  beforeAll(async () => {
    ModelMetadataManager.resetForTesting();
    mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: '/dev/null-nonexistent',
      modelsDev: modelsDevFixture,
      catwalk: '/dev/null-nonexistent',
    });
  });

  test('isInitialized returns true for models.dev after load', () => {
    expect(mgr.isInitialized('models.dev')).toBe(true);
  });

  test('getMetadata returns correct model using dot-notation path', () => {
    const meta = mgr.getMetadata('models.dev', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta).toBeDefined();
    expect(meta!.id).toBe('anthropic.claude-3-5-haiku-20241022');
    expect(meta!.name).toBe('Claude Haiku 3.5');
    expect(meta!.context_length).toBe(200000);
  });

  test('getMetadata normalizes cost: input 0.8 $/M → "0.0000008" $/token', () => {
    const meta = mgr.getMetadata('models.dev', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.pricing?.prompt).toBe(String(0.8 / 1_000_000));
    expect(meta!.pricing?.completion).toBe(String(4 / 1_000_000));
  });

  test('getMetadata normalizes cache_read pricing', () => {
    const meta = mgr.getMetadata('models.dev', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.pricing?.input_cache_read).toBe(String(0.08 / 1_000_000));
  });

  test('normalizes nested models.dev context tier cutoffs', () => {
    const meta = mgr.getMetadata('models.dev', 'openrouter.openai/gpt-6-sol');
    expect(meta!.pricing?.tiers).toEqual([
      {
        input_tokens_above: 272000,
        prompt: String(4 / 1_000_000),
        completion: String(15 / 1_000_000),
        input_cache_read: String(0.4 / 1_000_000),
        input_cache_write: String(5 / 1_000_000),
      },
    ]);
  });

  test('getMetadata includes modalities from models.dev', () => {
    const meta = mgr.getMetadata('models.dev', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.architecture?.input_modalities).toContain('text');
    expect(meta!.architecture?.input_modalities).toContain('image');
    expect(meta!.architecture?.output_modalities).toContain('text');
  });

  test('getMetadata infers supported_parameters from capabilities', () => {
    const meta = mgr.getMetadata('models.dev', 'anthropic.claude-3-5-haiku-20241022');
    // tool_call=true → tools and tool_choice
    expect(meta!.supported_parameters).toContain('tools');
    expect(meta!.supported_parameters).toContain('tool_choice');
    // temperature=true → temperature
    expect(meta!.supported_parameters).toContain('temperature');
    // reasoning=false → no reasoning param
    expect(meta!.supported_parameters).not.toContain('reasoning');
  });

  test('getMetadata includes reasoning param for models with reasoning=true', () => {
    const meta = mgr.getMetadata('models.dev', 'anthropic.claude-opus-4-20250514');
    expect(meta!.supported_parameters).toContain('reasoning');
  });

  test('getMetadata top_provider has context and output limits', () => {
    const meta = mgr.getMetadata('models.dev', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.top_provider?.max_completion_tokens).toBe(8192);
    expect(meta!.top_provider?.context_length).toBe(200000);
  });

  test('search works with models.dev dot-notation IDs', () => {
    const results = mgr.search('models.dev', 'anthropic');
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.id.startsWith('anthropic.'))).toBe(true);
  });

  test('getAllIds includes all models across providers', () => {
    const ids = mgr.getAllIds('models.dev');
    expect(ids).toContain('anthropic.claude-3-5-haiku-20241022');
    expect(ids).toContain('anthropic.claude-opus-4-20250514');
    expect(ids).toContain('openai.gpt-4.1-nano');
  });
});

// ─── Catwalk ─────────────────────────────────────────────

describe('ModelMetadataManager – Catwalk source', () => {
  let mgr: ModelMetadataManager;

  beforeAll(async () => {
    ModelMetadataManager.resetForTesting();
    mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: '/dev/null-nonexistent',
      modelsDev: '/dev/null-nonexistent',
      catwalk: catwalkFixture,
    });
  });

  test('isInitialized returns true for catwalk after load', () => {
    expect(mgr.isInitialized('catwalk')).toBe(true);
  });

  test('getMetadata returns correct model using dot-notation path', () => {
    const meta = mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta).toBeDefined();
    expect(meta!.id).toBe('anthropic.claude-3-5-haiku-20241022');
    expect(meta!.name).toBe('Claude 3.5 Haiku');
    expect(meta!.context_length).toBe(200000);
  });

  test('getMetadata normalizes cost: 0.8 $/M → "0.0000008" $/token', () => {
    const meta = mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.pricing?.prompt).toBe(String(0.8 / 1_000_000));
    expect(meta!.pricing?.completion).toBe(String(4 / 1_000_000));
  });

  test('getMetadata normalizes cached pricing from cost_per_1m_in_cached', () => {
    const meta = mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.pricing?.input_cache_read).toBe(String(1 / 1_000_000));
  });

  test('getMetadata includes text in input_modalities', () => {
    const meta = mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.architecture?.input_modalities).toContain('text');
  });

  test('getMetadata adds image to modalities when supports_attachments=true', () => {
    const meta = mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.architecture?.input_modalities).toContain('image');
  });

  test('getMetadata adds reasoning to supported_parameters when can_reason=true', () => {
    const meta = mgr.getMetadata('catwalk', 'anthropic.claude-opus-4-20250514');
    expect(meta!.supported_parameters).toContain('reasoning');
  });

  test('getMetadata does NOT add reasoning when can_reason=false', () => {
    const meta = mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.supported_parameters).not.toContain('reasoning');
  });

  test('getMetadata top_provider reflects context and max_tokens', () => {
    const meta = mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022');
    expect(meta!.top_provider?.context_length).toBe(200000);
    expect(meta!.top_provider?.max_completion_tokens).toBe(5000);
  });

  test('search finds models by provider prefix', () => {
    const results = mgr.search('catwalk', 'openai');
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.id.startsWith('openai.'))).toBe(true);
  });

  test('getAllIds includes models from all catwalk providers', () => {
    const ids = mgr.getAllIds('catwalk');
    expect(ids).toContain('anthropic.claude-3-5-haiku-20241022');
    expect(ids).toContain('anthropic.claude-opus-4-20250514');
    expect(ids).toContain('openai.gpt-4.1-mini');
  });
});

describe('ModelMetadataManager – limit normalization', () => {
  test('omits non-positive catalog limits instead of producing invalid overrides', async () => {
    ModelMetadataManager.resetForTesting();
    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(
        async () =>
          new Response(
            JSON.stringify({
              openai: {
                id: 'openai',
                models: {
                  'gpt-4o-mini-tts': {
                    id: 'gpt-4o-mini-tts',
                    name: 'GPT-4o Mini TTS',
                    limit: { context: 0, output: 0 },
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
      )
    );
    const manager = ModelMetadataManager.getInstance();

    await manager.loadAll({
      openrouter: '/dev/null-nonexistent',
      modelsDev: 'https://example.com/models.json',
      catwalk: '/dev/null-nonexistent',
    });

    const metadata = manager.getMetadata('models.dev', 'openai.gpt-4o-mini-tts');
    expect(metadata?.context_length).toBeUndefined();
    expect(metadata?.top_provider).toBeUndefined();
  });
});

// ─── Error handling ─────────────────────────────────────────

describe('ModelMetadataManager – error handling', () => {
  test('loadAll does not throw when sources are missing files', async () => {
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();
    // Should not throw — errors are logged and gracefully swallowed
    await expect(
      mgr.loadAll({
        openrouter: '/nonexistent/path/openrouter.json',
        modelsDev: '/nonexistent/path/models-dev.json',
        catwalk: '/nonexistent/path/catwalk.json',
      })
    ).resolves.toBeUndefined();
  });

  test('isInitialized returns false when load failed', async () => {
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: '/nonexistent/path.json',
      modelsDev: '/nonexistent/path.json',
      catwalk: '/nonexistent/path.json',
    });
    expect(mgr.isInitialized('openrouter')).toBe(false);
    expect(mgr.isInitialized('models.dev')).toBe(false);
    expect(mgr.isInitialized('catwalk')).toBe(false);
  });

  test('search returns empty array when source not initialized', async () => {
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();
    const results = mgr.search('openrouter', 'claude');
    expect(results).toEqual([]);
  });

  test('getMetadata returns undefined when source not initialized', async () => {
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();
    const meta = mgr.getMetadata('openrouter', 'anthropic/claude-3.5-sonnet');
    expect(meta).toBeUndefined();
  });

  test('failed refresh preserves the previously loaded metadata', async () => {
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();

    await mgr.refreshAll({
      openrouter: openrouterFixture,
      modelsDev: '/dev/null-nonexistent',
      catwalk: '/dev/null-nonexistent',
    });

    const before = mgr.getMetadata('openrouter', 'anthropic/claude-3.5-sonnet');
    expect(before?.name).toBe('Anthropic: Claude 3.5 Sonnet');

    const result = await mgr.refreshAll({
      openrouter: '/nonexistent/path/openrouter.json',
      modelsDev: '/dev/null-nonexistent',
      catwalk: '/dev/null-nonexistent',
    });

    expect(result.hadErrors).toBe(true);
    expect(result.sources.openrouter.initialized).toBe(true);
    expect(result.sources.openrouter.count).toBeGreaterThan(0);
    expect(result.sources.openrouter.count).toBe(mgr.getAllIds('openrouter').length);
    expect(mgr.getMetadata('openrouter', 'anthropic/claude-3.5-sonnet')).toEqual(before);
  });

  test('empty models.dev refresh preserves the previously loaded metadata', async () => {
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();

    await mgr.refreshAll({
      openrouter: '/dev/null-nonexistent',
      modelsDev: modelsDevFixture,
      catwalk: '/dev/null-nonexistent',
    });

    const before = mgr.getMetadata('models.dev', 'anthropic.claude-3-5-haiku-20241022');
    expect(before?.name).toBe('Claude Haiku 3.5');

    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(
        async () =>
          new Response(JSON.stringify({ anthropic: { models: {} } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      )
    );

    const result = await mgr.refreshAll({
      modelsDev: 'https://example.com/models-dev-empty.json',
    });

    expect(result.hadErrors).toBe(true);
    expect(result.sources.modelsDev.initialized).toBe(true);
    expect(result.sources.modelsDev.count).toBe(mgr.getAllIds('models.dev').length);
    expect(mgr.getMetadata('models.dev', 'anthropic.claude-3-5-haiku-20241022')).toEqual(before);
  });

  test('empty catwalk refresh preserves the previously loaded metadata', async () => {
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();

    await mgr.refreshAll({
      openrouter: '/dev/null-nonexistent',
      modelsDev: '/dev/null-nonexistent',
      catwalk: catwalkFixture,
    });

    const before = mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022');
    expect(before?.name).toBe('Claude 3.5 Haiku');

    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(
        async () =>
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      )
    );

    const result = await mgr.refreshAll({
      catwalk: 'https://example.com/catwalk-empty.json',
    });

    expect(result.hadErrors).toBe(true);
    expect(result.sources.catwalk.initialized).toBe(true);
    expect(result.sources.catwalk.count).toBe(mgr.getAllIds('catwalk').length);
    expect(mgr.getMetadata('catwalk', 'anthropic.claude-3-5-haiku-20241022')).toEqual(before);
  });

  test('startAutoRefresh schedules refresh every 60 minutes', async () => {
    jest.useFakeTimers();
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();

    const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async (_input: string | URL | Request) => {
        return new Response(
          JSON.stringify({
            data: [{ id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini' }],
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      })
    );

    await mgr.refreshAll({
      openrouter: 'https://example.com/openrouter.json',
      modelsDev: 'https://example.com/models-dev.json',
      catwalk: 'https://example.com/catwalk.json',
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);

    mgr.startAutoRefresh(60);
    await advanceTimersByTimeAsync(60 * 60 * 1000 + 1);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    mgr.stopAutoRefresh();
  });
});

// ─── Singleton ───────────────────────────────────────────────────

describe('ModelMetadataManager – singleton', () => {
  test('getInstance returns the same instance', () => {
    ModelMetadataManager.resetForTesting();
    const a = ModelMetadataManager.getInstance();
    const b = ModelMetadataManager.getInstance();
    expect(a).toBe(b);
  });

  test('resetForTesting creates a fresh instance', async () => {
    ModelMetadataManager.resetForTesting();
    const mgr = ModelMetadataManager.getInstance();
    await mgr.loadAll({
      openrouter: openrouterFixture,
      modelsDev: '/dev/null-nonexistent',
      catwalk: '/dev/null-nonexistent',
    });
    expect(mgr.isInitialized('openrouter')).toBe(true);

    ModelMetadataManager.resetForTesting();
    const mgr2 = ModelMetadataManager.getInstance();
    expect(mgr2.isInitialized('openrouter')).toBe(false);
    expect(mgr2).not.toBe(mgr);
  });
});

// ─── mergeOverrides ─────────────────────────────────────────────

describe('mergeOverrides', () => {
  const base: NormalizedModelMetadata = {
    id: 'openai/gpt-4',
    name: 'GPT-4',
    description: 'Catalog description',
    context_length: 8192,
    pricing: {
      prompt: '0.00003',
      completion: '0.00006',
      input_cache_read: '0.0000015',
    },
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'cl100k_base',
    },
    supported_parameters: ['temperature', 'tools'],
    top_provider: { context_length: 8192, max_completion_tokens: 4096 },
  };

  test('returns base unchanged when overrides is undefined', () => {
    expect(mergeOverrides(base, undefined)).toEqual(base);
  });

  test('scalar overrides replace catalog values', () => {
    const out = mergeOverrides(base, { name: 'My GPT-4', context_length: 16384 })!;
    expect(out.name).toBe('My GPT-4');
    expect(out.context_length).toBe(16384);
    // Untouched fields still come from catalog
    expect(out.description).toBe('Catalog description');
  });

  test('partial pricing override merges with catalog pricing', () => {
    const out = mergeOverrides(base, { pricing: { prompt: '0.00001' } })!;
    expect(out.pricing?.prompt).toBe('0.00001');
    // Siblings preserved
    expect(out.pricing?.completion).toBe('0.00006');
    expect(out.pricing?.input_cache_read).toBe('0.0000015');
  });

  test('partial architecture override merges with catalog architecture', () => {
    const out = mergeOverrides(base, { architecture: { tokenizer: 'custom-bpe' } })!;
    expect(out.architecture?.tokenizer).toBe('custom-bpe');
    expect(out.architecture?.input_modalities).toEqual(['text']);
  });

  test('supported_parameters array replaces entirely', () => {
    const out = mergeOverrides(base, { supported_parameters: ['reasoning'] })!;
    expect(out.supported_parameters).toEqual(['reasoning']);
  });

  test('image overrides build capabilities and merge partially', () => {
    const image = {
      supported_parameters: {
        size: { type: 'enum' as const, values: ['1536x1536', '2048x2048'] },
        n: { type: 'range' as const, min: 1, max: 1 },
      },
      supports_streaming: true,
    };
    const built = mergeOverrides(base, { image })!;
    expect(built.image).toEqual(image);

    const withBaseImage: NormalizedModelMetadata = {
      ...base,
      image: { supported_parameters: { size: { type: 'enum', values: ['1024x1024'] } } },
    };
    const merged = mergeOverrides(withBaseImage, { image: { supports_streaming: false } })!;
    expect(merged.image).toEqual({
      supported_parameters: { size: { type: 'enum', values: ['1024x1024'] } },
      supports_streaming: false,
    });
  });

  test('modality arrays replace entirely when present', () => {
    const out = mergeOverrides(base, {
      architecture: { input_modalities: ['text', 'image', 'audio'] },
    })!;
    expect(out.architecture?.input_modalities).toEqual(['text', 'image', 'audio']);
    // Output modalities untouched
    expect(out.architecture?.output_modalities).toEqual(['text']);
  });

  test('custom source — undefined base + full overrides builds result from overrides alone', () => {
    const overrides: MetadataOverrides = {
      name: 'My Custom',
      context_length: 2048,
      pricing: { prompt: '0', completion: '0' },
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      supported_parameters: [],
      top_provider: { max_completion_tokens: 1024 },
    };
    const out = mergeOverrides(undefined, overrides)!;
    expect(out.name).toBe('My Custom');
    expect(out.context_length).toBe(2048);
    expect(out.pricing?.prompt).toBe('0');
    expect(out.top_provider?.max_completion_tokens).toBe(1024);
  });

  test('undefined base with empty overrides returns undefined', () => {
    expect(mergeOverrides(undefined, {})).toBeUndefined();
  });

  test('overrides do not mutate the base object', () => {
    const snapshot = JSON.parse(JSON.stringify(base));
    mergeOverrides(base, {
      pricing: { prompt: '0.5' },
      architecture: { tokenizer: 'custom' },
    });
    expect(base).toEqual(snapshot);
  });
});

describe('resolveModelMetadata', () => {
  test('automatically resolves an exact catalog entry from provider canonical hints', async () => {
    ModelMetadataManager.resetForTesting();
    const manager = ModelMetadataManager.getInstance();
    await manager.loadAll({
      openrouter: '/dev/null-nonexistent',
      modelsDev: modelsDevFixture,
      catwalk: '/dev/null-nonexistent',
    });

    const modelConfig = {
      target_groups: [
        {
          name: 'default',
          selector: 'random',
          targets: [{ provider: 'company-proxy', model: 'sonnet' }],
        },
      ],
    } as unknown as ModelConfig;
    const providers = {
      'company-proxy': {
        pi_ai_provider: 'anthropic',
        models: {
          sonnet: {
            pi_ai_model_id: 'claude-3-5-haiku-20241022',
            pricing: { source: 'simple', input: 0, output: 0 },
          },
        },
      },
    } as unknown as Record<string, ProviderConfig>;

    const resolved = resolveModelMetadata('claude', modelConfig, providers, manager);

    expect(resolved?.source).toBe('models.dev');
    expect(resolved?.sourcePath).toBe('anthropic.claude-3-5-haiku-20241022');
    expect(resolved?.metadata.context_length).toBe(200000);
  });

  test('overrides catalog text output for embeddings aliases', async () => {
    ModelMetadataManager.resetForTesting();
    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(
        async () =>
          new Response(
            JSON.stringify({
              openai: {
                id: 'openai',
                models: {
                  'text-embedding-3-small': {
                    id: 'text-embedding-3-small',
                    name: 'Text Embedding 3 Small',
                    modalities: { input: ['text', 'image'], output: ['text'] },
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
      )
    );
    const manager = ModelMetadataManager.getInstance();
    await manager.loadAll({
      openrouter: '/dev/null-nonexistent',
      modelsDev: 'https://example.com/models.json',
      catwalk: '/dev/null-nonexistent',
    });
    const modelConfig = {
      type: 'embeddings',
      target_groups: [
        {
          name: 'default',
          selector: 'random',
          targets: [{ provider: 'openai', model: 'text-embedding-3-small' }],
        },
      ],
    } as unknown as ModelConfig;

    const resolved = resolveModelMetadata('text-embedding-3-small', modelConfig, {}, manager);

    expect(resolved?.source).toBe('models.dev');
    expect(resolved?.metadata.architecture).toMatchObject({
      modality: 'text+image->embeddings',
      input_modalities: ['text', 'image'],
      output_modalities: ['embeddings'],
    });
  });

  test('falls back to conservative name and modality heuristics', () => {
    ModelMetadataManager.resetForTesting();
    const modelConfig = {
      target_groups: [
        {
          name: 'default',
          selector: 'random',
          targets: [{ provider: 'openai', model: 'text-embedding-3-small' }],
        },
      ],
    } as unknown as ModelConfig;

    const resolved = resolveModelMetadata('embeddings', modelConfig);

    expect(resolved?.source).toBe('heuristic');
    expect(resolved?.metadata.name).toBe('Text Embedding 3 Small');
    expect(resolved?.metadata.architecture?.input_modalities).toEqual(['text']);
    expect(resolved?.metadata.architecture?.output_modalities).toEqual(['embeddings']);
    expect(resolved?.metadata.context_length).toBeUndefined();
    expect(resolved?.metadata.pricing).toBeUndefined();
  });

  test('normalizes Pi provider IDs to catalog vendors', async () => {
    ModelMetadataManager.resetForTesting();
    const manager = ModelMetadataManager.getInstance();
    await manager.loadAll({
      openrouter: '/dev/null-nonexistent',
      modelsDev: modelsDevFixture,
      catwalk: '/dev/null-nonexistent',
    });
    const modelConfig = {
      target_groups: [],
      pi_model: { provider: 'openai-codex', model_id: 'gpt-4.1-nano' },
    } as unknown as ModelConfig;

    const resolved = resolveModelMetadata('codex', modelConfig, {}, manager);

    expect(resolved?.source).toBe('models.dev');
    expect(resolved?.sourcePath).toBe('openai.gpt-4.1-nano');
  });

  test('applies auto overrides after inferred defaults', () => {
    const modelConfig = {
      target_groups: [],
      metadata: {
        source: 'auto',
        overrides: { name: 'Internal Model', context_length: 32000 },
      },
    } as unknown as ModelConfig;

    const resolved = resolveModelMetadata('internal-chat', modelConfig);

    expect(resolved?.metadata.name).toBe('Internal Model');
    expect(resolved?.metadata.context_length).toBe(32000);
    expect(resolved?.metadata.architecture?.output_modalities).toEqual(['text']);
  });

  test('applies image overrides on the heuristic path for non-catalog image models', () => {
    ModelMetadataManager.resetForTesting();
    const image = {
      supported_parameters: {
        size: { type: 'enum' as const, values: ['1536x1536', '2048x2048'] },
        n: { type: 'range' as const, min: 1, max: 1 },
      },
      supports_streaming: true,
    };
    const modelConfig = {
      type: 'image',
      target_groups: [
        {
          name: 'default',
          selector: 'random',
          targets: [{ provider: 'wokey', model: 'jimeng-seedream-5.5' }],
        },
      ],
      metadata: { source: 'auto', overrides: { image } },
    } as unknown as ModelConfig;

    const resolved = resolveModelMetadata('sd5.5', modelConfig);

    expect(resolved?.source).toBe('heuristic');
    expect(resolved?.metadata.image).toEqual(image);
    expect(resolved?.metadata.architecture?.output_modalities).toEqual(['image']);
  });

  test('returns no metadata when automatic enrichment is disabled', () => {
    const modelConfig = {
      target_groups: [],
      metadata: { source: 'disabled' },
    } as unknown as ModelConfig;

    expect(resolveModelMetadata('internal-chat', modelConfig)).toBeUndefined();
  });
});
