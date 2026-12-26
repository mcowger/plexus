import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  setSystemTime,
  spyOn,
} from 'bun:test';

import { advanceTimersByTimeAsync, waitFor } from '../../../../test/test-utils';
import { ConfigService } from '../../configuration/config-service';
import { CooldownManager } from '../../runtime/cooldown-manager';
import { OAuthAuthenticationError } from '../oauth-auth-error';
import { OAuthAuthManager } from '../oauth-auth-manager';
import * as events from '../oauth-events';
import * as oauthProviders from '../oauth-providers';

const mocks = {
  configService: {
    getAllOAuthProviders: mock(),
    getOAuthCredentials: mock(),
    setOAuthCredentials: mock(),
    deleteOAuthCredentials: mock(),
  },
  getConfigInstance: mock(),
  getOAuthProviderAuth: mock(),
  refresh: mock(),
  toAuth: mock(),
};

beforeEach(() => {
  spyOn(ConfigService, 'getInstance').mockImplementation(mocks.getConfigInstance);
  spyOn(events, 'recordOAuthEvent').mockResolvedValue(undefined);
  CooldownManager.resetForTesting();
  spyOn(CooldownManager.getInstance(), 'setOAuthCooldown').mockResolvedValue(undefined);
  spyOn(CooldownManager.getInstance(), 'clearOAuthCooldown').mockResolvedValue(undefined);
  spyOn(oauthProviders, 'getOAuthProviderAuth').mockImplementation(mocks.getOAuthProviderAuth);
});

const initialCredentials = {
  accessToken: 'old-access',
  refreshToken: 'old-refresh',
  expiresAt: Date.now() + 8 * 60 * 60 * 1000,
};

const refreshedCredentials = {
  type: 'oauth' as const,
  access: 'new-access',
  refresh: 'new-refresh',
  expires: Date.now() + 8 * 60 * 60 * 1000,
};

