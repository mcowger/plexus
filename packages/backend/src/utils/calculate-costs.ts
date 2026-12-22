import type { Pricing } from '../config';
import { PricingManager } from '../services/observability/pricing-manager';
import { UsageRecord } from '../types/usage';
import type { VideoCostUnits } from '../types/video';

export interface CostAttribution {
  upstreamModel?: string;
  pricingModel?: string;
  pricingFallback?: boolean;
}

/**
 * Finds the tier for a request. `promptTokens` is the full prompt length: fresh input plus
 * cache reads and cache writes, each counted once. Output tokens never count.
 * A prompt past the last bounded tier (or in a gap) uses the closest tier below it, so it is
 * never treated as free.
 */
export function findPricingRange(range: any[], promptTokens: number): any {
  const upperBound = (r: any): number => r.upper_bound ?? Infinity;
  const match = range.find(
    (r) => promptTokens >= (r.lower_bound ?? 0) && promptTokens <= upperBound(r)
  );
  if (match) return match;

  return range
    .filter((r) => upperBound(r) < promptTokens)
    .reduce((best, r) => (best && upperBound(best) >= upperBound(r) ? best : r), undefined);
}

export function calculateCosts(
  usageRecord: Partial<UsageRecord>,
  pricing: any,
  providerDiscount?: number,
  attribution?: CostAttribution,
  videoUnits?: VideoCostUnits
) {
  const inputTokens = usageRecord.tokensInput || 0;
  const outputTokens = usageRecord.tokensOutput || 0;
  const cachedTokens = usageRecord.tokensCached || 0;
  const cacheWriteTokens = usageRecord.tokensCacheWrite || 0;

  let inputCost = 0;
  let outputCost = 0;
  let cachedCost = 0;
  let cacheWriteCost = 0;
  let calculated = false;

  // Default to 'default' source with 0-cost metadata
  const attributionKeys =
    attribution &&
    (attribution.upstreamModel ||
      attribution.pricingModel ||
      attribution.pricingFallback !== undefined)
      ? {
          ...(attribution.upstreamModel ? { upstream_model: attribution.upstreamModel } : {}),
          ...(attribution.pricingModel ? { pricing_model: attribution.pricingModel } : {}),
          ...(attribution.pricingFallback !== undefined
            ? { pricing_fallback: attribution.pricingFallback }
            : {}),
        }
      : {};
  usageRecord.costSource = 'default';
  usageRecord.costMetadata = JSON.stringify({
    input: 0,
    output: 0,
    cached: 0,
    cache_write: 0,
    ...attributionKeys,
  });

  if (!pricing) return;

  if (pricing.source === 'simple') {
    inputCost = (inputTokens / 1_000_000) * pricing.input;
    outputCost = (outputTokens / 1_000_000) * pricing.output;
    cachedCost = (cachedTokens / 1_000_000) * (pricing.cached || 0);
    cacheWriteCost = (cacheWriteTokens / 1_000_000) * (pricing.cache_write || 0);
    calculated = true;

    const effectiveDiscount = pricing.discount ?? providerDiscount;
    if (effectiveDiscount) {
      const multiplier = 1 - effectiveDiscount;
      inputCost *= multiplier;
      outputCost *= multiplier;
      cachedCost *= multiplier;
      cacheWriteCost *= multiplier;
    }

    usageRecord.costSource = 'simple';
    usageRecord.costMetadata = JSON.stringify({
      ...pricing,
      discount: effectiveDiscount,
      ...attributionKeys,
    });
  } else if (pricing.source === 'defined' && Array.isArray(pricing.range)) {
    const match = findPricingRange(pricing.range, inputTokens + cachedTokens + cacheWriteTokens);

    if (match) {
      inputCost = (inputTokens / 1_000_000) * match.input_per_m;
      outputCost = (outputTokens / 1_000_000) * match.output_per_m;
      cachedCost = (cachedTokens / 1_000_000) * (match.cached_per_m || 0);
      cacheWriteCost = (cacheWriteTokens / 1_000_000) * (match.cache_write_per_m || 0);
      calculated = true;

      const effectiveDiscount = pricing.discount ?? providerDiscount;
      if (effectiveDiscount) {
        const multiplier = 1 - effectiveDiscount;
        inputCost *= multiplier;
        outputCost *= multiplier;
        cachedCost *= multiplier;
        cacheWriteCost *= multiplier;
      }

      usageRecord.costSource = 'defined';
      usageRecord.costMetadata = JSON.stringify({
        source: 'defined',
        input: match.input_per_m,
        output: match.output_per_m,
        cached: match.cached_per_m || 0,
        cache_write: match.cache_write_per_m || 0,
        range: match,
        discount: effectiveDiscount,
        ...attributionKeys,
      });
    }
  } else if (pricing.source === 'openrouter' && pricing.slug) {
    const openRouterPricing = PricingManager.getInstance().getPricing(pricing.slug);
    if (openRouterPricing) {
      // OpenRouter pricing is per token (strings)
      const promptRate = parseFloat(openRouterPricing.prompt) || 0;
      const completionRate = parseFloat(openRouterPricing.completion) || 0;
      const cacheReadRate = parseFloat(openRouterPricing.input_cache_read || '0') || 0;
      const cacheWriteRate = parseFloat(openRouterPricing.input_cache_write || '0') || 0;

      inputCost = inputTokens * promptRate;
      outputCost = outputTokens * completionRate;
      cachedCost = cachedTokens * cacheReadRate;
      cacheWriteCost = cacheWriteTokens * cacheWriteRate;

      const effectiveDiscount = pricing.discount ?? providerDiscount;

      if (effectiveDiscount) {
        const multiplier = 1 - effectiveDiscount;
        inputCost *= multiplier;
        outputCost *= multiplier;
        cachedCost *= multiplier;
        cacheWriteCost *= multiplier;
      }

      calculated = true;

      usageRecord.costSource = 'openrouter';
      usageRecord.costMetadata = JSON.stringify({
        slug: pricing.slug,
        prompt: promptRate,
        completion: completionRate,
        input_cache_read: cacheReadRate,
        input_cache_write: cacheWriteRate,
        discount: effectiveDiscount,
        ...attributionKeys,
      });
    }
  } else if (pricing.source === 'per_request') {
    // Flat fee per request — token counts are irrelevant.
    // The full cost is attributed to the input bucket so that costTotal
    // remains the simple sum of all four buckets without any schema change.
    inputCost = pricing.amount;
    outputCost = 0;
    cachedCost = 0;
    cacheWriteCost = 0;
    calculated = true;

    usageRecord.costSource = 'per_request';
    usageRecord.costMetadata = JSON.stringify({ amount: pricing.amount, ...attributionKeys });
  } else if (pricing.source === 'per_second') {
    // Per-second generation fee (video). Like per_request, the flat charge lands in
    // the input bucket; costTotal stays the sum of all four buckets.
    const seconds = videoUnits?.seconds ?? 0;
    const rate = findPerSecondRate(pricing, videoUnits);
    const effectiveDiscount = pricing.discount ?? providerDiscount;
    inputCost = seconds * rate;
    if (effectiveDiscount) inputCost *= 1 - effectiveDiscount;
    calculated = true;

    usageRecord.costSource = 'per_second';
    usageRecord.costMetadata = JSON.stringify({
      seconds,
      rate,
      resolution: videoUnits?.resolution,
      has_audio: videoUnits?.hasAudio ?? false,
      discount: effectiveDiscount,
      ...attributionKeys,
    });
  }

  if (calculated) {
    usageRecord.costInput = Number(inputCost.toFixed(8));
    usageRecord.costOutput = Number(outputCost.toFixed(8));
    usageRecord.costCached = Number(cachedCost.toFixed(8));
    usageRecord.costCacheWrite = Number(cacheWriteCost.toFixed(8));
    usageRecord.costTotal = Number(
      (inputCost + outputCost + cachedCost + cacheWriteCost).toFixed(8)
    );
  }
}

type PerSecondPricing = Extract<Pricing, { source: 'per_second' }>;

/**
 * The matching `rates` entry with the most constraints (`resolution`, `audio`) wins; ties go
 * to the first listed. Unconstrained entries therefore never shadow specific ones. Falls back
 * to the flat `amount` when nothing matches.
 */
function findPerSecondRate(pricing: PerSecondPricing, units: VideoCostUnits | undefined): number {
  const resolution = units?.resolution?.toLowerCase();
  const hasAudio = units?.hasAudio ?? false;
  let best: { amount: number; constraints: number } | undefined;
  for (const r of pricing.rates ?? []) {
    if (r.resolution !== undefined && r.resolution.toLowerCase() !== resolution) continue;
    if (r.audio !== undefined && r.audio !== hasAudio) continue;
    const constraints = (r.resolution === undefined ? 0 : 1) + (r.audio === undefined ? 0 : 1);
    if (!best || constraints > best.constraints) best = { amount: r.amount, constraints };
  }
  return best ? best.amount : pricing.amount;
}
