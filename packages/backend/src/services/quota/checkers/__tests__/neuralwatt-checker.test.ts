import { beforeEach, describe, expect, it, jest, mock, spyOn, test } from 'bun:test';

import { createMeterContext, isCheckerRegistered } from '../../checker-registry';
import checkerDef from '../neuralwatt-checker';

const makeCtx = (options: Record<string, unknown> = {}) =>
  createMeterContext('neuralwatt-test', 'neuralwatt', { apiKey: 'nw-api-key', ...options });

const futureEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
const pastEnd = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

const makeResponse = (
  overrides: {
    credits_remaining_usd?: number;
    total_credits_usd?: number;
    credits_used_usd?: number;
    subscription?: Record<string, unknown> | null | undefined;
    daily_free_energy?: Record<string, unknown> | null;
  } = {}
) => {
  const {
    subscription = 'default',
    daily_free_energy = null,
    ...balanceOverrides
  } = overrides as {
    subscription?: unknown;
  } & Record<string, unknown>;
  return {
    snapshot_at: new Date().toISOString(),
    balance: {
      credits_remaining_usd: 32.6774,
      total_credits_usd: 52.34,
      credits_used_usd: 19.6626,
      accounting_method: 'energy',
      ...balanceOverrides,
    },
    usage: {},
    limits: { overage_limit_usd: null, rate_limit_tier: 'standard' },
    subscription:
      subscription === 'default'
        ? {
            plan: 'basic',
            status: 'active',
            billing_interval: 'month',
            current_period_start: new Date().toISOString(),
            current_period_end: futureEnd,
            auto_renew: true,
            kwh_included: 20.0,
            kwh_used: 17.647,
            kwh_remaining: 2.353,
            in_overage: false,
          }
        : (subscription as Record<string, unknown> | null | undefined),
    daily_free_energy,
    key: { name: 'test-key', allowance: null },
  };
};

