import { z } from 'zod';

import type { Meter } from '../../../types/meter';
import { logger } from '../../../utils/logger';
import { CHECKER_FETCH_TIMEOUT_MS, defineChecker } from '../checker-registry';

interface NeuralwattQuotaResponse {
  balance: {
    credits_remaining_usd: number;
    total_credits_usd: number;
    credits_used_usd: number;
    accounting_method: string;
  };
  usage?: {
    lifetime?: { cost_usd: number; requests: number; tokens: number; energy_kwh: number };
    current_month?: { cost_usd: number; requests: number; tokens: number; energy_kwh: number };
  };
  limits?: { overage_limit_usd: number | null; rate_limit_tier: string };
  subscription?: {
    plan: string;
    status: string;
    billing_interval: string;
    current_period_start: string;
    current_period_end: string;
    auto_renew: boolean;
    kwh_included: number;
    kwh_used: number;
    kwh_remaining: number;
    in_overage: boolean;
  } | null;
  daily_free_energy?: {
    kwh_included: number;
    kwh_used: number;
    kwh_remaining: number;
    reset_at?: string | null;
    model_labels?: string[];
  } | null;
  key?: { name: string; allowance: number | null };
}

const DAY_MS = 24 * 60 * 60 * 1000;
// Prepaid multi-month plans release the energy allowance in 30-day cycles from the billing start:
// https://docs.neuralwatt.com/billing/faq
const PREPAID_CYCLE_DAYS = 30;
const LONGEST_MONTH_MS = 31 * DAY_MS;

/** The energy allowance window, which is shorter than a prepaid billing period. */
function energyCycle(startMs: number, endMs: number) {
  if (!(endMs - startMs > LONGEST_MONTH_MS)) {
    return { periodValue: 1, periodUnit: 'month' as const, resetMs: endMs };
  }

  const cycleMs = PREPAID_CYCLE_DAYS * DAY_MS;
  const cyclesStarted = Math.floor((Date.now() - startMs) / cycleMs) + 1;
  return {
    periodValue: PREPAID_CYCLE_DAYS,
    periodUnit: 'day' as const,
    resetMs: Math.min(endMs, startMs + cyclesStarted * cycleMs),
  };
}

