import { describe, expect, test } from 'bun:test';

import { VideoGenerationTransformerFactory } from '../../services/dispatch/video-transformer-factory';
import type { UnifiedVideoRequest } from '../../types/video';
import { VideoRequestValidationError } from '../../types/video';
import { loadVideoInput } from '../videos/media';
import { OpenAIVideoTransformer, resolutionFromSize } from '../videos/openai';
import { OpenRouterVideoTransformer } from '../videos/openrouter';
import { WokeyVideoTransformer } from '../videos/wokey';

const base: UnifiedVideoRequest = {
  model: 'test/model',
  prompt: 'a paper boat',
  dialect: 'openrouter',
  incomingApiType: 'videos:openrouter',
};

const ctx = { idempotencyKey: 'video_test-0001' };

describe('OpenRouterVideoTransformer', () => {
  const transformer = new OpenRouterVideoTransformer();

  test('routes first frames to frame_images and references to input_references', async () => {
    const request = await transformer.buildCreateRequest({
      ...base,
      inputs: [
        {
          role: 'first_frame',
          kind: 'image',
          source: { type: 'url', url: 'https://example.com/a.png' },
        },
        {
          role: 'reference',
          kind: 'image',
          source: { type: 'url', url: 'https://example.com/b.png' },
        },
      ],
    });

    expect(request.body).toEqual({
      model: 'test/model',
      prompt: 'a paper boat',
      frame_images: [
        {
          type: 'image_url',
          image_url: { url: 'https://example.com/a.png' },
          frame_type: 'first_frame',
        },
      ],
      input_references: [{ type: 'image_url', image_url: { url: 'https://example.com/b.png' } }],
    });
  });

  test('maps pending to queued and reads cost, outputs, and expiry from the poll response', () => {
    const update = transformer.parseStatusResponse({
      id: 'gen-1',
      status: 'completed',
      polling_url: 'https://openrouter.ai/api/v1/videos/gen-1',
      unsigned_urls: ['https://openrouter.ai/api/v1/videos/gen-1/content?index=0'],
      expires_at: 1_800_000_000,
      usage: { cost: 0.5 },
    });

    expect(update).toEqual({
      status: 'completed',
      outputCount: 1,
      error: undefined,
      cost: 0.5,
      expiresAt: 1_800_000_000_000,
    });
    expect(
      transformer.parseStatusResponse({
        id: 'gen-1',
        status: 'pending',
        polling_url: 'https://openrouter.ai/api/v1/videos/gen-1',
      }).status
    ).toBe('queued');
  });

  test('rejects Wokey-only mode with a 400', async () => {
    await expect(
      transformer.buildCreateRequest({ ...base, mode: 'image_to_video' })
    ).rejects.toBeInstanceOf(VideoRequestValidationError);
  });
});

describe('OpenRouterVideoTransformer uploads', () => {
  const transformer = new OpenRouterVideoTransformer();

  test.each([
    ['video', 'video/mp4'],
    ['audio', 'audio/mpeg'],
  ] as const)('rejects uploaded %s bytes with a 400', async (kind, mimeType) => {
    await expect(
      transformer.buildCreateRequest({
        ...base,
        inputs: [
          {
            role: 'reference',
            kind,
            source: { type: 'bytes', data: Buffer.from('media'), mimeType },
          },
        ],
      })
    ).rejects.toBeInstanceOf(VideoRequestValidationError);
  });

  test('sends uploaded image bytes as a data URL', async () => {
    const request = await transformer.buildCreateRequest({
      ...base,
      inputs: [
        {
          role: 'first_frame',
          kind: 'image',
          source: { type: 'bytes', data: Buffer.from('png'), mimeType: 'image/png' },
        },
      ],
    });
    expect(request.body).toMatchObject({
      frame_images: [
        {
          image_url: { url: `data:image/png;base64,${Buffer.from('png').toString('base64')}` },
        },
      ],
    });
  });
});

