import { beforeEach, describe, expect, test } from 'bun:test';

import { getDatabase, getSchema } from '../../../db/client';
import { listOAuthEvents, OAUTH_EVENTS_PER_ACCOUNT, recordOAuthEvent } from '../oauth-events';

describe('OAuth lifecycle events', () => {
  beforeEach(async () => {
    await (getDatabase() as ReturnType<typeof getDatabase> & { delete: Function }).delete(
      getSchema().oauthEvents
    );
  });

  test('returns an account history newest first', async () => {
    await recordOAuthEvent('anthropic', 'work', 'login', { expiresAt: 1_900_000_000_000 });
    await recordOAuthEvent('anthropic', 'work', 'refresh_failed', {
      retryAt: 1_900_000_060_000,
      reason: 'invalid_grant',
    });
    await recordOAuthEvent('anthropic', 'other', 'deleted');

    const events = await listOAuthEvents({ accountId: 'work', limit: 10 });

    expect(events).toMatchObject([
      { event: 'refresh_failed', retryAt: 1_900_000_060_000, reason: 'invalid_grant' },
      { event: 'login', expiresAt: 1_900_000_000_000 },
    ]);
  });

  test('does not store error text or tokens passed as a reason', async () => {
    for (const reason of [
      'Request failed: Bearer abc.def',
      'sk-ant-oat01-AbCdEf123456',
      'a'.repeat(40),
    ]) {
      await recordOAuthEvent('anthropic', 'work', 'refresh_failed', { reason });
    }

    const events = await listOAuthEvents({ limit: 10 });

    expect(events.map((event) => event.reason)).toEqual([
      'unspecified',
      'unspecified',
      'unspecified',
    ]);
  });

  test('drops only the oldest events of the account that exceeds its cap', async () => {
    await recordOAuthEvent('anthropic', 'other', 'login');
    await recordOAuthEvent('anthropic', 'work', 'login');
    for (let i = 0; i < OAUTH_EVENTS_PER_ACCOUNT; i++) {
      await recordOAuthEvent('anthropic', 'work', 'refresh');
    }

    const work = await listOAuthEvents({ accountId: 'work', limit: 1000 });

    expect(work).toHaveLength(OAUTH_EVENTS_PER_ACCOUNT);
    expect(work.every((event) => event.event === 'refresh')).toBe(true);
    expect(await listOAuthEvents({ accountId: 'other', limit: 10 })).toHaveLength(1);
  });

  test('resolves when the event cannot be written', async () => {
    await expect(
      recordOAuthEvent(null as unknown as string, 'work', 'login')
    ).resolves.toBeUndefined();
  });
});
