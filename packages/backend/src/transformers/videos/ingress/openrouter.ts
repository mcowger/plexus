import { z } from 'zod';

import type { UnifiedVideoInput } from '../../../types/video';
import { urlInput, type VideoRequestFields } from './shared';

const mediaUrl = z.string().refine((url) => /^(https?:\/\/|data:)/i.test(url), {
  message: 'must be an http(s) or data URL',
});

const frameImage = z.strictObject({
  type: z.literal('image_url'),
  image_url: z.strictObject({ url: mediaUrl }),
  frame_type: z.enum(['first_frame', 'last_frame']),
});

const referenceInput = z.union([
  z.strictObject({
    type: z.literal('image_url'),
    image_url: z.strictObject({ url: mediaUrl }),
  }),
  z.strictObject({
    type: z.literal('video_url'),
    video_url: z.strictObject({ url: mediaUrl }),
  }),
]);

export const openRouterVideoSchema = z.strictObject({
  model: z.string().min(1),
  prompt: z.string().min(1),
  duration: z.int().positive().optional(),
  resolution: z.string().min(1).optional(),
  aspect_ratio: z.string().min(1).optional(),
  size: z
    .string()
    .regex(/^\d+x\d+$/)
    .optional(),
  frame_images: z.array(frameImage).optional(),
  input_references: z.array(referenceInput).optional(),
  generate_audio: z.boolean().optional(),
  seed: z.int().optional(),
  provider: z
    .strictObject({
      only: z.array(z.string()).optional(),
      ignore: z.array(z.string()).optional(),
      order: z.array(z.string()).optional(),
      options: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  user: z.string().optional(),
  session_id: z.string().optional(),
  trace: z.record(z.string(), z.unknown()).optional(),
});

export type OpenRouterVideoBody = z.infer<typeof openRouterVideoSchema>;

export function openRouterFields(body: OpenRouterVideoBody): VideoRequestFields {
  const inputs: UnifiedVideoInput[] = [
    ...(body.frame_images ?? []).map((frame) =>
      urlInput(frame.frame_type, 'image', frame.image_url.url)
    ),
    ...(body.input_references ?? []).map((reference) =>
      reference.type === 'image_url'
        ? urlInput('reference', 'image', reference.image_url.url)
        : urlInput('reference', 'video', reference.video_url.url)
    ),
  ];

  return {
    model: body.model,
    prompt: body.prompt,
    duration: body.duration,
    resolution: body.resolution,
    aspect_ratio: body.aspect_ratio,
    size: body.size,
    generate_audio: body.generate_audio,
    seed: body.seed,
    provider: body.provider,
    user: body.user,
    inputs,
  };
}