describe('WokeyVideoTransformer', () => {
  const transformer = new WokeyVideoTransformer();
  const wokeyRequest: UnifiedVideoRequest = {
    ...base,
    duration: 5,
    aspect_ratio: '16:9',
    resolution: '720p',
    dialect: 'openai',
    incomingApiType: 'videos:openai',
  };

  test('sends text-only jobs as JSON with the Idempotency-Key header', async () => {
    const request = await transformer.buildCreateRequest(wokeyRequest, ctx);

    expect(request).toEqual({
      method: 'POST',
      url: '/videos',
      body: {
        model: 'test/model',
        prompt: 'a paper boat',
        duration_seconds: 5,
        ratio: '16:9',
        video_resolution: '720p',
      },
      headers: { 'Idempotency-Key': 'video_test-0001' },
    });
  });

  test('uploads inline media as multipart fields named by role', async () => {
    const request = await transformer.buildCreateRequest(
      {
        ...wokeyRequest,
        mode: 'image_to_video',
        inputs: [
          {
            role: 'first_frame',
            kind: 'image',
            source: {
              type: 'url',
              url: 'data:image/png;base64,iVBORw0KGgo=',
            },
          },
        ],
      },
      ctx
    );

    expect(request.body).toBeInstanceOf(FormData);
    const form = request.body as FormData;
    expect(form.get('mode')).toBe('image_to_video');
    expect(form.get('image')).toBeInstanceOf(File);
  });

  test('derives first_last_frames from a first and last frame and names them by role', async () => {
    const frame = (role: 'first_frame' | 'last_frame') => ({
      role,
      kind: 'image' as const,
      source: { type: 'url' as const, url: 'data:image/png;base64,iVBORw0KGgo=' },
    });
    const request = await transformer.buildCreateRequest(
      { ...wokeyRequest, inputs: [frame('first_frame'), frame('last_frame')] },
      ctx
    );

    const form = request.body as FormData;
    expect(form.get('mode')).toBe('first_last_frames');
    expect(form.get('first_frame')).toBeInstanceOf(File);
    expect(form.get('last_frame')).toBeInstanceOf(File);
    expect(form.getAll('image')).toEqual([]);
  });

  test('derives image_to_video from a lone first frame sent without mode, as image', async () => {
    const request = await transformer.buildCreateRequest(
      {
        ...wokeyRequest,
        inputs: [
          {
            role: 'first_frame',
            kind: 'image',
            source: { type: 'url', url: 'data:image/png;base64,iVBORw0KGgo=' },
          },
        ],
      },
      ctx
    );

    const form = request.body as FormData;
    expect(form.get('mode')).toBe('image_to_video');
    expect(form.get('image')).toBeInstanceOf(File);
    expect(form.get('first_frame')).toBeNull();
  });

  test('derives multimodal_reference from reference images and repeats the image field', async () => {
    const reference = {
      role: 'reference' as const,
      kind: 'image' as const,
      source: { type: 'url' as const, url: 'data:image/png;base64,iVBORw0KGgo=' },
    };
    const request = await transformer.buildCreateRequest(
      { ...wokeyRequest, inputs: [reference, reference] },
      ctx
    );

    const form = request.body as FormData;
    expect(form.get('mode')).toBe('multimodal_reference');
    const images = form.getAll('image');
    expect(images).toHaveLength(2);
    expect(images.every((image) => image instanceof File)).toBe(true);
  });

  test('sends extra first frames as references instead of rejecting them', async () => {
    const frame = {
      role: 'first_frame' as const,
      kind: 'image' as const,
      source: { type: 'url' as const, url: 'data:image/png;base64,iVBORw0KGgo=' },
    };
    const request = await transformer.buildCreateRequest(
      { ...wokeyRequest, inputs: [frame, frame] },
      ctx
    );

    const form = request.body as FormData;
    expect(form.get('mode')).toBe('multimodal_reference');
    expect(form.getAll('image')).toHaveLength(2);
  });

  test('rejects fields Wokey cannot represent', async () => {
    await expect(
      transformer.buildCreateRequest({ ...wokeyRequest, seed: 7 }, ctx)
    ).rejects.toBeInstanceOf(VideoRequestValidationError);
  });
});

describe('OpenAIVideoTransformer', () => {
  const transformer = new OpenAIVideoTransformer();

  test('sends duration as the seconds string and passes size through', async () => {
    const request = await transformer.buildCreateRequest({
      ...base,
      duration: 8,
      size: '1280x720',
    });
    expect(request.body).toEqual({
      model: 'test/model',
      prompt: 'a paper boat',
      seconds: '8',
      size: '1280x720',
    });
  });

  test('derives size from resolution and aspect ratio', async () => {
    const landscape = await transformer.buildCreateRequest({
      ...base,
      resolution: '1080p',
      aspect_ratio: '16:9',
    });
    expect(landscape.body).toMatchObject({ size: '1920x1080' });

    const portrait = await transformer.buildCreateRequest({
      ...base,
      resolution: '720p',
      aspect_ratio: '9:16',
    });
    expect(portrait.body).toMatchObject({ size: '720x1280' });
  });

  test('rejects size combined with resolution, and unknown resolutions', async () => {
    const conflicting = transformer.buildCreateRequest({
      ...base,
      size: '1280x720',
      resolution: '720p',
    });
    await expect(conflicting).rejects.toBeInstanceOf(VideoRequestValidationError);

    const unknown = transformer.buildCreateRequest({ ...base, resolution: '999p' });
    await expect(unknown).rejects.toBeInstanceOf(VideoRequestValidationError);
  });

  test('rejects an upstream status it does not recognize', () => {
    expect(() => transformer.parseStatusResponse({ id: 'video_1', status: 'mystery' })).toThrow(
      VideoRequestValidationError
    );
  });
});

describe('resolutionFromSize', () => {
  test('maps a WxH size to the resolution tier of its short side', () => {
    expect(resolutionFromSize('1920x1080')).toBe('1080p');
    expect(resolutionFromSize('720x1280')).toBe('720p');
  });
});

describe('loadVideoInput SSRF guard', () => {
  test.each([
    'http://127.0.0.1/x.mp4',
    'http://10.1.2.3/x.mp4',
    'http://[fd00::1]/x.mp4',
    'http://[::ffff:10.0.0.1]/x.mp4',
    'http://169.254.169.254/latest/meta-data',
    'http://[64:ff9b::a00:1]/x.mp4',
    'http://[::127.0.0.1]/x.mp4',
  ])('refuses private address %s before any network call', async (url) => {
    await expect(
      loadVideoInput({ role: 'reference', kind: 'video', source: { type: 'url', url } })
    ).rejects.toThrow('private or loopback');
  });
});

describe('VideoGenerationTransformerFactory', () => {
  test('resolves each video target API type to its transformer', () => {
    expect(VideoGenerationTransformerFactory.getTransformer('openrouter-videos')).toBeInstanceOf(
      OpenRouterVideoTransformer
    );
    expect(VideoGenerationTransformerFactory.getTransformer('wokey-videos:v1')).toBeInstanceOf(
      WokeyVideoTransformer
    );
    expect(VideoGenerationTransformerFactory.getTransformer(' OpenAI-Videos ')).toBeInstanceOf(
      OpenAIVideoTransformer
    );
  });

  test('throws naming the unsupported type and the supported list', () => {
    expect(() => VideoGenerationTransformerFactory.getTransformer('chat')).toThrow(
      'Unsupported video target type: chat. Supported video targets are openrouter-videos, wokey-videos, openai-videos.'
    );
  });
});
