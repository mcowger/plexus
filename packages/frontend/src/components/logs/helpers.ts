import { getApiBaseType, isDecisionsTargetAccess } from '../../lib/apiFormats';
import { formatCostIn, type FormatCostInOptions } from '../../lib/format';
import type { UsageRecord } from '../../types/usage';

const AGY_PROVIDER_SLUG = 'antigravity';
const AGY_API_KEY_LABEL = '[Passthru]';

/** Resolves the API type whose icon should represent `apiType` for a log row. */
export const getDisplayApiTypeForIcon = (
  log: Pick<UsageRecord, 'provider' | 'finalAttemptProvider' | 'apiKey'>,
  apiType?: string | null
): string | null | undefined => {
  if (
    apiType === 'raw' &&
    (log.provider === AGY_PROVIDER_SLUG ||
      log.finalAttemptProvider === AGY_PROVIDER_SLUG ||
      log.apiKey === AGY_API_KEY_LABEL)
  ) {
    return 'gemini';
  }
  return apiType;
};

export const getEffectiveTokensPerSec = (
  log: Pick<
    UsageRecord,
    'tokensPerSec' | 'tokensOutput' | 'tokensReasoning' | 'durationMs' | 'ttftMs' | 'isStreamed'
  >
): number | null => {
  if (log.tokensPerSec != null && log.tokensPerSec > 0) {
    return log.tokensPerSec;
  }
  const totalOutputTokens = Number(log.tokensOutput || 0) + Number(log.tokensReasoning || 0);
  if (totalOutputTokens <= 0 || log.durationMs == null || log.durationMs <= 0) {
    return null;
  }
  const generationMs =
    log.isStreamed && log.ttftMs != null && log.ttftMs > 0
      ? log.durationMs - log.ttftMs
      : log.durationMs;
  return generationMs > 0 ? (totalOutputTokens / generationMs) * 1000 : null;
};

/** True when `apiType` is the Decisions ingress type or a Decisions target protocol. */
export const isDecisionsApiType = (apiType?: string | null): boolean => {
  if (!apiType) return false;
  const base = getApiBaseType(apiType);
  // Logs predate the collapse; the shared helper still recognizes the
  // legacy `openrouter-decisions` / `typesafe-decisions` target names.
  return base === 'decisions' || isDecisionsTargetAccess(base);
};

export const formatReasoningEffort = (effort?: string | null): string | null => {
  if (!effort) return null;
  return effort.charAt(0).toUpperCase() + effort.slice(1);
};

/** Tiers that get a dedicated icon. Everything else is hidden. */
export type DisplayServiceTier = 'flex' | 'priority' | 'ultrafast' | 'default' | 'auto';

const DISPLAY_SERVICE_TIERS: Record<string, DisplayServiceTier> = {
  flex: 'flex',
  priority: 'priority',
  ultrafast: 'ultrafast',
  default: 'default',
  auto: 'auto',
};

export interface ServiceTierDisplay {
  /** Requested tier icon, falling back to a mapped actual tier when needed. */
  tier: DisplayServiceTier;
  /** Mapped actual tier, shown after an arrow when the requested icon is available. */
  actualTier?: DisplayServiceTier;
  /** Accessible label; reports the actual tier whenever the provider returned one. */
  label: string;
  /** Tooltip with the actual, requested, and native/provider tier values. */
  tooltip: string;
}

const formatServiceTierValue = (value: string): string =>
  value.charAt(0).toUpperCase() + value.slice(1);

/**
 * Builds the service tier display for a usage row.
 *
 * The tier only shows when the request explicitly asked for one
 * (`requestedServiceTier`); a provider-reported default alone is not enough.
 * The requested tier is shown when it has a mapped icon. When a different,
 * supported actual tier is reported, it is shown after the requested tier with
 * an arrow. If the request has no mapped icon, a mapped actual tier is shown on
 * its own. Values outside the display mapping (scale, reserved, performance,
 * deferred, unknown, ...) are reported in the accessible label and tooltip but
 * are not mapped to icons.
 */
