import { z } from 'zod';

import { logger } from '../../../utils/logger';
import { CHECKER_FETCH_TIMEOUT_MS, defineChecker } from '../checker-registry';

const DEFAULT_ENDPOINT = 'https://opencode.ai/inference/go/v1/usage';

const GoMeterSchema = z.object({
  status: z.enum(['ok', 'rate-limited']),
  percent: z.number().min(0).max(100),
  resetsAt: z.iso.datetime({ offset: true }),
});

const GoUsageResponseSchema = z.object({
  usage: z.object({
    rolling: GoMeterSchema,
    weekly: GoMeterSchema,
    monthly: GoMeterSchema,
  }),
});

export default defineChecker({
  type: 'opencode-go',
  displayName: 'OpenCode Go',
  meterOrder: ['rolling_5h', 'weekly', 'monthly'],
  optionsSchema: z.object({
    apiKey: z.string().min(1, 'OpenCode Go API key is required'),
    endpoint: z.url().optional(),
  }),
  async check(ctx) {
    const apiKey = ctx.getOption<string>('apiKey', '').trim();
    if (!apiKey) {
      throw new Error(
        'OpenCode Go requires an API key. Set the provider API key or options.apiKey to your OpenCode Go key.'
      );
    }
    const endpoint = ctx.getOption<string>('endpoint', '').trim() || DEFAULT_ENDPOINT;

    logger.silly(`Fetching OpenCode Go usage: ${endpoint}`);

    const response = await fetch(endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(CHECKER_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`OpenCode Go usage error ${response.status}: ${response.statusText}`);
    }

    const { usage } = GoUsageResponseSchema.parse(await response.json());

    const windows = [
      {
        key: 'rolling_5h',
        label: 'Rolling 5h quota',
        meter: usage.rolling,
        periodValue: 5,
        periodUnit: 'hour',
      },
      {
        key: 'weekly',
        label: 'Weekly',
        meter: usage.weekly,
        periodValue: 7,
        periodUnit: 'day',
      },
      {
        key: 'monthly',
        label: 'Monthly quota',
        meter: usage.monthly,
        periodValue: 1,
        periodUnit: 'month',
      },
    ] as const;

    const meters = windows.map(({ key, label, meter, periodValue, periodUnit }) =>
      ctx.allowance({
        key,
        label,
        unit: 'percentage',
        used: meter.percent,
        remaining: Math.max(0, 100 - meter.percent),
        periodValue,
        periodUnit,
        periodCycle: 'rolling',
        resetsAt: new Date(meter.resetsAt).toISOString(),
      })
    );

    logger.debug(`Returning ${meters.length} OpenCode Go meter(s)`);
    return meters;
  },
});
