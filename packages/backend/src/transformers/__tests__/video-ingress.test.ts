import { describe, expect, it } from 'bun:test';

import { VideoRequestValidationError } from '../../types/video';
import { parseVideoCreateRequest } from '../videos/ingress';

const json = (body: unknown) => parseVideoCreateRequest({ kind: 'json', body });

function expectInvalid(fn: () => unknown, message: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(VideoRequestValidationError);
  expect((caught as VideoRequestValidationError).routingContext.statusCode).toBe(400);
  expect((caught as Error).message).toMatch(message);
}

describe('dialect detection', () => {
  it('parses an OpenRouter JSON body', () => {
    const body = {
      model: 'google/veo-3.1',
      prompt: 'a fox',
      duration: 8,
      resolution: '1080p',
      aspect_ratio: '16:9',
      generate_audio: true,
      seed: 7,
      user: 'u1',
      session_id: 's1',
      trace: { a: 1 },
    };
    const request = json(body);
    expect(request.dialect).toBe('openrouter');
    expect(request.incomingApiType).toBe('videos:openrouter');
    expect(request.originalBody).toBe(body);
    expect(request).toMatchObject({
      model: 'google/veo-3.1',
      prompt: 'a fox',
      duration: 8,
      resolution: '1080p',
      aspect_ratio: '16:9',
      generate_audio: true,
      seed: 7,
      user: 'u1',
    });
    expect(request).not.toHaveProperty('requestId');
    expect(request).not.toHaveProperty('metadata');
    expect(request.inputs).toBeUndefined();
  });

  it('parses an OpenAI Sora JSON body as the openai dialect', () => {
    const request = json({ model: 'sora-2', prompt: 'a fox', seconds: '4', size: '1280x720' });
    expect(request.dialect).toBe('openai');
    expect(request.incomingApiType).toBe('videos:openai');
    expect(request).toMatchObject({ model: 'sora-2', duration: 4, size: '1280x720' });
  });

  it('rejects an OpenAI-dialect JSON body without prompt', () => {
    expectInvalid(() => json({ model: 'sora-2', seconds: '4' }), /prompt/);
  });

  it('parses a Wokey JSON body as the openai dialect', () => {
    const request = json({
      model: 'wokey/seedance',
      prompt: 'a fox',
      duration_seconds: 5,
      ratio: '9:16',
      video_resolution: '720p',
      mode: 'text_to_video',
    });
    expect(request).toMatchObject({
      dialect: 'openai',
      duration: 5,
      aspect_ratio: '9:16',
      resolution: '720p',
      mode: 'text_to_video',
    });
  });

  it('treats a body made only of shared fields as the OpenAI/Sora dialect', () => {
    expect(json({ model: 'm', prompt: 'p' }).dialect).toBe('openai');
    expect(json({ model: 'm', prompt: 'p', size: '1280x720' }).dialect).toBe('openai');
    expect(json({ model: 'm', prompt: 'p', duration: 5, resolution: '720p' })).toMatchObject({
      dialect: 'openai',
      incomingApiType: 'videos:openai',
    });
  });

  it.each([
    ['frame_images', { frame_images: [] }],
    ['input_references', { input_references: [] }],
    ['provider', { provider: { only: ['a'] } }],
    ['session_id', { session_id: 's' }],
    ['trace', { trace: { trace_id: 't' } }],
  ])('treats a body with the OpenRouter-only field %s as OpenRouter', (_field, extra) => {
    expect(json({ model: 'm', prompt: 'p', ...extra }).dialect).toBe('openrouter');
  });

  it('parses multipart as the openai dialect with typed fields', () => {
    const request = parseVideoCreateRequest({
      kind: 'multipart',
      fields: {
        model: 'wokey/wan',
        prompt: 'a fox',
        duration_seconds: '6',
        ratio: '16:9',
        video_resolution: '1080p',
        generate_audio: 'false',
        seed: '42',
      },
      files: [],
    });
    expect(request).toMatchObject({
      dialect: 'openai',
      incomingApiType: 'videos:openai',
      duration: 6,
      aspect_ratio: '16:9',
      resolution: '1080p',
      generate_audio: false,
      seed: 42,
    });
    expect(request.originalBody).toEqual({
      fields: expect.objectContaining({ model: 'wokey/wan' }),
      files: [],
    });
  });

  it('rejects a body that mixes OpenRouter and OpenAI markers, listing both dialects', () => {
    expectInvalid(
      () => json({ model: 'm', prompt: 'p', frame_images: [], seconds: 4 }),
      /openrouter: .*seconds.*; openai: .*frame_images/
    );
  });

  it('rejects an unknown key', () => {
    expectInvalid(() => json({ model: 'm', prompt: 'p', bogus: 1 }), /Unrecognized key/);
  });

  it('rejects a non-object body', () => {
    expectInvalid(() => json(['model']), /must be a JSON object/);
  });

  it('rejects callback_url in JSON and multipart', () => {
    expectInvalid(
      () => json({ model: 'm', prompt: 'p', callback_url: 'https://x.test' }),
      /^callback_url is not supported$/
    );
    expectInvalid(
      () =>
        parseVideoCreateRequest({
          kind: 'multipart',
          fields: { model: 'm', prompt: 'p', callback_url: 'https://x.test' },
          files: [],
        }),
      /^callback_url is not supported$/
    );
  });

  it('rejects out-of-scope OpenRouter fields and provider.sort', () => {
    expectInvalid(() => json({ model: 'm', prompt: 'p', task: 'x' }), /task/);
    expectInvalid(() => json({ model: 'm', prompt: 'p', provider: { sort: 'price' } }), /sort/);
  });
});

