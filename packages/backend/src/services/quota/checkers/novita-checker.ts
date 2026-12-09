import { z } from 'zod';

import { logger } from '../../../utils/logger';
import { CHECKER_FETCH_TIMEOUT_MS, defineChecker } from '../checker-registry';

interface NovitaBalanceResponse {
  availableBalance: string;
}

export default defineChecker({
  type: 'novita',
  displayName: 'Novita',
  optionsSchema: z.object({
    apiKey: z.string().min(1, 'Novita API key is required'),
    endpoint: z.string().url().optional(),
  }),
  async check(ctx) {
    const apiKey = ctx.requireOption<string>('apiKey');
    const endpoint = ctx.getOption<string>(
      'endpoint',
      'https://api.novita.ai/openapi/v1/billing/balance/detail'
    );

    logger.silly(`Calling ${endpoint}`);
    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(CHECKER_FETCH_TIMEOUT_MS),
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);

    const data: NovitaBalanceResponse = await response.json();
    // Balance fields are in 0.0001 USD, convert to USD
    const remaining = parseFloat(data.availableBalance) / 10000;

    return [
      ctx.balance({
        key: 'balance',
        label: 'Account balance',
        unit: 'usd',
        remaining,
      }),
    ];
  },
});
