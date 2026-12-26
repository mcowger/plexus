/**
 * OAuth credential upsert bookkeeping and the config cache it drives.
 *
 * What must hold:
 *   - `setOAuthCredentials` tells a new login (`created`, plus any provider
 *     the slug backfill just linked) apart from a token rotation of an
 *     existing row, which reports neither;
 *   - `getOAuthCredentialTimestamps` exposes the row's lifecycle as numbers
 *     (connected once, refreshed on every save) or null when absent;
 */

import { afterEach, beforeEach, describe, expect, it, setSystemTime, test } from 'bun:test';

import {
  creds,
  oauthProvider,
  resetOAuthDatabase,
  rotated,
} from '../../../test/oauth-credential-test-utils';
import { BackupService } from '../../services/configuration/backup-service';
import { ConfigService } from '../../services/configuration/config-service';
import {
  getAnthropicLoginAlerts,
  OAUTH_EVENTS_PER_ACCOUNT,
  recordOAuthEvent,
} from '../../services/oauth/oauth-events';
import { closeDatabase } from '../client';
import { ConfigRepository } from '../config-repository';

describe('ConfigRepository OAuth credential upsert', () => {
  let repo: ConfigRepository;

  beforeEach(async () => {
    repo = await resetOAuthDatabase();
  });

  afterEach(async () => {
    await closeDatabase();
  });

  it('warns by login age, escalates refresh failures and clears on re-login', async () => {
    const start = Date.now();
    const warning = start + 27 * 86_400_000;
    try {
      setSystemTime(new Date(start));
      await repo.setOAuthCredentials('anthropic', 'seat', { ...creds, lastLoginAt: start });
      await repo.setOAuthCredentials('meta', 'seat', creds);
      await recordOAuthEvent('meta', 'seat', 'refresh_failed');
      await recordOAuthEvent('anthropic', 'seat', 'login');
      setSystemTime(new Date(warning - 1));
      await recordOAuthEvent('anthropic', 'seat', 'refresh');
      expect(await getAnthropicLoginAlerts()).toEqual([]);
      setSystemTime(new Date(warning));
      const soon = [{ accountId: 'seat', refreshFailed: false, reauthRequired: false }];
      expect(await getAnthropicLoginAlerts()).toEqual(soon);
      for (const reason of [
        'timeout',
        'dns_error',
        'connection_error',
        'http_429',
        'http_503',
        'refresh_error',
      ]) {
        await recordOAuthEvent('anthropic', 'seat', 'refresh_failed', { reason });
        expect(await getAnthropicLoginAlerts()).toEqual([
          { accountId: 'seat', refreshFailed: true, reauthRequired: false },
        ]);
      }
      for (const reason of ['invalid_grant', 'invalid_refresh_token', 'http_401']) {
        await recordOAuthEvent('anthropic', 'seat', 'refresh_failed', { reason });
        expect(await getAnthropicLoginAlerts()).toEqual([
          { accountId: 'seat', refreshFailed: true, reauthRequired: true },
        ]);
        await recordOAuthEvent('anthropic', 'seat', 'refresh');
        expect(await getAnthropicLoginAlerts()).toEqual(soon);
      }
      await repo.setOAuthCredentials('anthropic', 'seat', { ...creds, lastLoginAt: warning });
      await recordOAuthEvent('anthropic', 'seat', 'login');
      await repo.setOAuthCredentials('anthropic', 'seat', rotated);
      for (let i = 0; i < OAUTH_EVENTS_PER_ACCOUNT; i++) {
        await recordOAuthEvent('anthropic', 'seat', 'refresh');
      }
      expect(await getAnthropicLoginAlerts()).toEqual([]);
      expect(await getAnthropicLoginAlerts(warning + 27 * 86_400_000)).toEqual(soon);
      await repo.deleteOAuthCredentials('anthropic', 'seat');
      expect(await getAnthropicLoginAlerts()).toEqual([]);
    } finally {
      setSystemTime();
    }
  });

  it('recovers a retained legacy login and keeps its age across backup restore', async () => {
    ConfigService.resetInstance();
    try {
      await repo.setOAuthCredentials('anthropic', 'legacy', creds);
      await repo.setOAuthCredentials('anthropic', 'unknown', creds);
      await recordOAuthEvent('anthropic', 'legacy', 'login');
      const login = Date.now() + 86_400_000;
      setSystemTime(new Date(login));
      await recordOAuthEvent('anthropic', 'legacy', 'login');
      await ConfigService.getInstance().initialize();
      const backup = new BackupService();
      const envelope = await backup.exportConfigBackup();
      setSystemTime(new Date(login + 28 * 86_400_000));
      await backup.restoreConfigBackup(envelope);
      expect(await getAnthropicLoginAlerts()).toEqual([
        { accountId: 'legacy', refreshFailed: false, reauthRequired: false },
      ]);
      expect((await repo.getOAuthCredentials('anthropic', 'legacy'))?.lastLoginAt).toBe(login);
      expect(await getAnthropicLoginAlerts(login + 60 * 86_400_000)).toEqual([
        { accountId: 'legacy', refreshFailed: false, reauthRequired: false },
      ]);
    } finally {
      setSystemTime();
      ConfigService.resetInstance();
    }
  });

  it('reports a first login and the unlinked provider it backfilled', async () => {
    await repo.saveProvider('metasub', oauthProvider());

    const result = await repo.setOAuthCredentials('meta', 'metasub', creds);

    expect(result).toEqual({ created: true, linkedProviderSlugs: ['metasub'] });
    expect((await repo.getProvider('metasub'))?.oauth_account).toBe('metasub');
  });

  it('reports a first login with no link when no provider matches the slug', async () => {
    await repo.saveProvider('other', oauthProvider());
    await repo.saveProvider('metasub', { ...oauthProvider(), oauth_provider: 'openai-codex' });

    const result = await repo.setOAuthCredentials('meta', 'metasub', creds);

    expect(result).toEqual({ created: true, linkedProviderSlugs: [] });
  });

  it('round-trips the enterprise domain on insert and token rotation', async () => {
    await repo.setOAuthCredentials('github-copilot', 'work', {
      ...creds,
      enterpriseUrl: 'work.ghe.com',
    });
    expect((await repo.getOAuthCredentials('github-copilot', 'work'))?.enterpriseUrl).toBe(
      'work.ghe.com'
    );
    await repo.setOAuthCredentials('github-copilot', 'work', {
      ...rotated,
      enterpriseUrl: 'other.ghe.com',
    });
    expect((await repo.getOAuthCredentials('github-copilot', 'work'))?.enterpriseUrl).toBe(
      'other.ghe.com'
    );
  });

  it('reports a token rotation as neither created nor linking', async () => {
    await repo.saveProvider('metasub', oauthProvider());
    await repo.setOAuthCredentials('meta', 'metasub', creds);

    const result = await repo.setOAuthCredentials('meta', 'metasub', rotated);

    expect(result).toEqual({ created: false, linkedProviderSlugs: [] });
    expect(await repo.getOAuthCredentials('meta', 'metasub')).toEqual({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
      expiresAt: 2100000000,
      updatedAt: expect.any(Number),
    });
  });

  it('returns credential timestamps as numbers, keeping connectedAt across rotations', async () => {
    const before = Date.now();
    await repo.setOAuthCredentials('meta', 'metasub', creds);
    const first = await repo.getOAuthCredentialTimestamps('meta', 'metasub');

    expect(first).not.toBeNull();
    expect(typeof first!.createdAt).toBe('number');
    expect(typeof first!.updatedAt).toBe('number');
    expect(typeof first!.expiresAt).toBe('number');
    expect(first!.createdAt).toBeGreaterThanOrEqual(before);
    expect(first!.updatedAt).toBe(first!.createdAt);
    expect(first!.expiresAt).toBe(2000000000);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await repo.setOAuthCredentials('meta', 'metasub', rotated);
    const second = await repo.getOAuthCredentialTimestamps('meta', 'metasub');

    expect(second!.createdAt).toBe(first!.createdAt);
    expect(second!.updatedAt).toBeGreaterThan(first!.updatedAt);
    expect(second!.expiresAt).toBe(2100000000);
  });

  it('returns null timestamps for an unknown credential', async () => {
    await repo.setOAuthCredentials('meta', 'metasub', creds);

    expect(await repo.getOAuthCredentialTimestamps('meta', 'nobody')).toBeNull();
    expect(await repo.getOAuthCredentialTimestamps('openai-codex', 'metasub')).toBeNull();
  });
});
