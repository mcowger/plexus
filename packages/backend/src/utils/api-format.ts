import {
  OPENROUTER_DECISIONS_API_TYPE,
  SYSTEMONE_API_TYPE,
  TYPESAFE_DECISIONS_API_TYPE,
} from '../types/decisions';

export interface ApiFormat {
  type: string;
  subtype?: string;
}

export type ApiAccess = string | ApiFormat;

export function apiAccessToKey(access: ApiAccess): string {
  if (typeof access === 'string') return access.trim().toLowerCase();

  const type = access.type.trim().toLowerCase();
  const subtype = access.subtype?.trim().toLowerCase();
  return subtype ? `${type}:${subtype}` : type;
}

export function normalizeApiAccessList(access: readonly ApiAccess[] | undefined): string[] {
  if (!access) return [];
  return access.map(apiAccessToKey).filter(Boolean);
}

export function getApiBaseType(apiType: string): string {
  return apiType.trim().toLowerCase().split(':', 1)[0] || '';
}

export function getApiSubtype(apiType: string): string | undefined {
  const normalized = apiType.trim().toLowerCase();
  const separator = normalized.indexOf(':');
  return separator === -1 ? undefined : normalized.slice(separator + 1) || undefined;
}

export function isApiSubtype(apiType: string | undefined): boolean {
  return !!apiType && getApiSubtype(apiType) !== undefined;
}

/**
 * Target protocols able to serve an incoming `images` request. Providers
 * advertise these through `access_via` (or have them inferred from
 * `api_base_url`); the router and the per-target API type selection both
 * filter against this single list.
 */
export const IMAGE_TARGET_API_TYPES = [
  'chat',
  'gemini',
  'openai-images',
  'openrouter-images',
  'codex-images',
] as const;

const IMAGE_TARGET_API_TYPE_SET: ReadonlySet<string> = new Set(IMAGE_TARGET_API_TYPES);

/** True when `apiType`'s base type can serve an incoming `images` request. */
export function isImageTargetApiType(apiType: string): boolean {
  return IMAGE_TARGET_API_TYPE_SET.has(getApiBaseType(apiType));
}

/**
 * Target protocols able to serve an incoming `videos` request. A `video`
 * model declares exactly one of these through `access_via`; the provider maps
 * it to a base URL in `api_base_url`.
 */
export const VIDEO_TARGET_API_TYPES = [
  'openrouter-videos',
  'wokey-videos',
  'openai-videos',
] as const;

export type VideoTargetApiType = (typeof VIDEO_TARGET_API_TYPES)[number];

/** True when `apiType`'s base type is a video target protocol. */
export function isVideoTargetApiType(apiType: string): boolean {
  return (VIDEO_TARGET_API_TYPES as readonly string[]).includes(getApiBaseType(apiType));
}

/**
 * Target protocols able to serve an incoming `decisions` request. Providers
 * advertise these through `access_via`; the router and the per-target API
 * type selection both filter against this single list. Decisions-only
 * targets are excluded from every other incoming API type.
 *
 * `systemone` is the canonical target (TypeSafe's System One protocol at
 * `/systemone`, served by TypeSafe directly and OpenRouter at
 * `/api/v1/systemone`). `openrouter-decisions` and `typesafe-decisions`
 * are deprecated aliases kept so stored configs keep routing; presets and
 * the UI only offer `systemone`.
 */
export const DECISIONS_TARGET_API_TYPES = [
  SYSTEMONE_API_TYPE,
  OPENROUTER_DECISIONS_API_TYPE,
  TYPESAFE_DECISIONS_API_TYPE,
] as const;

const DECISIONS_TARGET_API_TYPE_SET: ReadonlySet<string> = new Set(DECISIONS_TARGET_API_TYPES);

/** True when `apiType`'s base type can serve an incoming `decisions` request. */
export function isDecisionsTargetApiType(apiType: string): boolean {
  return DECISIONS_TARGET_API_TYPE_SET.has(getApiBaseType(apiType));
}

/**
 * True when a target can actually speak a decisions protocol: either its
 * model-level `access_via` or the provider's API types advertise one. Used
 * by the router's decisions guards and by target API-type selection so the
 * "does a decisions protocol exist?" question is answered in exactly one
 * place — a `type: 'decisions'` model without any protocol must never
 * receive a Decisions payload.
 */
export function hasDecisionsProtocol(
  modelAccess: readonly ApiAccess[] | undefined,
  providerTypes: readonly string[]
): boolean {
  return [...(modelAccess ? normalizeApiAccessList(modelAccess) : []), ...providerTypes].some(
    (type) => isDecisionsTargetApiType(type)
  );
}
