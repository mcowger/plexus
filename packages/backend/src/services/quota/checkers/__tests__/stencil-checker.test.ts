import { afterEach, beforeEach, describe, expect, it, jest, type Mock } from 'bun:test';

import { registerSpy } from '../../../../../test/test-utils';
import { OAuthAuthManager } from '../../../oauth/oauth-auth-manager';
import { createMeterContext } from '../../checker-registry';
import checker from '../stencil-checker';

const context = () =>
  createMeterContext('stencil-test', 'stencil', {
    oauthProvider: 'stencil',
    oauthAccountId: 'Personal',
  });

describe('stencil quota checker', () => {
  let getApiKey: Mock<OAuthAuthManager['getApiKey']>;
  let fetchSpy: Mock<typeof fetch>;

  beforeEach(() => {
    OAuthAuthManager.resetForTesting();
    getApiKey = registerSpy(OAuthAuthManager.getInstance(), 'getApiKey').mockResolvedValue('tok');
    fetchSpy = registerSpy(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    OAuthAuthManager.resetForTesting();
  });

  it('maps both windows to percent meters, converting unix seconds and null resets', async () => {
    fetchSpy.mockResolvedValue(
      Response.json({
        windows: {
          rolling5h: { usedFraction: 0.25, resetsAt: 1_800_000_000, state: 'ok' },
          weekly7d: { usedFraction: 1, resetsAt: null, state: 'exhausted' },
        },
      })
    );

    const [rolling, weekly] = await checker.check(context());

    expect(rolling).toMatchObject({
      label: '5-hour',
      used: 25,
      remaining: 75,
      periodValue: 5,
      periodUnit: 'hour',
      resetsAt: '2027-01-15T08:00:00.000Z',
    });
    expect(weekly).toMatchObject({
      label: 'Weekly',
      used: 100,
      periodUnit: 'week',
      status: 'exhausted',
    });
    expect(weekly!.resetsAt).toBeUndefined();
    expect(getApiKey).toHaveBeenCalledWith('stencil', 'Personal');
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://cloud.stencil.so/v1/usage');
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it('asks for a new sign-in when the token is rejected', async () => {
    fetchSpy.mockResolvedValue(new Response('unauthorized', { status: 401 }));
    await expect(checker.check(context())).rejects.toThrow('sign in again');
  });
});
