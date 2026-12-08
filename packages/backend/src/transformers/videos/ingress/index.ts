import {
  type UnifiedVideoRequest,
  type VideoDialect,
  videoIncomingApiType,
  VideoRequestValidationError,
} from '../../../types/video';
import { coerceMultipartFields, openAiFields, openAiVideoSchema } from './openai';
import { openRouterFields, openRouterVideoSchema } from './openrouter';
import { buildInputs, formatIssues, type VideoRequestFields } from './shared';

export { formatVideoDeleted, formatVideoJob, formatVideoJobList } from './format';

export interface VideoIngressFile {
  fieldname: string;
  filename?: string;
  mimeType: string;
  data: Buffer;
}

export type VideoIngressInput =
  | { kind: 'json'; body: unknown }
  | { kind: 'multipart'; fields: Record<string, string>; files: VideoIngressFile[] };

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Fields only the OpenRouter dialect has. Everything else is shared or OpenAI/Wokey-only. */
const OPENROUTER_ONLY_FIELDS = [
  'frame_images',
  'input_references',
  'provider',
  'session_id',
  'trace',
] as const;

function rejectCallbackUrl(keys: Record<string, unknown>): void {
  if (Object.hasOwn(keys, 'callback_url')) {
    throw new VideoRequestValidationError('callback_url is not supported');
  }
}

function finish(
  fields: VideoRequestFields,
  dialect: VideoDialect,
  originalBody: unknown
): UnifiedVideoRequest {
  return {
    ...fields,
    inputs: buildInputs(fields.inputs ?? []),
    dialect,
    incomingApiType: videoIncomingApiType(dialect),
    originalBody,
  };
}

function parseJsonBody(body: unknown): UnifiedVideoRequest {
  if (!isJsonObject(body)) {
    throw new VideoRequestValidationError('Request body must be a JSON object');
  }
  rejectCallbackUrl(body);

  // A body made only of fields both dialects accept (`{model, prompt, size}`) is a Sora-style
  // request, so OpenRouter is chosen only when the body carries an OpenRouter-only field.
  // The other dialect's schema is still tried second so a mismatch lists both sets of issues.
  const looksOpenRouter = OPENROUTER_ONLY_FIELDS.some((field) => Object.hasOwn(body, field));
  const openRouter = openRouterVideoSchema.safeParse(body);
  const openAi = openAiVideoSchema.safeParse(body);

  if (looksOpenRouter && openRouter.success) {
    return finish(openRouterFields(openRouter.data), 'openrouter', body);
  }
  if (openAi.success) {
    return finish(openAiFields(openAi.data, []), 'openai', body);
  }
  if (openRouter.success) {
    return finish(openRouterFields(openRouter.data), 'openrouter', body);
  }

  throw new VideoRequestValidationError(
    `Invalid video request. openrouter: ${formatIssues(openRouter.error)}; openai: ${formatIssues(openAi.error)}`
  );
}

function parseMultipartBody(
  fields: Record<string, string>,
  files: VideoIngressFile[]
): UnifiedVideoRequest {
  rejectCallbackUrl(fields);

  const parsed = openAiVideoSchema.safeParse(coerceMultipartFields(fields));
  if (!parsed.success) {
    throw new VideoRequestValidationError(`Invalid video request. ${formatIssues(parsed.error)}`);
  }

  const originalBody = {
    fields,
    files: files.map((file) => ({
      fieldname: file.fieldname,
      filename: file.filename,
      mimeType: file.mimeType,
      bytes: file.data.length,
    })),
  };
  return finish(openAiFields(parsed.data, files), 'openai', originalBody);
}

/** Parses a client create request into the unified shape; multipart is always the `openai` dialect. */
export function parseVideoCreateRequest(input: VideoIngressInput): UnifiedVideoRequest {
  return input.kind === 'multipart'
    ? parseMultipartBody(input.fields, input.files)
    : parseJsonBody(input.body);
}
