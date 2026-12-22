import { ModelTarget } from '../../../config';
import { findPricingRange } from '../../../utils/calculate-costs';
import { EnrichedModelTarget, type PromptTokenEstimate, Selector } from './base';

function calculatePriceForTarget(
  pricing: any,
  inputTokens: number,
  outputTokens: number,
  getPromptTokens?: PromptTokenEstimate,
  cachedTokens: number = 0,
  cacheWriteTokens: number = 0
): number {
  if (!pricing) return 0;

  if (pricing.source === 'simple') {
    const inputCost = (inputTokens / 1_000_000) * (pricing.input || 0);
    const outputCost = (outputTokens / 1_000_000) * (pricing.output || 0);
    const cachedCost = pricing.cached ? (cachedTokens / 1_000_000) * pricing.cached : 0;
    const cacheWriteCost = pricing.cache_write
      ? (cacheWriteTokens / 1_000_000) * pricing.cache_write
      : 0;
    return inputCost + outputCost + cachedCost + cacheWriteCost;
  } else if (pricing.source === 'defined' && Array.isArray(pricing.range)) {
    const match = findPricingRange(pricing.range, getPromptTokens?.() || inputTokens);

    if (match) {
      const inputCost = (inputTokens / 1_000_000) * (match.input_per_m || 0);
      const outputCost = (outputTokens / 1_000_000) * (match.output_per_m || 0);
      const cachedCost = (cachedTokens / 1_000_000) * (match.cached_per_m || 0);
      const cacheWriteCost = (cacheWriteTokens / 1_000_000) * (match.cache_write_per_m || 0);
      return inputCost + outputCost + cachedCost + cacheWriteCost;
    }
    return 0;
  } else if (pricing.source === 'openrouter' && pricing.slug) {
    const { PricingManager } = require('../../observability/pricing-manager');
    const openRouterPricing = PricingManager.getInstance().getPricing(pricing.slug);
    if (openRouterPricing) {
      const promptRate = parseFloat(openRouterPricing.prompt) || 0;
      const completionRate = parseFloat(openRouterPricing.completion) || 0;
      const cacheReadRate = parseFloat(openRouterPricing.input_cache_read || '0') || 0;
      const cacheWriteRate = parseFloat(openRouterPricing.input_cache_write || '0') || 0;
      return (
        inputTokens * promptRate +
        outputTokens * completionRate +
        cachedTokens * cacheReadRate +
        cacheWriteTokens * cacheWriteRate
      );
    }
    return 0;
  } else if (pricing.source === 'default') {
    const inputCost = (inputTokens / 1_000_000) * (pricing.input || 0);
    const outputCost = (outputTokens / 1_000_000) * (pricing.output || 0);
    return inputCost + outputCost;
  }

  return 0;
}

export class CostSelector extends Selector {
  select(targets: ModelTarget[], getPromptTokens?: PromptTokenEstimate): ModelTarget | null {
    if (!targets || targets.length === 0) {
      return null;
    }

    // Compare rates on a simulated token mix; the estimated prompt length only picks the tier.
    const simulatedInputTokens = 1000;
    const simulatedOutputTokens = 500;

    let lowestCost = Infinity;
    let cheapestTarget: ModelTarget | null = null;

    for (const target of targets) {
      const enrichedTarget = target as EnrichedModelTarget; // Targets are enriched with route by Router
      const pricing = enrichedTarget.route?.modelConfig?.pricing;
      const cost = calculatePriceForTarget(
        pricing,
        simulatedInputTokens,
        simulatedOutputTokens,
        getPromptTokens
      );

      if (cost < lowestCost) {
        lowestCost = cost;
        cheapestTarget = target;
      }
    }

    return cheapestTarget;
  }
}