describe('OAuthAuthManager', () => {
  beforeEach(() => {
    OAuthAuthManager.resetForTesting();
    mocks.getConfigInstance.mockReturnValue(mocks.configService);
    mocks.configService.getAllOAuthProviders.mockResolvedValue([
      { providerType: 'anthropic', accountId: 'personal' },
    ]);
    mocks.configService.getOAuthCredentials.mockResolvedValue(initialCredentials);
    mocks.configService.setOAuthCredentials.mockResolvedValue(undefined);
    mocks.refresh.mockResolvedValue(refreshedCredentials);
    mocks.toAuth.mockImplementation(async (credentials: { access: string }) => ({
      apiKey: credentials.access,
    }));
    mocks.getOAuthProviderAuth.mockReturnValue({
      oauth: {
        refresh: mocks.refresh,
        toAuth: mocks.toAuth,
      },
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    CooldownManager.resetForTesting();
    setSystemTime();
  });

  async function createManager(): Promise<OAuthAuthManager> {
    const manager = OAuthAuthManager.getInstance();
    await manager.initialize();
    return manager;
  }

  it('refreshes proactively at the requested cadence and persists rotated credentials', async () => {
    setSystemTime(new Date());
    const manager = await createManager();
    setSystemTime(new Date(Date.now() + 60 * 60 * 1000));
    await expect(
      manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 60 * 60 * 1000 })
    ).resolves.toBe('new-access');
    await expect(
      manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 60 * 60 * 1000 })
    ).resolves.toBe('new-access');

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledWith('anthropic', 'personal', {
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      expiresAt: expect.any(Number),
    });
  });

  it('keeps a recently rotated persisted credential at startup', async () => {
    mocks.configService.getOAuthCredentials.mockResolvedValue({
      ...initialCredentials,
      updatedAt: Date.now() - 60_000,
    });
    const manager = await createManager();

    await expect(
      manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 60 * 60 * 1000 })
    ).resolves.toBe('old-access');

    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('does not postpone rotation when repeatedly loading an old credential', async () => {
    const hour = 60 * 60 * 1000;
    mocks.configService.getOAuthCredentials.mockResolvedValue({
      ...initialCredentials,
      updatedAt: Date.now() - hour,
    });
    const manager = await createManager();
    await manager.reload();
    expect(await manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: hour })).toBe(
      'new-access'
    );
  });

  it('keeps a rotated token across failed persistence and reload, then repairs storage without rotating again', async () => {
    const manager = await createManager();
    mocks.configService.setOAuthCredentials.mockRejectedValueOnce(
      new Error('database unavailable')
    );
    expect(await manager.forceRefresh('anthropic', 'personal')).toBe('new-access');
    await manager.reload();
    expect(manager.getCredentials('anthropic', 'personal')?.refresh).toBe('new-refresh');
    expect(await manager.getApiKey('anthropic', 'personal')).toBe('new-access');
    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledTimes(1);
    setSystemTime(new Date(Date.now() + 60_001));
    const write = Promise.withResolvers<void>();
    mocks.configService.setOAuthCredentials.mockReturnValueOnce(write.promise);
    const callers = await Promise.all([
      manager.getApiKey('anthropic', 'personal'),
      manager.getApiKey('anthropic', 'personal'),
    ]);
    expect(callers).toEqual(['new-access', 'new-access']);
    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledTimes(2);
    write.resolve();
    await waitFor(() =>
      expect(events.recordOAuthEvent).toHaveBeenCalledWith(
        'anthropic',
        'personal',
        'persistence_recovered',
        expect.anything()
      )
    );
    expect(mocks.configService.setOAuthCredentials).toHaveBeenLastCalledWith(
      'anthropic',
      'personal',
      expect.objectContaining({ refreshToken: 'new-refresh' })
    );
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not let a late refresh overwrite a newer login', async () => {
    const pending = Promise.withResolvers<typeof refreshedCredentials>();
    mocks.refresh.mockReturnValueOnce(pending.promise);
    const manager = await createManager();
    const request = manager.forceRefresh('anthropic', 'personal');
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
    await manager.setCredentials('anthropic', 'personal', {
      ...refreshedCredentials,
      access: 'login',
    });
    pending.resolve(refreshedCredentials);
    expect(await request).toBe('login');
    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledWith(
      'anthropic',
      'personal',
      expect.objectContaining({ lastLoginAt: expect.any(Number) })
    );
  });

  it('blocks only after access expires, until the original retry deadline, then clears auth on login', async () => {
    const now = Date.now();
    setSystemTime(new Date(now));
    mocks.configService.getOAuthCredentials.mockResolvedValue({
      ...initialCredentials,
      expiresAt: now + 1000,
    });
    mocks.refresh.mockRejectedValue(new Error('status=400 invalid_grant secret'));
    const manager = await createManager();
    const cooldown = CooldownManager.getInstance();
    expect(await manager.getApiKey('anthropic', 'personal')).toBe('old-access');
    expect(cooldown.setOAuthCooldown).not.toHaveBeenCalled();
    expect(events.recordOAuthEvent).toHaveBeenCalledWith(
      'anthropic',
      'personal',
      'refresh_failed',
      { reason: 'invalid_grant', expiresAt: now + 1000, retryAt: now + 60000 }
    );
    setSystemTime(new Date(now + 2000));
    await expect(manager.getApiKey('anthropic', 'personal')).rejects.toBeInstanceOf(
      OAuthAuthenticationError
    );
    expect(cooldown.setOAuthCooldown).toHaveBeenCalledWith('anthropic', 'personal', now + 60000);
    await manager.setCredentials('anthropic', 'personal', refreshedCredentials);
    expect(cooldown.clearOAuthCooldown).toHaveBeenCalledWith('anthropic', 'personal');
    expect(await manager.getApiKey('anthropic', 'personal')).toBe('new-access');
  });

  it('reloads the enterprise domain and uses pi OAuth to resolve the account base URL', async () => {
    mocks.configService.getAllOAuthProviders.mockResolvedValue([
      { providerType: 'github-copilot', accountId: 'work' },
    ]);
    mocks.configService.getOAuthCredentials.mockResolvedValue({
      ...initialCredentials,
      enterpriseUrl: 'work.ghe.com',
    });
    mocks.toAuth.mockImplementation(async (credentials) => ({
      apiKey: credentials.access,
      baseUrl: `https://copilot-api.${credentials.enterpriseUrl}`,
    }));
    mocks.refresh.mockResolvedValue({ ...refreshedCredentials, enterpriseUrl: 'work.ghe.com' });
    const manager = await createManager();

    await expect(manager.getBaseUrl('github-copilot', 'work')).resolves.toBe(
      'https://copilot-api.work.ghe.com'
    );
    await manager.forceRefresh('github-copilot', 'work');
    expect(mocks.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ enterpriseUrl: 'work.ghe.com' }),
      expect.any(AbortSignal)
    );
    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledWith(
      'github-copilot',
      'work',
      expect.objectContaining({ enterpriseUrl: 'work.ghe.com' })
    );
  });

  it('serializes and spaces refreshes across accounts for the same provider', async () => {
    jest.useFakeTimers();
    mocks.configService.getAllOAuthProviders.mockResolvedValue([
      { providerType: 'anthropic', accountId: 'personal' },
      { providerType: 'anthropic', accountId: 'work' },
    ]);
    mocks.configService.getOAuthCredentials.mockResolvedValue(initialCredentials);
    const manager = await createManager();

    const first = manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 0 });
    const second = manager.getApiKey('anthropic', 'work', { refreshIfOlderThanMs: 0 });
    await advanceTimersByTimeAsync(0);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    await expect(first).resolves.toBe('new-access');

    await advanceTimersByTimeAsync(29_999);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    await advanceTimersByTimeAsync(1);
    await expect(second).resolves.toBe('new-access');
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it('propagates cancellation while waiting behind another account refresh', async () => {
    jest.useFakeTimers();
    mocks.configService.getAllOAuthProviders.mockResolvedValue([
      { providerType: 'anthropic', accountId: 'personal' },
      { providerType: 'anthropic', accountId: 'work' },
    ]);
    mocks.configService.getOAuthCredentials.mockResolvedValue(initialCredentials);

    let resolveFirstRefresh: ((value: typeof refreshedCredentials) => void) | undefined;
    mocks.refresh
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRefresh = resolve;
          })
      )
      .mockResolvedValueOnce(refreshedCredentials);

    const manager = await createManager();
    const first = manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 0 });
    // Fake timers are active, so flush microtasks instead of polling on a real timer.
    await advanceTimersByTimeAsync(0);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const second = manager.getApiKey('anthropic', 'work', {
      refreshIfOlderThanMs: 0,
      signal: controller.signal,
    });
    controller.abort(new DOMException('Request aborted', 'AbortError'));

    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    resolveFirstRefresh?.(refreshedCredentials);
    await expect(first).resolves.toBe('new-access');

    const third = manager.getApiKey('anthropic', 'work', { refreshIfOlderThanMs: 0 });
    await advanceTimersByTimeAsync(30_000);
    await expect(third).resolves.toBe('new-access');
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it('backs off a failed proactive refresh and keeps using a valid access token', async () => {
    mocks.refresh.mockRejectedValue(new Error('HTTP 429: Too Many Requests'));
    const manager = await createManager();

    await expect(
      manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 0 })
    ).resolves.toBe('old-access');
    await expect(
      manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 0 })
    ).resolves.toBe('old-access');

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('cancels the caller but persists a late rotation shared with another waiter', async () => {
    const pending = Promise.withResolvers<typeof refreshedCredentials>();
    mocks.refresh.mockReturnValueOnce(pending.promise);
    const manager = await createManager();
    const controller = new AbortController();

    const apiKey = manager.getApiKey('anthropic', 'personal', {
      refreshIfOlderThanMs: 0,
      signal: controller.signal,
    });
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('Request aborted', 'AbortError'));

    await expect(apiKey).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.refresh.mock.calls[0]![1].aborted).toBe(false);
    const joined = manager.forceRefresh('anthropic', 'personal');
    pending.resolve(refreshedCredentials);
    expect(await joined).toBe('new-access');
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledWith(
      'anthropic',
      'personal',
      expect.objectContaining({ refreshToken: 'new-refresh' })
    );
  });

  for (const [detail, reason] of [
    ['ENOTFOUND', 'dns_error'],
    ['certificate expired', 'tls_error'],
    ['ETIMEDOUT', 'timeout'],
    ['ECONNRESET', 'connection_error'],
    ['status=503', 'http_503'],
    ['status=400 invalid_refresh_token', 'invalid_refresh_token'],
    ['status=401', 'http_401'],
  ] as const) {
    it(`records a sanitized ${reason} when rotation fails`, async () => {
      mocks.refresh.mockRejectedValueOnce(
        new Error('request failed', { cause: new Error(`${detail} secret_value`) })
      );
      const manager = await createManager();
      await expect(manager.forceRefresh('anthropic', 'personal')).rejects.toBeInstanceOf(
        OAuthAuthenticationError
      );
      expect(events.recordOAuthEvent).toHaveBeenCalledWith(
        'anthropic',
        'personal',
        'refresh_failed',
        expect.objectContaining({ reason })
      );
    });
  }

  it('identifies incomplete credential responses', async () => {
    mocks.refresh.mockResolvedValueOnce({ ...refreshedCredentials, access: '' });
    const manager = await createManager();
    await expect(manager.forceRefresh('anthropic', 'personal')).rejects.toThrow(
      'incomplete_credentials'
    );
  });

  it('keeps the existing refresh token when a refresh response omits rotation', async () => {
    mocks.refresh.mockResolvedValueOnce({
      type: 'oauth',
      access: 'new-access',
      expires: Date.now() + 8 * 60 * 60 * 1000,
    });
    const manager = await createManager();

    await manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 0 });

    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledWith(
      'anthropic',
      'personal',
      expect.objectContaining({ refreshToken: 'old-refresh' })
    );
  });

  it('serializes concurrent refreshes for one account', async () => {
    let resolveRefresh: ((value: typeof refreshedCredentials) => void) | undefined;
    mocks.refresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const manager = await createManager();

    const first = manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 0 });
    const second = manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 0 });

    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
    resolveRefresh?.(refreshedCredentials);

    await expect(Promise.all([first, second])).resolves.toEqual(['new-access', 'new-access']);
  });

  it('propagates cancellation when joining an account refresh already in flight', async () => {
    let resolveRefresh: ((value: typeof refreshedCredentials) => void) | undefined;
    mocks.refresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const manager = await createManager();

    const first = manager.getApiKey('anthropic', 'personal', { refreshIfOlderThanMs: 0 });
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));

    const controller = new AbortController();
    const second = manager.getApiKey('anthropic', 'personal', {
      refreshIfOlderThanMs: 0,
      signal: controller.signal,
    });
    controller.abort(new DOMException('Request aborted', 'AbortError'));

    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    resolveRefresh?.(refreshedCredentials);
    await expect(first).resolves.toBe('new-access');
  });

  it('does not proactively refresh without a refresh cadence', async () => {
    const manager = await createManager();

    await expect(manager.getApiKey('anthropic', 'personal')).resolves.toBe('old-access');

    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('forces a refresh even when the token is still valid', async () => {
    const manager = await createManager();

    await expect(manager.forceRefresh('anthropic', 'personal')).resolves.toBe('new-access');

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.configService.setOAuthCredentials).toHaveBeenCalledWith('anthropic', 'personal', {
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      expiresAt: expect.any(Number),
    });
  });

  it('throws on forceRefresh failure even if the existing access token has not expired', async () => {
    mocks.refresh.mockRejectedValue(new Error('HTTP 401: Invalid token'));
    const manager = await createManager();

    await expect(manager.forceRefresh('anthropic', 'personal')).rejects.toThrow('HTTP 401');
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes when token is within refreshIfExpiringWithinMs buffer', async () => {
    setSystemTime(new Date());
    mocks.configService.getOAuthCredentials.mockResolvedValue({
      accessToken: 'expiring-access',
      refreshToken: 'valid-refresh',
      expiresAt: Date.now() + 5 * 60 * 1000, // 5 minutes remaining
    });
    const manager = await createManager();

    // With a 10-minute buffer, 5 minutes remaining should trigger refresh
    await expect(
      manager.getApiKey('anthropic', 'personal', { refreshIfExpiringWithinMs: 10 * 60 * 1000 })
    ).resolves.toBe('new-access');

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes by default when token is within the default 60s expiry buffer', async () => {
    setSystemTime(new Date());
    mocks.configService.getOAuthCredentials.mockResolvedValue({
      accessToken: 'almost-expired-access',
      refreshToken: 'valid-refresh',
      expiresAt: Date.now() + 30 * 1000, // 30 seconds remaining (<= 60s default buffer)
    });
    const manager = await createManager();

    await expect(manager.getApiKey('anthropic', 'personal')).resolves.toBe('new-access');

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('honors refresh backoff on repeated forceRefresh calls after token-endpoint failure', async () => {
    setSystemTime(new Date());
    mocks.refresh.mockRejectedValue(new Error('HTTP 500: Internal Server Error'));
    const manager = await createManager();

    // First forceRefresh attempts refresh and fails, establishing a 60s backoff
    await expect(manager.forceRefresh('anthropic', 'personal')).rejects.toThrow('HTTP 500');
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    // Second forceRefresh within 60s throws backoff error without hitting the endpoint again
    await expect(manager.forceRefresh('anthropic', 'personal')).rejects.toThrow(
      /is backed off until/
    );
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    // After backoff window expires (60s), next forceRefresh can retry
    setSystemTime(new Date(Date.now() + 61 * 1000));
    await expect(manager.forceRefresh('anthropic', 'personal')).rejects.toThrow('HTTP 500');
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it('evicts in-memory credentials without touching persistence', async () => {
    const manager = await createManager();
    await manager.setCredentials('anthropic', 'personal', {
      access: 'a',
      refresh: 'r',
      expires: Date.now() + 3600 * 1000,
    });
    expect(manager.hasProvider('anthropic', 'personal')).toBe(true);

    expect(manager.evictCredentials('anthropic', 'personal')).toBe(true);
    expect(manager.hasProvider('anthropic', 'personal')).toBe(false);
    expect(manager.evictCredentials('anthropic', 'personal')).toBe(false);
    expect(manager.evictCredentials('anthropic', '')).toBe(false);
  });

  it('rejects a login save that fails and keeps the previous in-memory credential', async () => {
    const manager = await createManager();
    mocks.configService.setOAuthCredentials.mockRejectedValue(new Error('database unavailable'));

    await expect(
      manager.setCredentials('anthropic', 'personal', {
        access: 'replacement',
        refresh: 'replacement-refresh',
        expires: Date.now() + 3600 * 1000,
      })
    ).rejects.toThrow('database unavailable');

    expect(manager.getCredentials('anthropic', 'personal')?.access).toBe('old-access');
    expect(manager.hasProvider('anthropic', 'personal')).toBe(true);
  });

  it('does not expose a new account when its login save fails', async () => {
    const manager = await createManager();
    mocks.configService.setOAuthCredentials.mockRejectedValue(new Error('database unavailable'));

    await expect(
      manager.setCredentials('anthropic', 'work', {
        access: 'new-access',
        refresh: 'new-refresh',
        expires: Date.now() + 3600 * 1000,
      })
    ).rejects.toThrow('database unavailable');

    expect(manager.hasProvider('anthropic', 'work')).toBe(false);
  });

  it('deleteCredentials persists then evicts through the shared path', async () => {
    const manager = await createManager();
    await manager.setCredentials('anthropic', 'personal', {
      access: 'a',
      refresh: 'r',
      expires: Date.now() + 3600 * 1000,
    });
    mocks.configService.deleteOAuthCredentials.mockResolvedValue(undefined);

    await expect(manager.deleteCredentials('anthropic', 'personal')).resolves.toBe(true);

    expect(mocks.configService.deleteOAuthCredentials).toHaveBeenCalledWith(
      'anthropic',
      'personal'
    );
    expect(manager.hasProvider('anthropic', 'personal')).toBe(false);
  });
});
