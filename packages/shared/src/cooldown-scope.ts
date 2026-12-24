/**
 * Utilities for matching model-scoped quota cooldown keys (e.g. `*fable*`)
 * against concrete target model identifiers.
 */

function stripModelDecorators(raw: string): string {
  let value = raw.trim().toLowerCase();
  const slashIdx = value.lastIndexOf('/');
  if (slashIdx !== -1) {
    value = value.slice(slashIdx + 1);
  }

  let prev: string;
  do {
    prev = value;
    value = value
      .replace(/@[^@:\[\]]+$/, '')
      .replace(/:[a-z][a-z0-9-]*$/, '')
      .replace(/\[[^\]]+\]$/, '');
  } while (value !== prev);

  return value;
}

function tokenizeModelName(raw: string): string[] {
  return stripModelDecorators(raw)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Normalize a quota model scope string into a canonical hyphenated token key. */
export function normalizeModelScope(scope: string): string {
  return tokenizeModelName(scope).join('-');
}

/** Format a quota model scope as a CooldownManager model key (`*<scope>*`). */
export function makeModelScopeCooldownKey(scope: string): string | null {
  const normalized = normalizeModelScope(scope);
  return normalized ? `*${normalized}*` : null;
}

/** True when `model` is a wildcard model-scope cooldown key (`*<scope>*`). */
export function isModelScopeCooldownKey(model: string): boolean {
  return model.length > 2 && model.startsWith('*') && model.endsWith('*');
}

/** Extract the inner normalized scope from `*<scope>*`, or null otherwise. */
export function parseModelScopeCooldownKey(model: string): string | null {
  return isModelScopeCooldownKey(model) ? model.slice(1, -1) : null;
}

/**
 * Check whether a concrete target model ID falls under a quota model scope
 * (e.g. scope `'Fable'` or `'claude-3-opus'`).
 */
export function modelMatchesQuotaScope(targetModel: string, scope: string): boolean {
  const modelTokens = tokenizeModelName(targetModel);
  const scopeTokens = tokenizeModelName(scope);

  if (
    modelTokens.length === 0 ||
    scopeTokens.length === 0 ||
    scopeTokens.length > modelTokens.length
  ) {
    return false;
  }

  const endsWithVersion = /^\d+$/.test(scopeTokens[scopeTokens.length - 1]!);

  for (let i = 0; i <= modelTokens.length - scopeTokens.length; i++) {
    let matched = true;
    for (let j = 0; j < scopeTokens.length; j++) {
      if (modelTokens[i + j] !== scopeTokens[j]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    if (!endsWithVersion) {
      return true;
    }

    const trailing = modelTokens.slice(i + scopeTokens.length);
    if (trailing.every((t) => /^(?:\d{8}|latest|preview|thinking|\d+[mk])$/.test(t))) {
      return true;
    }
  }

  return false;
}

/**
 * Determine whether a cooldown entry's `model` field blocks `targetModel`.
 * Handles provider-wide (`''`), exact model IDs, and `*<scope>*` entries.
 */
export function cooldownMatchesModel(cooldownModel: string, targetModel: string): boolean {
  if (cooldownModel === '') return true;
  if (cooldownModel === targetModel) return true;
  if (targetModel === '' || isModelScopeCooldownKey(targetModel)) return false;

  const scope = parseModelScopeCooldownKey(cooldownModel);
  if (scope !== null) {
    return modelMatchesQuotaScope(targetModel, scope);
  }

  return false;
}

/** True when the provider's model config opts `model` out of quota cooldowns. */
export function isQuotaCooldownExempt(models: unknown, model: string | undefined): boolean {
  if (!model || !models || typeof models !== 'object' || Array.isArray(models)) return false;
  return (
    (models as Record<string, { quota_cooldown_exempt?: boolean } | undefined>)[model]
      ?.quota_cooldown_exempt === true
  );
}

/**
 * Find the longest-remaining active cooldown entry matching `(provider, model)`
 * among provider-wide, model-scoped, and exact model cooldowns. A
 * `quotaExempt` model only matches its exact (request-failure) cooldown.
 */
export function findMatchingCooldown<
  T extends { provider: string; model: string; timeRemainingMs: number; accountId?: string | null },
>(
  cooldowns: readonly T[],
  provider: string | undefined,
  model: string | undefined,
  quotaExempt = false
): T | undefined {
  if (!provider || !model) return undefined;

  let best: T | undefined;
  for (const c of cooldowns) {
    if (c.provider !== provider || c.accountId || !cooldownMatchesModel(c.model, model)) {
      continue;
    }
    if (quotaExempt && c.model !== model) continue;
    if (!best || c.timeRemainingMs > best.timeRemainingMs) {
      best = c;
    }
  }
  return best;
}

/**
 * Resolve the model scope string for a meter, falling back to `weekly_model_*`
 * keys or `·`-delimited labels when hydrated from snapshot storage.
 */
export function resolveMeterModelScope(meter: {
  scope?: string;
  key: string;
  label?: string;
  modelScope?: string;
}): string | undefined {
  if (meter.modelScope?.trim()) {
    return meter.modelScope.trim();
  }
  if (meter.scope === 'model') {
    const labelScope = meter.label?.includes('·')
      ? meter.label.slice(meter.label.lastIndexOf('·') + 1).trim() || undefined
      : undefined;
    const keyScope = meter.key.startsWith('weekly_model_')
      ? meter.key.slice('weekly_model_'.length).trim() || undefined
      : undefined;

    if (keyScope) {
      if (labelScope) {
        const labelSnake = labelScope
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '');
        if (
          labelSnake &&
          (keyScope === labelSnake ||
            (keyScope.startsWith(`${labelSnake}_`) &&
              /^(?:[2-9]|[1-9]\d+)$/.test(keyScope.slice(labelSnake.length + 1))))
        ) {
          return labelScope;
        }
      }
      const cleaned = keyScope.replace(/_(?:[2-9]|[1-9]\d+)$/, '');
      return cleaned || keyScope;
    }

    if (labelScope) {
      return labelScope;
    }
  }
  return undefined;
}