describe('field normalization', () => {
  it.each([[{ seconds: '5' }], [{ seconds: 5 }], [{ duration_seconds: 5 }], [{ duration: 5 }]])(
    'normalizes duration alias %j to an integer duration',
    (aliases) => {
      expect(json({ model: 'm', prompt: 'p', ...aliases }).duration).toBe(5);
    }
  );

  it('accepts the same duration spelled twice', () => {
    expect(json({ model: 'm', prompt: 'p', seconds: '5', duration_seconds: 5 }).duration).toBe(5);
  });

  it('rejects conflicting duration aliases', () => {
    expectInvalid(
      () => json({ model: 'm', prompt: 'p', seconds: '5', duration_seconds: 6 }),
      /Conflicting values for duration: seconds=5, duration_seconds=6/
    );
  });

  it('rejects a non-integer or non-positive seconds value', () => {
    expectInvalid(() => json({ model: 'm', prompt: 'p', seconds: '5.5' }), /seconds/);
    expectInvalid(() => json({ model: 'm', prompt: 'p', seconds: 0 }), /seconds/);
  });

  it('normalizes ratio and aspect_ratio to aspect_ratio', () => {
    expect(json({ model: 'm', prompt: 'p', ratio: '9:16' }).aspect_ratio).toBe('9:16');
    expect(json({ model: 'm', prompt: 'p', aspect_ratio: '1:1' }).aspect_ratio).toBe('1:1');
    expectInvalid(
      () => json({ model: 'm', prompt: 'p', ratio: '9:16', aspect_ratio: '1:1' }),
      /Conflicting values for aspect_ratio/
    );
  });

  it('normalizes video_resolution and resolution to resolution', () => {
    expect(json({ model: 'm', prompt: 'p', video_resolution: '720p' }).resolution).toBe('720p');
    expect(json({ model: 'm', prompt: 'p', resolution: '4K' }).resolution).toBe('4K');
    expectInvalid(
      () => json({ model: 'm', prompt: 'p', video_resolution: '720p', resolution: '1080p' }),
      /Conflicting values for resolution/
    );
  });

  it('rejects a malformed size', () => {
    expectInvalid(() => json({ model: 'm', prompt: 'p', size: '720p' }), /size/);
  });

  it('passes OpenRouter provider preferences through', () => {
    const request = json({
      model: 'm',
      prompt: 'p',
      provider: { only: ['a'], ignore: ['b'], order: ['c'], options: { a: { x: 1 } } },
    });
    expect(request.provider).toEqual({
      only: ['a'],
      ignore: ['b'],
      order: ['c'],
      options: { a: { x: 1 } },
    });
  });
});

