import { z } from 'zod';

import { type UnifiedVideoInput, VideoRequestValidationError } from '../../../types/video';
import type { VideoIngressFile } from './index';
import { sameValue, urlInput, type VideoRequestFields } from './shared';

const mediaUrl = z.string().refine((url) => /^(https?:\/\/|data:)/i.test(url), {
  message: 'must be an http(s) or data URL',
});

const sizePattern = /^\d+x\d+$/;

export const openAiVideoSchema = z.strictObject({
  model: z.string().min(1),
  prompt: z.string().min(1).optional(),
  /** Sora sends a string; JSON clients may also send a number. */
  seconds: z.union([z.string().regex(/^[1-9]\d*$/), z.int().positive()]).optional(),
  size: z.string().regex(sizePattern).optional(),
  input_reference: z.strictObject({ image_url: mediaUrl }).optional(),
  duration_seconds: z.int().positive().optional(),
  duration: z.int().positive().optional(),
  ratio: z.string().min(1).optional(),
  aspect_ratio: z.string().min(1).optional(),
  video_resolution: z.string().min(1).optional(),
  resolution: z.string().min(1).optional(),
  mode: z
    .enum(['text_to_video', 'image_to_video', 'first_last_frames', 'multimodal_reference'])
    .optional(),
  generate_audio: z.boolean().optional(),
  seed: z.int().optional(),
  user: z.string().optional(),
});

export type OpenAiVideoBody = z.infer<typeof openAiVideoSchema>;

const NUMERIC_FIELDS: Record<string, true> = { duration_seconds: true, duration: true, seed: true };
const BOOLEAN_FIELDS: Record<string, true> = { generate_audio: true };

/** Multipart values are strings; turns numeric and boolean fields into their typed form and leaves the rest for Zod to judge. */
export function coerceMultipartFields(fields: Record<string, string>): Record<string, unknown> {
  const coerced: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (Object.hasOwn(NUMERIC_FIELDS, key) && /^-?\d+$/.test(value)) coerced[key] = Number(value);
    else if (Object.hasOwn(BOOLEAN_FIELDS, key) && (value === 'true' || value === 'false')) {
      coerced[key] = value === 'true';
    } else coerced[key] = value;
  }
  return coerced;
}

interface FileSpec {
  role: 'first_frame' | 'last_frame' | 'reference';
  kind: 'image' | 'video' | 'audio';
}

const FILE_SPECS: Record<string, FileSpec> = {
  image: { role: 'first_frame', kind: 'image' },
  input_reference: { role: 'first_frame', kind: 'image' },
  first_frame: { role: 'first_frame', kind: 'image' },
  last_frame: { role: 'last_frame', kind: 'image' },
  video: { role: 'reference', kind: 'video' },
  audio: { role: 'reference', kind: 'audio' },
};

function fileInputs(files: VideoIngressFile[]): UnifiedVideoInput[] {
  // Several `image` uploads can only be references (Wokey multimodal_reference); a lone one is the first frame.
  const imageFieldCount = files.filter((file) => file.fieldname === 'image').length;
  return files.map((file) => {
    if (!Object.hasOwn(FILE_SPECS, file.fieldname)) {
      throw new VideoRequestValidationError(`Unsupported file field "${file.fieldname}"`);
    }
    const spec = FILE_SPECS[file.fieldname] as FileSpec;
    if (!file.mimeType.startsWith(`${spec.kind}/`)) {
      throw new VideoRequestValidationError(
        `File field "${file.fieldname}" must be ${spec.kind}/*, got ${file.mimeType}`
      );
    }
    const role = file.fieldname === 'image' && imageFieldCount > 1 ? 'reference' : spec.role;
    const source: UnifiedVideoInput['source'] = {
      type: 'bytes',
      data: file.data,
      mimeType: file.mimeType,
      ...(file.filename !== undefined ? { filename: file.filename } : {}),
    };
    return { role, kind: spec.kind, source };
  });
}

/** `files` is empty for JSON bodies; multipart supplies the uploaded media. */
export function openAiFields(body: OpenAiVideoBody, files: VideoIngressFile[]): VideoRequestFields {
  const inputs: UnifiedVideoInput[] = [
    ...(body.input_reference
      ? [urlInput('first_frame', 'image', body.input_reference.image_url)]
      : []),
    ...fileInputs(files),
  ];

  return {
    model: body.model,
    prompt: body.prompt,
    duration: sameValue('duration', [
      ['seconds', body.seconds === undefined ? undefined : Number(body.seconds)],
      ['duration_seconds', body.duration_seconds],
      ['duration', body.duration],
    ]),
    size: body.size,
    aspect_ratio: sameValue('aspect_ratio', [
      ['ratio', body.ratio],
      ['aspect_ratio', body.aspect_ratio],
    ]),
    resolution: sameValue('resolution', [
      ['video_resolution', body.video_resolution],
      ['resolution', body.resolution],
    ]),
    mode: body.mode,
    generate_audio: body.generate_audio,
    seed: body.seed,
    user: body.user,
    inputs,
  };
}
