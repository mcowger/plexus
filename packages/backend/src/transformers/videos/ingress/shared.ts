import type { ZodError } from 'zod';

import {
  type UnifiedVideoInput,
  type UnifiedVideoRequest,
  type VideoInputKind,
  type VideoInputRole,
  VideoRequestValidationError,
} from '../../../types/video';

/** Fields both dialects produce; the dialect, incoming type and original body are added by `parseVideoCreateRequest`. */
export type VideoRequestFields = Omit<
  UnifiedVideoRequest,
  'requestId' | 'metadata' | 'dialect' | 'incomingApiType' | 'originalBody'
>;

/** Returns the single value every present candidate agrees on; throws when they disagree. */
export function sameValue<T>(
  field: string,
  candidates: ReadonlyArray<readonly [name: string, value: T | undefined]>
): T | undefined {
  const present = candidates.filter(
    (candidate): candidate is readonly [string, T] => candidate[1] !== undefined
  );
  const first = present[0];
  if (!first) return undefined;
  if (present.some(([, value]) => value !== first[1])) {
    const listed = present.map(([name, value]) => `${name}=${String(value)}`).join(', ');
    throw new VideoRequestValidationError(`Conflicting values for ${field}: ${listed}`);
  }
  return first[1];
}

/** Rejects more than one first or last frame; returns undefined when there are no inputs. */
export function buildInputs(inputs: UnifiedVideoInput[]): UnifiedVideoInput[] | undefined {
  for (const role of ['first_frame', 'last_frame'] as const) {
    if (inputs.filter((input) => input.role === role).length > 1) {
      throw new VideoRequestValidationError(`Only one ${role} input is allowed`);
    }
  }
  return inputs.length > 0 ? inputs : undefined;
}

export function urlInput(
  role: VideoInputRole,
  kind: VideoInputKind,
  url: string
): UnifiedVideoInput {
  return { role, kind, source: { type: 'url', url } };
}

export function formatIssues(error: ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(body)'}: ${issue.message}`)
    .join('; ');
}