describe('input role mapping', () => {
  it('maps OpenRouter frame_images and input_references', () => {
    const request = json({
      model: 'm',
      prompt: 'p',
      frame_images: [
        {
          type: 'image_url',
          image_url: { url: 'https://a.test/first.png' },
          frame_type: 'first_frame',
        },
        {
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,AAAA' },
          frame_type: 'last_frame',
        },
      ],
      input_references: [
        { type: 'image_url', image_url: { url: 'https://a.test/r1.png' } },
        { type: 'image_url', image_url: { url: 'https://a.test/r2.png' } },
        { type: 'video_url', video_url: { url: 'https://a.test/v.mp4' } },
      ],
    });
    expect(request.inputs).toEqual([
      {
        role: 'first_frame',
        kind: 'image',
        source: { type: 'url', url: 'https://a.test/first.png' },
      },
      {
        role: 'last_frame',
        kind: 'image',
        source: { type: 'url', url: 'data:image/png;base64,AAAA' },
      },
      { role: 'reference', kind: 'image', source: { type: 'url', url: 'https://a.test/r1.png' } },
      { role: 'reference', kind: 'image', source: { type: 'url', url: 'https://a.test/r2.png' } },
      { role: 'reference', kind: 'video', source: { type: 'url', url: 'https://a.test/v.mp4' } },
    ]);
  });

  it('rejects a non-http media URL', () => {
    expectInvalid(
      () =>
        json({
          model: 'm',
          prompt: 'p',
          input_references: [{ type: 'image_url', image_url: { url: 'file:///etc/passwd' } }],
        }),
      /must be an http\(s\) or data URL/
    );
  });

  it('maps the OpenAI JSON input_reference to the first frame', () => {
    const request = json({
      model: 'sora-2',
      prompt: 'p',
      input_reference: { image_url: 'https://a.test/f.png' },
    });
    expect(request.inputs).toEqual([
      { role: 'first_frame', kind: 'image', source: { type: 'url', url: 'https://a.test/f.png' } },
    ]);
  });

  it('rejects two first frames', () => {
    expectInvalid(
      () =>
        json({
          model: 'm',
          prompt: 'p',
          frame_images: [
            {
              type: 'image_url',
              image_url: { url: 'https://a.test/1.png' },
              frame_type: 'first_frame',
            },
            {
              type: 'image_url',
              image_url: { url: 'https://a.test/2.png' },
              frame_type: 'first_frame',
            },
          ],
        }),
      /Only one first_frame input is allowed/
    );
  });

  describe('multipart files', () => {
    const bytes = Buffer.from('x');
    const multipart = (
      files: Parameters<typeof parseVideoCreateRequest>[0] extends infer I
        ? I extends { kind: 'multipart'; files: infer F }
          ? F
          : never
        : never
    ) =>
      parseVideoCreateRequest({
        kind: 'multipart',
        fields: {
          model: 'wokey/m',
          prompt: 'p',
          duration_seconds: '5',
          ratio: '16:9',
          video_resolution: '720p',
          mode: 'image_to_video',
        },
        files,
      });

    it('maps image, input_reference and first_frame to the first frame', () => {
      for (const fieldname of ['image', 'input_reference', 'first_frame']) {
        const request = multipart([
          { fieldname, filename: 'a.png', mimeType: 'image/png', data: bytes },
        ]);
        expect(request.inputs).toEqual([
          {
            role: 'first_frame',
            kind: 'image',
            source: { type: 'bytes', data: bytes, mimeType: 'image/png', filename: 'a.png' },
          },
        ]);
      }
    });

    it('maps repeated image uploads to references so multi-image Wokey requests are not rejected', () => {
      const request = multipart([
        { fieldname: 'image', mimeType: 'image/png', data: bytes },
        { fieldname: 'image', mimeType: 'image/png', data: bytes },
      ]);
      expect(request.inputs?.map((input) => input.role)).toEqual(['reference', 'reference']);
    });

    it('maps last_frame, video and audio files', () => {
      const request = multipart([
        { fieldname: 'last_frame', mimeType: 'image/jpeg', data: bytes },
        { fieldname: 'video', mimeType: 'video/mp4', data: bytes },
        { fieldname: 'audio', mimeType: 'audio/mpeg', data: bytes },
      ]);
      expect(request.inputs?.map((input) => [input.role, input.kind])).toEqual([
        ['last_frame', 'image'],
        ['reference', 'video'],
        ['reference', 'audio'],
      ]);
    });

    it('rejects a second first frame across file fields', () => {
      expectInvalid(
        () =>
          multipart([
            { fieldname: 'image', mimeType: 'image/png', data: bytes },
            { fieldname: 'first_frame', mimeType: 'image/png', data: bytes },
          ]),
        /Only one first_frame input is allowed/
      );
    });

    it('rejects a file whose mime type does not match its field', () => {
      expectInvalid(
        () => multipart([{ fieldname: 'image', mimeType: 'text/plain', data: bytes }]),
        /File field "image" must be image\/\*/
      );
    });

    it('rejects an unsupported file field', () => {
      expectInvalid(
        () => multipart([{ fieldname: 'poster', mimeType: 'image/png', data: bytes }]),
        /Unsupported file field "poster"/
      );
    });

    it('rejects a non-numeric duration in multipart', () => {
      expectInvalid(
        () =>
          parseVideoCreateRequest({
            kind: 'multipart',
            fields: { model: 'm', prompt: 'p', duration_seconds: 'five' },
            files: [],
          }),
        /duration_seconds/
      );
    });
  });
});