export const getServiceTierDisplay = (
  log: Pick<
    UsageRecord,
    'serviceTier' | 'requestedServiceTier' | 'serviceTierRaw' | 'requestedServiceTierRaw'
  >
): ServiceTierDisplay | null => {
  const requested = log.requestedServiceTier ?? null;
  if (!requested) return null;

  const actual = log.serviceTier ?? null;
  const requestedKey = requested.toLowerCase();
  const requestedTier = Object.prototype.hasOwnProperty.call(DISPLAY_SERVICE_TIERS, requestedKey)
    ? DISPLAY_SERVICE_TIERS[requestedKey]
    : undefined;
  const actualKey = actual?.toLowerCase();
  const mappedActual =
    actualKey && Object.prototype.hasOwnProperty.call(DISPLAY_SERVICE_TIERS, actualKey)
      ? DISPLAY_SERVICE_TIERS[actualKey]
      : undefined;
  const tiersDiffer = Boolean(actual && actualKey !== requestedKey);
  const tier = requestedTier ?? mappedActual;
  if (!tier) return null;
  const actualTier = tiersDiffer && requestedTier ? mappedActual : undefined;

  const tooltipParts: string[] = [];
  if (actual) {
    tooltipParts.push(`Actual tier: ${formatServiceTierValue(actual)}`);
  }
  if (log.serviceTierRaw && log.serviceTierRaw !== actual) {
    tooltipParts.push(`Native value: ${log.serviceTierRaw}`);
  }
  if (requested) {
    const matchNote = actual && !tiersDiffer ? ' (matched)' : '';
    tooltipParts.push(`Requested tier: ${formatServiceTierValue(requested)}${matchNote}`);
  }
  if (log.requestedServiceTierRaw && log.requestedServiceTierRaw !== requested) {
    tooltipParts.push(`Requested native value: ${log.requestedServiceTierRaw}`);
  }
  if (!actual) {
    tooltipParts.push('Actual tier not reported');
  }

  return {
    tier,
    actualTier,
    label: actual
      ? tiersDiffer
        ? `Requested service tier: ${formatServiceTierValue(requested)}; actual service tier: ${formatServiceTierValue(actual)}`
        : `Service tier: ${formatServiceTierValue(actual)}`
      : `Requested service tier: ${formatServiceTierValue(requested)}`,
    tooltip: tooltipParts.join(' • '),
  };
};

export const hasUpstreamRewrite = (
  log: Pick<UsageRecord, 'finalAttemptModel' | 'selectedModelName' | 'upstreamModel'>
): boolean => {
  const routeModel = log.finalAttemptModel ?? log.selectedModelName;
  return Boolean(log.upstreamModel) && log.upstreamModel !== routeModel;
};

export const getAttemptIndicatorLabel = (attemptCount?: number | null): string | null => {
  if (attemptCount && attemptCount > 1) return `${attemptCount}x`;
  return null;
};

export const formatDateSafely = (dateStr: string | undefined | null) => {
  if (!dateStr) return { time: '-', date: '-' };
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return { time: 'Invalid', date: 'Date' };
    return {
      time: d.toLocaleTimeString(),
      date: d.toISOString().split('T')[0],
    };
  } catch {
    return { time: 'Error', date: 'Date' };
  }
};

/** Formats a USD cost, optionally rounding up in the display currency. */
export const formatLogCost = (
  costUsd: number,
  options: FormatCostInOptions,
  roundUpDecimals: number | null
): string => {
  if (roundUpDecimals === null) return formatCostIn(costUsd, options);
  const scale = 10 ** roundUpDecimals;
  // toPrecision drops float noise so exact values are not bumped up a step.
  const rounded = Math.ceil(Number((costUsd * options.rate * scale).toPrecision(12))) / scale;
  return formatCostIn(rounded, { ...options, rate: 1, decimals: roundUpDecimals });
};

/** Tool names are stored as a JSON array in call order. */
export const parseToolNames = (stored: string | null | undefined): string[] => {
  try {
    const parsed: unknown = JSON.parse(stored ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((name) => typeof name === 'string') : [];
  } catch {
    return [];
  }
};