export default defineChecker({
  type: 'neuralwatt',
  displayName: 'Neuralwatt',
  optionsSchema: z.object({
    apiKey: z.string().min(1, 'Neuralwatt API key is required'),
    endpoint: z.string().url().optional(),
  }),
  async check(ctx) {
    const apiKey = ctx.requireOption<string>('apiKey');
    const endpoint = ctx.getOption<string>('endpoint', 'https://api.neuralwatt.com/v1/quota');

    logger.silly(`Calling ${endpoint}`);
    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(CHECKER_FETCH_TIMEOUT_MS),
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);

    const data: NeuralwattQuotaResponse = await response.json();
    const meters: Meter[] = [];

    // Availability is OR-based (see https://portal.neuralwatt.com/docs/billing/faq
    // "How do my subscription allowance and credit balance work together?"):
    // the subscription allowance is consumed first and credits are only touched
    // once the allowance is exhausted. A $0 credit balance must not block the
    // provider while subscription kWh remains, and vice versa — exhausted quota
    // must not block while credits remain. The quota scheduler marks the
    // provider exhausted when ANY meter is exhausted, so when either funding
    // source is usable we downgrade the other (exhausted) meter to non-blocking
    // to avoid a false provider-wide cooldown (issue #898).
    const creditRemaining = data.balance?.credits_remaining_usd;
    const hasUsableCredit = Number.isFinite(creditRemaining) && (creditRemaining as number) > 0;

    const subForAvailability = data.subscription;
    // Statuses that still grant usable allowance: active, trialing, and
    // canceling (still active until period end). past_due / paused do not.
    const USABLE_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing', 'canceling']);
    let hasUsableSubscription = false;
    if (subForAvailability) {
      const statusUsable = USABLE_SUBSCRIPTION_STATUSES.has(
        String(subForAvailability.status ?? '').toLowerCase()
      );
      const quotaNumbersValid =
        Number.isFinite(subForAvailability.kwh_included) &&
        Number.isFinite(subForAvailability.kwh_used) &&
        Number.isFinite(subForAvailability.kwh_remaining);
      const quotaRemaining = quotaNumbersValid && (subForAvailability.kwh_remaining as number) > 0;
      let periodValid = true;
      if (subForAvailability.current_period_end) {
        const endMs = Date.parse(subForAvailability.current_period_end);
        periodValid = Number.isFinite(endMs) && endMs > Date.now();
      }
      hasUsableSubscription = statusUsable && quotaRemaining && periodValid;
    }

    // Daily free energy is consumed before subscription energy and credits on
    // the models a running promo covers. When it remains, the provider is
    // usable even if both other funding sources are exhausted, so include it
    // in the OR-based availability check.
    const dailyFree = data.daily_free_energy;
    const hasUsableDailyFree =
      dailyFree != null &&
      Number.isFinite(dailyFree.kwh_included) &&
      Number.isFinite(dailyFree.kwh_used) &&
      Number.isFinite(dailyFree.kwh_remaining) &&
      dailyFree.kwh_remaining > 0;

    const eitherSourceUsable = hasUsableCredit || hasUsableSubscription || hasUsableDailyFree;

    let hasPrimaryFundingMeter = false;

    if (data.balance && Number.isFinite(data.balance.credits_remaining_usd)) {
      meters.push(
        ctx.balance({
          key: 'credit_balance',
          label: 'Credit balance',
          unit: 'usd',
          limit: Number.isFinite(data.balance.total_credits_usd)
            ? data.balance.total_credits_usd
            : undefined,
          used: Number.isFinite(data.balance.credits_used_usd)
            ? data.balance.credits_used_usd
            : undefined,
          remaining: data.balance.credits_remaining_usd,
        })
      );
      hasPrimaryFundingMeter = true;
    }

    if (data.subscription) {
      const sub = data.subscription;
      if (
        Number.isFinite(sub.kwh_included) &&
        Number.isFinite(sub.kwh_used) &&
        Number.isFinite(sub.kwh_remaining)
      ) {
        const endMs = sub.current_period_end ? Date.parse(sub.current_period_end) : NaN;
        const { periodValue, periodUnit, resetMs } = energyCycle(
          Date.parse(sub.current_period_start),
          endMs
        );
        const quotaMeter = ctx.allowance({
          key: 'energy_quota',
          label: 'Monthly',
          unit: 'kwh',
          limit: sub.kwh_included,
          used: sub.kwh_used,
          remaining: sub.kwh_remaining,
          periodValue,
          periodUnit,
          periodCycle: 'fixed',
          ...(Number.isFinite(resetMs) ? { resetsAt: new Date(resetMs).toISOString() } : {}),
        });
        // A subscription in a non-usable status (past_due/paused) or with an
        // expired period grants no usable allowance even when kwh_remaining > 0,
        // so force the meter exhausted. The OR-normalization below still
        // downgrades it when credits cover (eitherSourceUsable).
        if (!hasUsableSubscription && quotaMeter.status !== 'exhausted') {
          quotaMeter.status = 'exhausted';
          quotaMeter.utilizationPercent = 100;
        }
        meters.push(quotaMeter);
        hasPrimaryFundingMeter = true;
      }
    }

    // Today's daily free energy, when a promo is running (null otherwise).
    if (
      dailyFree &&
      Number.isFinite(dailyFree.kwh_included) &&
      Number.isFinite(dailyFree.kwh_used) &&
      Number.isFinite(dailyFree.kwh_remaining)
    ) {
      const resetMs = dailyFree.reset_at ? Date.parse(dailyFree.reset_at) : NaN;
      meters.push(
        ctx.allowance({
          key: 'daily_free_energy',
          label: 'Daily free energy',
          unit: 'kwh',
          limit: dailyFree.kwh_included,
          used: dailyFree.kwh_used,
          remaining: dailyFree.kwh_remaining,
          periodValue: 1,
          periodUnit: 'day',
          periodCycle: 'fixed',
          // Supplemental: it only covers the promo's models and is consumed
          // before the plan/credits, so it must never gate the provider. A
          // threshold above 100 disables both utilization and status gating
          // in the scheduler no matter what the configured threshold is.
          exhaustionThreshold: 101,
          ...(Number.isFinite(resetMs) ? { resetsAt: new Date(resetMs).toISOString() } : {}),
        })
      );
    }

    // Daily free energy is supplemental: a response without balance or
    // subscription data has no primary funding source and must not keep the
    // provider routable on free energy alone.
    if (!hasPrimaryFundingMeter)
      throw new Error('No valid balance or subscription data received from Neuralwatt API');

    if (eitherSourceUsable) {
      for (const meter of meters) {
        if (meter.status === 'exhausted') {
          meter.status = 'ok';
          if (typeof meter.utilizationPercent === 'number') {
            meter.utilizationPercent = 'not_applicable';
          }
        }
      }
    }

    logger.debug(`Returning ${meters.length} meters`);
    return meters;
  },
});
