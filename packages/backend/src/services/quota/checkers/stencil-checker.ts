/**
 * Stencil Cloud (omp pass) subscription quota checker: the 5-hour and weekly
 * windows of `GET /v1/usage`. See docs/STENCIL.md.
 */

import { z } from 'zod';

import { OAuthAuthManager } from '../../oauth/oauth-auth-manager';
import type { OAuthProvider } from '../../oauth/oauth-providers';
import { STENCIL_ORIGIN, STENCIL_PROVIDER_ID, stencilHeaders } from '../../oauth/stencil';
import { defineChecker } from '../checker-registry';

const windowSchema = z.object({
  usedFraction: z.number(),
  /** Unix seconds. */
  resetsAt: z.number().nullable(),
});

const usageSchema = z.object({
  windows: z.object({ rolling5h: windowSchema, weekly7d: windowSchema }),
});

const WINDOWS = [
  { key: 'rolling5h', label: '5-hour', periodValue: 5, periodUnit: 'hour' },
  { key: 'weekly7d', label: 'Weekly', periodValue: 1, periodUnit: 'week' },
] as const;

export default defineChecker({
  type: 'stencil',
  displayName: 'Stencil',
  optionsSchema: z.object({
    oauthProvider: z.string().optional(),
    oauthAccountId: z.string().optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  async check(ctx) {
    const provider = ctx.getOption<string>('oauthProvider', STENCIL_PROVIDER_ID);
    const accountId = ctx.getOption<string>('oauthAccountId', '').trim() || undefined;
    const auth = OAuthAuthManager.getInstance();
    const timeoutMs = ctx.getOption<number>('timeoutMs', 15000);
    const send = (token: string) =>
      fetch(`${STENCIL_ORIGIN}/v1/usage`, {
        headers: stencilHeaders(token),
        signal: AbortSignal.timeout(timeoutMs),
      });

    let response = await send(await auth.getApiKey(provider as OAuthProvider, accountId));
    if (response.status === 401) {
      response = await send(
        await auth.getApiKey(provider as OAuthProvider, accountId, {
          forceRefresh: true,
          signal: AbortSignal.timeout(timeoutMs),
        })
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Stencil rejected the login (HTTP ${response.status}); sign in again.`);
    }
    if (!response.ok) {
      throw new Error(`Stencil usage request failed with status ${response.status}`);
    }

    const { windows } = usageSchema.parse(await response.json());
    return WINDOWS.map(({ key, ...period }) => {
      const { usedFraction, resetsAt } = windows[key];
      const used = Math.min(Math.max(usedFraction * 100, 0), 100);
      return ctx.allowance({
        key,
        ...period,
        periodCycle: 'rolling',
        unit: 'percentage',
        used,
        remaining: 100 - used,
        resetsAt: resetsAt === null ? undefined : new Date(resetsAt * 1000).toISOString(),
      });
    });
  },
});
