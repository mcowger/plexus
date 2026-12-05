/**
 * Derive an extra target group for model aliases that opt in via
 * `auto_targets`.
 *
 * A provider "exposes" a model when it is enabled and its `models` list (or
 * record) contains the resolved upstream model id. The derived group is
 * appended after the alias's manual groups at config-load time only: it is
 * runtime state and is never persisted back to `target_groups`.
 *
 * Types are imported with `import type` so this module has no runtime
 * dependency on zod (the config module evaluates zod schemas at import time).
 */
import type { ModelConfig, ModelTargetGroup, ProviderConfig } from '../../config';

/** Provider/model pairs already claimed by the alias's manual groups. */
function manualTargetKeys(alias: ModelConfig): Set<string> {
  const keys = new Set<string>();
  for (const group of alias.target_groups ?? []) {
    for (const target of group.targets) {
      if (target.provider && target.model) {
        keys.add(`${target.provider}\u0000${target.model}`);
      }
    }
  }
  return keys;
}

/** Upstream model ids this alias wants auto-discovery for, de-duplicated. */
function upstreamModelIds(alias: ModelConfig): string[] {
  const auto = alias.auto_targets;
  if (!auto) return [];
  if (auto.model) return [auto.model];
  const ids = new Set<string>();
  for (const group of alias.target_groups ?? []) {
    for (const target of group.targets) {
      if (target.model) ids.add(target.model);
    }
  }
  return Array.from(ids);
}

/** Does this provider expose `modelId`? */
function providerExposes(provider: ProviderConfig, modelId: string): boolean {
  const models = provider.models;
  if (!models) return false;
  if (Array.isArray(models)) return models.includes(modelId);
  return Object.prototype.hasOwnProperty.call(models, modelId);
}

/**
 * Build the derived target group for one alias, or null when nothing is
 * derived (auto disabled, no upstream id, no matching provider).
 */
export function resolveAutoTargetGroup(
  alias: ModelConfig,
  providers: Record<string, ProviderConfig>
): ModelTargetGroup | null {
  const auto = alias.auto_targets;
  if (auto?.enabled !== true) return null;

  const upstreamIds = upstreamModelIds(alias);
  if (upstreamIds.length === 0) return null;

  const allow = auto.providers ? new Set(auto.providers) : null;
  const deny = auto.exclude_providers ? new Set(auto.exclude_providers) : null;
  const claimed = manualTargetKeys(alias);

  const targets: Array<{ provider: string; model: string }> = [];
  for (const [providerName, provider] of Object.entries(providers)) {
    if (!provider || provider.enabled === false) continue;
    if (allow && !allow.has(providerName)) continue;
    if (deny && deny.has(providerName)) continue;
    for (const modelId of upstreamIds) {
      if (!providerExposes(provider, modelId)) continue;
      if (claimed.has(`${providerName}\u0000${modelId}`)) continue;
      targets.push({ provider: providerName, model: modelId });
    }
  }
  if (targets.length === 0) return null;

  targets.sort((a, b) =>
    a.provider === b.provider ? a.model.localeCompare(b.model) : a.provider.localeCompare(b.provider)
  );

  return {
    name: auto.group_name ?? 'auto',
    selector: auto.selector ?? 'in_order',
    targets,
  };
}

/**
 * Return a new models map where every alias that resolves an auto target group
 * gets it appended after its manual groups (replacing an existing group of the
 * same name). Inputs are never mutated.
 */
export function applyAutoTargets(
  models: Record<string, ModelConfig>,
  providers: Record<string, ProviderConfig>
): Record<string, ModelConfig> {
  const result: Record<string, ModelConfig> = {};
  for (const [slug, alias] of Object.entries(models)) {
    const group = resolveAutoTargetGroup(alias, providers);
    if (!group) {
      result[slug] = alias;
      continue;
    }
    const manualGroups = (alias.target_groups ?? []).filter((g) => g.name !== group.name);
    result[slug] = { ...alias, target_groups: [...manualGroups, group] };
  }
  return result;
}
