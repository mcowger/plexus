import { z } from 'zod';

import { logger } from '../../../utils/logger';
import { CHECKER_FETCH_TIMEOUT_MS, defineChecker } from '../checker-registry';

interface MartllmBalanceResponse {
  balance_usd?: number;
  held_usd?: number;
  available_usd: number;
}

export default defineChecker({
  type: 'martllm',
  displayName: 'MartLLM',
  optionsSchema: z.object({
    apiKey: z.string().min(1, 'MartLLM API key is required'),
    endpoint: z.string().url().optional(),
  }),
  async check(ctx) {
    const apiKey = ctx.requireOption<string>('apiKey');
    const endpoint = ctx.getOption<string>('endpoint', 'https://api.martllm.com/v1/balance');

    logger.silly(`Calling ${endpoint}`);
    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(CHECKER_FETCH_TIMEOUT_MS),
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `HTTP ${response.status}: ${response.statusText}${body ? ` - ${body.slice(0, 200)}` : ''}`
      );
    }

    const data: MartllmBalanceResponse = await response.json();
    if (typeof data.available_usd !== 'number' || !Number.isFinite(data.available_usd)) {
      throw new Error('Unexpected response: missing available_usd');
    }

    return [
      ctx.balance({
        key: 'balance',
        label: 'Account balance',
        unit: 'usd',
        remaining: data.available_usd,
      }),
    ];
  },
});
