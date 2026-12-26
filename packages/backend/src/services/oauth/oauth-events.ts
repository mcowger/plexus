import { and, desc, eq, gte, notInArray, sql } from 'drizzle-orm';

import type { oauthEvents as sqliteOAuthEvents } from '../../../drizzle/schema/sqlite/oauth-events';
import { getDatabase, getSchema } from '../../db/client';
import { logger } from '../../utils/logger';

export type OAuthEvent =
  | 'login'
  | 'refresh'
  | 'refresh_failed'
  | 'persistence_failed'
  | 'persistence_recovered'
  | 'deleted';

export interface OAuthEventDetails {
  expiresAt?: number;
  retryAt?: number;
  /** Machine code such as `invalid_grant`. Anything else is stored as `unspecified`. */
  reason?: string;
}

export interface OAuthEventRecord extends OAuthEventDetails {
  id: number;
  provider: string;
  accountId: string;
  event: OAuthEvent;
  createdAt: number;
}

/** History retained for each provider/account pair. */
export const OAUTH_EVENTS_PER_ACCOUNT = 200;

// Lowercase snake_case with short segments: rejects error messages and token-shaped strings.
const REASON_CODE = /^(?=.{1,64}$)[a-z][a-z0-9]{0,15}(?:_[a-z0-9]{1,16})*$/;

const timestamp = (value: number | undefined): number | null =>
  Number.isSafeInteger(value) && value! > 0 ? value! : null;

/** Appends to the OAuth lifecycle history. Best effort: never rejects. */
export async function recordOAuthEvent(
  provider: string,
  accountId: string,
  event: OAuthEvent,
  details: OAuthEventDetails = {}
): Promise<void> {
  try {
    const db = getDatabase() as any;
    const { oauthEvents } = getSchema();
    const { reason } = details;

    await db.insert(oauthEvents).values({
      provider,
      accountId,
      event,
      createdAt: Date.now(),
      expiresAt: timestamp(details.expiresAt),
      retryAt: timestamp(details.retryAt),
      reason: reason ? (REASON_CODE.test(reason) ? reason : 'unspecified') : null,
    });

    const sameAccount = and(
      eq(oauthEvents.provider, provider),
      eq(oauthEvents.accountId, accountId)
    );
    const retained = db
      .select({ id: oauthEvents.id })
      .from(oauthEvents)
      .where(sameAccount)
      .orderBy(desc(oauthEvents.id))
      .limit(OAUTH_EVENTS_PER_ACCOUNT);
    await db.delete(oauthEvents).where(and(sameAccount, notInArray(oauthEvents.id, retained)));
  } catch {
    // The underlying error carries the bound query parameters, so it is not logged.
    logger.warn(`Failed to record OAuth '${event}' event for ${provider}/${accountId}`);
  }
}

// A possible 30-day refresh limit is not a guaranteed expiry. Give three days' notice.
const ANTHROPIC_LOGIN_WARNING_MS = 27 * 24 * 60 * 60 * 1000;

export async function getAnthropicLoginAlerts(now = Date.now()) {
  const db = getDatabase();
  const { oauthCredentials: c, oauthEvents: e } = getSchema();
  const rows: {
    accountId: string;
    loginAt: number | null;
    failed: number;
    rejected: number;
    succeeded: number;
  }[] = await db
    .select({
      accountId: c.accountId,
      loginAt: c.lastLoginAt,
      rejected: sql`max(case when ${e.event} = 'refresh_failed' and ${e.reason} in ('invalid_grant', 'invalid_refresh_token', 'http_401') then ${e.id} else 0 end)`,
      failed: sql`max(case when ${e.event} = 'refresh_failed' then ${e.id} else 0 end)`,
      succeeded: sql`max(case when ${e.event} in ('login', 'refresh', 'persistence_recovered') then ${e.id} else 0 end)`,
    })
    .from(c)
    .leftJoin(
      e,
      and(
        eq(e.provider, c.oauthProviderType),
        eq(e.accountId, c.accountId),
        gte(e.createdAt, c.createdAt)
      )
    )
    .where(eq(c.oauthProviderType, 'anthropic'))
    .groupBy(c.accountId, c.lastLoginAt);

  const alerts: { accountId: string; refreshFailed: boolean; reauthRequired: boolean }[] = [];
  for (const row of rows) {
    const refreshFailed = Number(row.failed) > Number(row.succeeded);
    if (refreshFailed || (row.loginAt != null && now - row.loginAt >= ANTHROPIC_LOGIN_WARNING_MS)) {
      alerts.push({
        accountId: row.accountId,
        refreshFailed,
        reauthRequired: Number(row.rejected) > Number(row.succeeded),
      });
    }
  }
  return alerts;
}

/** Newest first. */
export async function listOAuthEvents(filter: {
  provider?: string;
  accountId?: string;
  limit: number;
}): Promise<OAuthEventRecord[]> {
  const db = getDatabase() as any;
  const { oauthEvents } = getSchema();
  const rows = await db
    .select()
    .from(oauthEvents)
    .where(
      and(
        filter.provider ? eq(oauthEvents.provider, filter.provider) : undefined,
        filter.accountId ? eq(oauthEvents.accountId, filter.accountId) : undefined
      )
    )
    .orderBy(desc(oauthEvents.id))
    .limit(filter.limit);

  // Both dialects select the same row shape; the union db type cannot express it.
  return (rows as (typeof sqliteOAuthEvents.$inferSelect)[]).map(
    ({ expiresAt, retryAt, reason, event, ...row }) => ({
      ...row,
      event: event as OAuthEvent,
      ...(expiresAt != null ? { expiresAt } : {}),
      ...(retryAt != null ? { retryAt } : {}),
      ...(reason != null ? { reason } : {}),
    })
  );
}