describe('neuralwatt checker', () => {
  const setFetchMock = (impl: (...args: unknown[]) => Promise<Response>): void => {
    spyOn(globalThis, 'fetch').mockImplementation(mock(impl) as unknown as typeof fetch);
  };

  const mockQuota = (payload: unknown) => {
    setFetchMock(
      async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
  };

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('is registered under neuralwatt', () => {
    expect(isCheckerRegistered('neuralwatt')).toBe(true);
  });

  it('issue #898: $0 credit with remaining subscription quota does not exhaust', async () => {
    mockQuota(makeResponse({ credits_remaining_usd: 0 }));

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(2);
    const credit = meters.find((m) => m.key === 'credit_balance')!;
    const quota = meters.find((m) => m.key === 'energy_quota')!;
    expect(credit.remaining).toBe(0);
    expect(quota.remaining).toBe(2.353);
    expect(quota.label).toBe('Basic plan energy quota');
    // Neither meter may signal exhaustion, otherwise the scheduler injects a
    // provider-wide indefinite cooldown ("until positive balance").
    expect(meters.some((m) => m.status === 'exhausted')).toBe(false);
    expect(credit.status).toBe('ok');
    expect(quota.status).not.toBe('exhausted');
  });

  it('exhausted quota with positive credit does not exhaust', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 10,
        subscription: {
          plan: 'basic',
          status: 'active',
          billing_interval: 'month',
          current_period_start: new Date().toISOString(),
          current_period_end: futureEnd,
          auto_renew: true,
          kwh_included: 20.0,
          kwh_used: 20.0,
          kwh_remaining: 0,
          in_overage: true,
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(2);
    expect(meters.some((m) => m.status === 'exhausted')).toBe(false);
  });

  it('both sources exhausted still blocks the provider', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 0,
        subscription: {
          plan: 'basic',
          status: 'active',
          billing_interval: 'month',
          current_period_start: new Date().toISOString(),
          current_period_end: futureEnd,
          auto_renew: true,
          kwh_included: 20.0,
          kwh_used: 20.0,
          kwh_remaining: 0,
          in_overage: true,
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(2);
    expect(meters.some((m) => m.status === 'exhausted')).toBe(true);
  });

  it('past_due subscription with $0 credit still blocks', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 0,
        subscription: {
          plan: 'basic',
          status: 'past_due',
          billing_interval: 'month',
          current_period_start: new Date().toISOString(),
          current_period_end: futureEnd,
          auto_renew: true,
          kwh_included: 20.0,
          kwh_used: 17.647,
          kwh_remaining: 2.353,
          in_overage: false,
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters.some((m) => m.status === 'exhausted')).toBe(true);
  });

  it('expired subscription period with $0 credit still blocks', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 0,
        subscription: {
          plan: 'basic',
          status: 'active',
          billing_interval: 'month',
          current_period_start: new Date().toISOString(),
          current_period_end: pastEnd,
          auto_renew: true,
          kwh_included: 20.0,
          kwh_used: 17.647,
          kwh_remaining: 2.353,
          in_overage: false,
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters.some((m) => m.status === 'exhausted')).toBe(true);
  });

  it('PAYG-only account with $0 credit still blocks', async () => {
    mockQuota(makeResponse({ credits_remaining_usd: 0, subscription: null }));

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(1);
    expect(meters[0]?.key).toBe('credit_balance');
    expect(meters[0]?.status).toBe('exhausted');
  });

  it('PAYG-only account with positive credit stays healthy', async () => {
    mockQuota(makeResponse({ credits_remaining_usd: 5.5, subscription: null }));

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(1);
    expect(meters[0]?.status).not.toBe('exhausted');
  });

  it('malformed subscription date with $0 credit still blocks without throwing', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 0,
        subscription: {
          plan: 'basic',
          status: 'active',
          billing_interval: 'month',
          current_period_start: new Date().toISOString(),
          current_period_end: 'not-a-date',
          auto_renew: true,
          kwh_included: 20.0,
          kwh_used: 17.647,
          kwh_remaining: 2.353,
          in_overage: false,
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(2);
    expect(meters.some((m) => m.status === 'exhausted')).toBe(true);
  });

  it('unusable (paused) subscription with remaining quota and no credits still blocks', async () => {
    mockQuota({
      snapshot_at: new Date().toISOString(),
      limits: { overage_limit_usd: null, rate_limit_tier: 'standard' },
      subscription: {
        plan: 'basic',
        status: 'paused',
        billing_interval: 'month',
        current_period_start: new Date().toISOString(),
        current_period_end: futureEnd,
        auto_renew: true,
        kwh_included: 20.0,
        kwh_used: 17.647,
        kwh_remaining: 2.353,
        in_overage: false,
      },
      key: { name: 'test-key', allowance: null },
    });

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(1);
    expect(meters[0]?.key).toBe('energy_quota');
    expect(meters[0]?.status).toBe('exhausted');
  });

  it('unusable (paused) subscription with remaining quota but positive credit stays healthy', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 5,
        subscription: {
          plan: 'basic',
          status: 'paused',
          billing_interval: 'month',
          current_period_start: new Date().toISOString(),
          current_period_end: futureEnd,
          auto_renew: true,
          kwh_included: 20.0,
          kwh_used: 17.647,
          kwh_remaining: 2.353,
          in_overage: false,
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(2);
    expect(meters.some((m) => m.status === 'exhausted')).toBe(false);
  });

  it('exposes daily free energy as a day allowance meter', async () => {
    const resetAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
    mockQuota(
      makeResponse({
        daily_free_energy: {
          kwh_included: 0.15,
          kwh_used: 0.0421,
          kwh_remaining: 0.1079,
          reset_at: resetAt,
          model_labels: ['DeepSeek-V4.1-Flash'],
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(3);
    const daily = meters.find((m) => m.key === 'daily_free_energy')!;
    expect(daily.kind).toBe('allowance');
    expect(daily.label).toBe('Daily free energy');
    expect(daily.unit).toBe('kwh');
    expect(daily.limit).toBe(0.15);
    expect(daily.used).toBe(0.0421);
    expect(daily.remaining).toBe(0.1079);
    expect(daily.periodValue).toBe(1);
    expect(daily.periodUnit).toBe('day');
    expect(daily.periodCycle).toBe('fixed');
    expect(daily.resetsAt).toBe(resetAt);
    expect(daily.status).toBe('ok');
    // Exhausted free energy must never generate a provider cooldown.
    expect(daily.exhaustionThreshold).toBe(101);
  });

  it('daily free energy remaining with $0 credit and no subscription does not block', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 0,
        subscription: null,
        daily_free_energy: {
          kwh_included: 0.15,
          kwh_used: 0.0421,
          kwh_remaining: 0.1079,
          reset_at: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(2);
    expect(meters.find((m) => m.key === 'credit_balance')?.status).toBe('ok');
    expect(meters.find((m) => m.key === 'daily_free_energy')?.status).not.toBe('exhausted');
  });

  it('spent daily free energy with positive credit does not exhaust', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 5,
        subscription: null,
        daily_free_energy: {
          kwh_included: 0.15,
          kwh_used: 0.15,
          kwh_remaining: 0,
          reset_at: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(2);
    expect(meters.some((m) => m.status === 'exhausted')).toBe(false);
    const daily = meters.find((m) => m.key === 'daily_free_energy')!;
    expect(daily.remaining).toBe(0);
    expect(daily.utilizationPercent).toBe('not_applicable');
    expect(daily.exhaustionThreshold).toBe(101);
  });

  it('rejects responses with only daily free energy and no primary funding data', async () => {
    mockQuota({
      snapshot_at: new Date().toISOString(),
      daily_free_energy: {
        kwh_included: 0.15,
        kwh_used: 0.15,
        kwh_remaining: 0,
        reset_at: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
      },
    });

    let message = '';
    try {
      await checkerDef.check(makeCtx());
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe('No valid balance or subscription data received from Neuralwatt API');
  });

  it('falls back to a generic energy quota label when the plan name is missing', async () => {
    mockQuota(
      makeResponse({
        subscription: {
          plan: null,
          status: 'active',
          billing_interval: 'month',
          current_period_start: new Date().toISOString(),
          current_period_end: futureEnd,
          auto_renew: true,
          kwh_included: 20.0,
          kwh_used: 17.647,
          kwh_remaining: 2.353,
          in_overage: false,
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters.find((m) => m.key === 'energy_quota')?.label).toBe('Energy quota');
  });

  it('skips daily free energy with malformed values', async () => {
    mockQuota(
      makeResponse({
        daily_free_energy: {
          kwh_included: 0.15,
          kwh_used: null,
          kwh_remaining: 0.1079,
          reset_at: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters.find((m) => m.key === 'daily_free_energy')).toBeUndefined();
  });

  it('malformed subscription date with positive credit stays healthy without resetsAt', async () => {
    mockQuota(
      makeResponse({
        credits_remaining_usd: 5,
        subscription: {
          plan: 'basic',
          status: 'active',
          billing_interval: 'month',
          current_period_start: new Date().toISOString(),
          current_period_end: 'not-a-date',
          auto_renew: true,
          kwh_included: 20.0,
          kwh_used: 20.0,
          kwh_remaining: 0,
          in_overage: true,
        },
      })
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(2);
    expect(meters.some((m) => m.status === 'exhausted')).toBe(false);
    expect(meters.find((m) => m.key === 'energy_quota')?.resetsAt).toBeUndefined();
  });
});
