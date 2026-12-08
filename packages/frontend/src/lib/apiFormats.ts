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

export function getApiBaseType(apiType: string): string {
  return apiType.trim().toLowerCase().split(':', 1)[0] || '';
}

const VIDEO_TARGET_BASE_TYPES: Record<string, true> = {
  'openrouter-videos': true,
  'wokey-videos': true,
  'openai-videos': true,
};

/** True for the incoming `videos` surface (or subtypes) and for video target protocols. */
export function isVideoApiType(apiType: string): boolean {
  const base = getApiBaseType(apiType);
  return base === 'videos' || VIDEO_TARGET_BASE_TYPES[base] === true;
}

export function getApiSubtype(apiType: string): string | undefined {
  const normalized = apiType.trim().toLowerCase();
  const separator = normalized.indexOf(':');
  return separator === -1 ? undefined : normalized.slice(separator + 1) || undefined;
}

export function hasApiAccess(access: readonly ApiAccess[] | undefined, key: string): boolean {
  const normalizedKey = key.toLowerCase();
  return access?.some((entry) => apiAccessToKey(entry) === normalizedKey) ?? false;
}

export function toggleApiAccess(
  access: readonly ApiAccess[] | undefined,
  format: ApiFormat
): ApiAccess[] {
  const current = access ? [...access] : [];
  const key = apiAccessToKey(format);
  if (hasApiAccess(current, key)) {
    return current.filter((entry) => apiAccessToKey(entry) !== key);
  }
  return [...current, format.subtype ? format : format.type];
}

export function normalizeApiAccessList(access: readonly ApiAccess[] | undefined): string[] {
  return access?.map(apiAccessToKey).filter(Boolean) ?? [];
}

/**
 * Target protocols able to serve Decisions requests. `systemone` is
 * canonical (TypeSafe's System One protocol); `openrouter-decisions` and
 * `typesafe-decisions` are deprecated aliases still found in stored configs
 * (the backend normalizes them at load time).
 */
const DECISIONS_TARGET_BASE_TYPES: ReadonlySet<string> = new Set([
  'systemone',
  'openrouter-decisions',
  'typesafe-decisions',
]);

/** True when an `access_via` entry (string or {type, subtype}) is Decisions-capable. */
export function isDecisionsTargetAccess(access: ApiAccess): boolean {
  return DECISIONS_TARGET_BASE_TYPES.has(getApiBaseType(apiAccessToKey(access)));
}

/**
 * Classify a non-decisions provider model's `access_via` for System One
 * exclusivity. `pure` (every entry decisions-capable) means the model is
 * really a decisions-only model from before `type: 'decisions'` existed —
 * converting it to that type preserves routing exactly, while stripping
 * would silently make it unconstrained. `mixed` (some entries are chat
 * surfaces) must not be mutated on render: either conversion or stripping
 * would silently remove a capability.
 */
export function legacyDecisionsAccessKind(
  access: readonly ApiAccess[] | undefined
): 'pure' | 'mixed' | 'none' {
  if (!access || access.length === 0) return 'none';
  const decisions = access.filter((entry) => isDecisionsTargetAccess(entry));
  if (decisions.length === 0) return 'none';
  return decisions.length === access.length ? 'pure' : 'mixed';
}

/** Remove decisions-capable entries from an `access_via` list. */
export function stripDecisionsAccess(
  access: readonly ApiAccess[] | undefined
): ApiAccess[] | undefined {
  return access?.filter((entry) => !isDecisionsTargetAccess(entry));
}

/** Keep only decisions-capable entries in an `access_via` list. */
export function keepDecisionsAccess(
  access: readonly ApiAccess[] | undefined
): ApiAccess[] | undefined {
  return access?.filter((entry) => isDecisionsTargetAccess(entry));
}

function systemOneAccessEntry(entry: ApiAccess): ApiAccess {
  const base = getApiBaseType(apiAccessToKey(entry));
  if (base === 'systemone' || !DECISIONS_TARGET_BASE_TYPES.has(base)) return entry;
  if (typeof entry === 'string') return 'systemone';
  return { ...entry, type: 'systemone' };
}

/**
 * Rewrite legacy Decisions `access_via` entries onto `systemone`,
 * preserving subtypes and collapsing duplicates. Returns undefined when the
 * input is undefined; otherwise always returns a new array.
 */
export function migrateLegacyDecisionsAccess(
  access: readonly ApiAccess[] | undefined
): ApiAccess[] | undefined {
  if (access === undefined) return undefined;
  const seen = new Set<string>();
  const next: ApiAccess[] = [];
  for (const entry of access) {
    const mapped = systemOneAccessEntry(entry);
    const key = apiAccessToKey(mapped);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(mapped);
  }
  return next;
}

/**
 * Rewrite legacy Decisions `apiBaseUrl` keys onto `systemone`. An explicit
 * `systemone` entry always wins; a base of exactly the old preset value
 * (`/api/alpha`) is rewritten to `/api/v1`, while custom bases are kept
 * verbatim. Returns the input unchanged when there is nothing to migrate.
 */
export function migrateLegacyDecisionsBaseUrls<
  T extends string | Record<string, string> | undefined,
>(apiBaseUrl: T): T {
  if (!apiBaseUrl || typeof apiBaseUrl !== 'object' || Array.isArray(apiBaseUrl)) {
    return apiBaseUrl;
  }
  const legacyKeys = Object.keys(apiBaseUrl).filter(
    (key) =>
      DECISIONS_TARGET_BASE_TYPES.has(key.trim().toLowerCase()) &&
      key.trim().toLowerCase() !== 'systemone'
  );
  if (legacyKeys.length === 0) return apiBaseUrl;
  const next: Record<string, string> = { ...(apiBaseUrl as Record<string, string>) };
  for (const key of legacyKeys) {
    const base = next[key] as string;
    delete next[key];
    if (next['systemone'] === undefined) {
      next['systemone'] =
        base.replace(/\/+$/, '').toLowerCase() === 'https://openrouter.ai/api/alpha'
          ? 'https://openrouter.ai/api/v1'
          : base;
    }
  }
  return next as T;
}

export function formatApiTypeLabel(apiType: string | undefined): string {
  if (!apiType) return '?';
  const base = getApiBaseType(apiType);
  const subtype = getApiSubtype(apiType);
  const baseLabel = base.charAt(0).toUpperCase() + base.slice(1);
  return subtype
    ? `${baseLabel} · ${subtype.charAt(0).toUpperCase() + subtype.slice(1)}`
    : baseLabel;
}
