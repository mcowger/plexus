import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';

import { getConfig, type PlexusConfig, setConfigForTesting } from '../../config';
import { CooldownManager } from '../runtime/cooldown-manager';

describe('CooldownManager', () => {
  beforeEach(async () => {
    CooldownManager.resetInstance();
    await CooldownManager.getInstance().clearCooldown();
  });

  afterEach(async () => {
    setSystemTime();
    await CooldownManager.getInstance().clearCooldown();
    CooldownManager.resetInstance();
  });

  test('quota-exempt models ignore quota cooldowns but not request-failure cooldowns', async () => {
    setConfigForTesting({
      providers: {
        p: { models: { free: { quota_cooldown_exempt: true }, paid: {} } },
      },
      models: {},
      keys: {},
      failover: {
        enabled: false,
        retryableStatusCodes: [],
        retryableErrors: [],
      },
      quotas: [],
    } as unknown as PlexusConfig);
    const cm = CooldownManager.getInstance();

    await cm.markProviderFailure('p', '', 60_000);
    await cm.markProviderFailure('p', '*free*', 60_000);
    expect(await cm.isProviderHealthy('p', 'free')).toBe(true);
    expect(await cm.isProviderHealthy('p', 'paid')).toBe(false);

    await cm.markProviderFailure('p', 'free', 60_000);
    expect(await cm.isProviderHealthy('p', 'free')).toBe(false);
  });

  describe('OAuth auth cooldown', () => {
    const useOAuthProviders = () =>
      setConfigForTesting({
        providers: {
          claude: {
            api_base_url: 'oauth://',
            oauth_provider: 'anthropic',
            oauth_account: 'work',
            models: { free: { quota_cooldown_exempt: true } },
          },
          sibling: {
            api_base_url: 'oauth://',
            oauth_provider: 'anthropic',
            oauth_account: 'work',
          },
          other: {
            api_base_url: 'oauth://',
            oauth_provider: 'openai-codex',
            oauth_account: 'work',
          },
        },
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as unknown as PlexusConfig);

    test('blocks the account, including exempt models, until exactly retryAt', async () => {
      useOAuthProviders();
      const cm = CooldownManager.getInstance();
      const retryAt = Date.now() + 60_000;
      await cm.setOAuthCooldown('anthropic', 'work', retryAt);
      await cm.markProviderSuccess('claude', '');

      expect(await cm.isProviderHealthy('claude', 'free')).toBe(false);
      expect(await cm.isProviderHealthy('sibling', 'any')).toBe(false);
      expect(await cm.isProviderHealthy('other', 'any')).toBe(true);
      expect(cm.getCooldowns().map((c) => [c.provider, c.expiry])).toEqual([
        ['claude', retryAt],
        ['sibling', retryAt],
      ]);

      CooldownManager.resetInstance();
      const reloaded = CooldownManager.getInstance();
      await reloaded.loadFromStorage();
      setSystemTime(new Date(retryAt - 1));
      expect(await reloaded.isProviderHealthy('claude', 'free')).toBe(false);
      setSystemTime(new Date(retryAt));
      expect(await reloaded.isProviderHealthy('claude', 'free')).toBe(true);
    });

    test('recovery clears legacy auth cooldowns but keeps unrelated ones', async () => {
      useOAuthProviders();
      const cm = CooldownManager.getInstance();
      const legacy = "OAuth: Not authenticated for provider 'anthropic' and account 'work'.";
      await cm.markProviderFailure('claude', 'legacy', 60_000, legacy);
      await cm.markProviderFailure(
        'claude',
        'raw',
        60_000,
        'Anthropic token refresh request failed. status=400'
      );
      await cm.markProviderFailure('claude', 'grant', 60_000, '{"error":"invalid_grant"}');
      await cm.markProviderFailure('claude', 'limited', 60_000, 'rate limited');
      await cm.markProviderFailure('other', 'legacy', 60_000, legacy);
      await cm.setOAuthCooldown('anthropic', 'work', Date.now() + 60_000);

      await cm.clearOAuthCooldown('anthropic', 'work');

      expect(cm.getCooldowns().map((c) => `${c.provider}/${c.model}`)).toEqual([
        'claude/limited',
        'other/legacy',
      ]);
    });
  });

  describe('exponential backoff', () => {
    test('first failure uses initial duration (2 minutes default)', async () => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      const cm = CooldownManager.getInstance();
      const before = Date.now();

      await cm.markProviderFailure('test-provider', 'test-model');

      const cooldowns = cm.getCooldowns();
      expect(cooldowns).toHaveLength(1);

      const cooldown = cooldowns[0]!;
      // First failure should be ~2 minutes (120 seconds), allowing some tolerance
      const duration = cooldown.expiry - before;
      expect(duration).toBeGreaterThanOrEqual(115000); // ~2 minutes
      expect(duration).toBeLessThanOrEqual(125000);
      expect(cooldown.consecutiveFailures).toBe(1);
    });

    test('second failure doubles the duration (4 minutes)', async () => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      const cm = CooldownManager.getInstance();

      // First failure
      await cm.markProviderFailure('test-provider', 'test-model');

      // Clear and simulate second failure
      await cm.clearCooldown('test-provider', 'test-model');
      await cm.markProviderFailure('test-provider', 'test-model');
      await cm.markProviderFailure('test-provider', 'test-model');

      const cooldowns = cm.getCooldowns();
      const cooldown = cooldowns[0]!;
      const duration = cooldown.expiry - Date.now();

      // Second failure should be ~4 minutes (240 seconds)
      expect(duration).toBeGreaterThanOrEqual(235000); // ~4 minutes
      expect(duration).toBeLessThanOrEqual(245000);
      expect(cooldown.consecutiveFailures).toBe(2);
    });

    test('exponential progression follows 2^n pattern', async () => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        cooldown: { initialMinutes: 1, maxMinutes: 60 },
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      const cm = CooldownManager.getInstance();
      const provider = 'exp-test';
      const model = 'exp-model';

      // Expected durations with 1-minute initial, max 60 minutes
      // n=0: 1 min, n=1: 2 min, n=2: 4 min, n=3: 8 min, n=4: 16 min, n=5: 32 min, n=6: 60 min (capped)
      const expectedMinutes = [1, 2, 4, 8, 16, 32, 60, 60];

      for (let i = 0; i < expectedMinutes.length; i++) {
        await cm.clearCooldown(provider, model);

        // Mark failure i+1 times
        for (let j = 0; j <= i; j++) {
          await cm.markProviderFailure(provider, model);
        }

        const cooldowns = cm.getCooldowns().filter((c) => c.provider === provider);
        expect(cooldowns).toHaveLength(1);

        const cooldown = cooldowns[0]!;
        const durationMinutes = Math.round(cooldown.timeRemainingMs / 60000);
        expect(durationMinutes).toBe(expectedMinutes[i]!);
        expect(cooldown.consecutiveFailures).toBe(i + 1);
      }
    });

    test('respects max cooldown cap from config', async () => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        cooldown: { initialMinutes: 2, maxMinutes: 10 }, // 10 minute cap
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      const cm = CooldownManager.getInstance();
      const provider = 'cap-test';
      const model = 'cap-model';

      // Force many failures to hit the cap
      for (let i = 0; i < 10; i++) {
        await cm.markProviderFailure(provider, model);
      }

      const cooldowns = cm.getCooldowns().filter((c) => c.provider === provider);
      const cooldown = cooldowns[0]!;
      const durationMinutes = Math.round(cooldown.timeRemainingMs / 60000);

      // Should be capped at 10 minutes, not 2^10 * 2 = 2048 minutes
      expect(durationMinutes).toBeLessThanOrEqual(10);
      expect(durationMinutes).toBeGreaterThanOrEqual(9);
    });
  });

  describe('markProviderSuccess', () => {
    test('resets consecutive failure count', async () => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      const cm = CooldownManager.getInstance();
      const provider = 'success-test';
      const model = 'success-model';

      // Create multiple failures
      await cm.markProviderFailure(provider, model);
      await cm.markProviderFailure(provider, model);
      await cm.markProviderFailure(provider, model);

      let cooldowns = cm.getCooldowns().filter((c) => c.provider === provider);
      expect(cooldowns[0]!.consecutiveFailures).toBe(3);

      // Mark success
      await cm.markProviderSuccess(provider, model);

      // Cooldown should be cleared
      cooldowns = cm.getCooldowns().filter((c) => c.provider === provider);
      expect(cooldowns).toHaveLength(0);

      // Next failure should be treated as first
      await cm.markProviderFailure(provider, model);
      cooldowns = cm.getCooldowns().filter((c) => c.provider === provider);
      expect(cooldowns[0]!.consecutiveFailures).toBe(1);
    });

    test('success on non-cooled provider does nothing', async () => {
      const cm = CooldownManager.getInstance();

      // Should not throw
      await cm.markProviderSuccess('never-failed', 'model');

      const cooldowns = cm.getCooldowns().filter((c) => c.provider === 'never-failed');
      expect(cooldowns).toHaveLength(0);
    });
  });

  describe('getCooldowns', () => {
    test('returns cooldown with consecutiveFailures', async () => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      const cm = CooldownManager.getInstance();

      await cm.markProviderFailure('p1', 'm1');
      await cm.markProviderFailure('p1', 'm1');
      await cm.markProviderFailure('p2', 'm2');

      const cooldowns = cm.getCooldowns();

      const p1 = cooldowns.find((c) => c.provider === 'p1');
      const p2 = cooldowns.find((c) => c.provider === 'p2');

      expect(p1?.consecutiveFailures).toBe(2);
      expect(p2?.consecutiveFailures).toBe(1);
    });

    test('does not create cooldown for providers with disable_cooldown=true', async () => {
      setConfigForTesting({
        providers: {
          synthetic_new: {
            api_base_url: 'https://example.com/v1',
            api_key: 'test-key',
            disable_cooldown: true,
          },
        },
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      const cm = CooldownManager.getInstance();
      await cm.markProviderFailure('synthetic_new', 'test-model');

      const cooldowns = cm.getCooldowns();
      expect(cooldowns.some((c) => c.provider === 'synthetic_new')).toBe(false);
    });

    test('does not create cooldown when lastError indicates deadline expired', async () => {
      const cm = CooldownManager.getInstance();
      await cm.markProviderFailure(
        'google-s',
        'gemini-3.6-flash',
        undefined,
        '503 Deadline expired before operation could complete.'
      );

      const cooldowns = cm.getCooldowns();
      expect(cooldowns.some((c) => c.provider === 'google-s')).toBe(false);
    });

    test('filters existing cooldowns when provider switches to disable_cooldown=true', async () => {
      const cm = CooldownManager.getInstance();

      setConfigForTesting({
        providers: {
          synthetic_new: {
            api_base_url: 'https://example.com/v1',
            api_key: 'test-key',
            disable_cooldown: false,
          },
        },
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      await cm.markProviderFailure('synthetic_new', 'test-model');
      expect(cm.getCooldowns().some((c) => c.provider === 'synthetic_new')).toBe(true);

      setConfigForTesting({
        providers: {
          synthetic_new: {
            api_base_url: 'https://example.com/v1',
            api_key: 'test-key',
            disable_cooldown: true,
          },
        },
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [],
          retryableErrors: [],
        },
        quotas: [],
      } as any);

      const cooldowns = cm.getCooldowns();
      expect(cooldowns.some((c) => c.provider === 'synthetic_new')).toBe(false);
    });
  });

  describe('clearCooldown', () => {
    test('clears specific provider and model', async () => {
      const cm = CooldownManager.getInstance();

      await cm.markProviderFailure('p1', 'm1');
      await cm.markProviderFailure('p1', 'm2');
      await cm.markProviderFailure('p2', 'm1');

      await cm.clearCooldown('p1', 'm1');

      const cooldowns = cm.getCooldowns();
      expect(cooldowns).toHaveLength(2);
      expect(cooldowns.some((c) => c.provider === 'p1' && c.model === 'm1')).toBe(false);
    });

    test('clears all cooldowns for a provider', async () => {
      const cm = CooldownManager.getInstance();

      await cm.markProviderFailure('p1', 'm1');
      await cm.markProviderFailure('p1', 'm2');
      await cm.markProviderFailure('p2', 'm1');

      await cm.clearCooldown('p1');

      const cooldowns = cm.getCooldowns();
      expect(cooldowns).toHaveLength(1);
      expect(cooldowns[0]!.provider).toBe('p2');
    });

    test('clears all cooldowns when no args', async () => {
      const cm = CooldownManager.getInstance();

      await cm.markProviderFailure('p1', 'm1');
      await cm.markProviderFailure('p2', 'm2');

      await cm.clearCooldown();

      expect(cm.getCooldowns()).toHaveLength(0);
    });

    test('exact clearCooldown only deletes the matching model key in memory and storage', async () => {
      const cm = CooldownManager.getInstance();

      await cm.markProviderFailure('p1', 'gpt-4');
      await cm.markProviderFailure('p1', 'gpt-4o');
      await cm.markProviderFailure('p1', '*fable*', 60_000, 'quota exhausted');
      await cm.markProviderFailure('p1', '*opus*', 60_000, 'quota exhausted');

      await cm.clearCooldown('p1', '*fable*');
      expect(await cm.isProviderHealthy('p1', 'claude-fable-5-1')).toBe(true);
      expect(await cm.isProviderHealthy('p1', 'claude-opus-4-6')).toBe(false);

      await cm.clearCooldown('p1', 'gpt-4');
      expect(await cm.isProviderHealthy('p1', 'gpt-4')).toBe(true);
      expect(await cm.isProviderHealthy('p1', 'gpt-4o')).toBe(false);

      await cm.clearCooldown('p1');
      expect(cm.getCooldowns().filter((c) => c.provider === 'p1')).toHaveLength(0);
    });
  });

  describe('model-scoped cooldowns', () => {
    test('blocks matching models while leaving unrelated models and provider-wide healthy', async () => {
      const originalConfig = getConfig();
      try {
        setConfigForTesting({
          ...originalConfig,
          providers: {
            claude: {
              api_base_url: 'oauth://',
              api_key: 'oauth',
              oauth_provider: 'anthropic',
            },
          },
        } as any);

        const cm = CooldownManager.getInstance();
        await cm.markProviderFailure('claude', '*fable*', 60_000, 'quota exhausted');

        expect(await cm.isProviderHealthy('claude', '')).toBe(true);
        expect(await cm.isProviderHealthy('claude', 'claude-fable-5')).toBe(false);
        expect(await cm.isProviderHealthy('claude', 'claude-fable-5-1')).toBe(false);
        expect(await cm.isProviderHealthy('claude', 'anthropic/claude-fable-5-1:high')).toBe(false);
        expect(await cm.isProviderHealthy('claude', 'claude-opus-4-6')).toBe(true);
        expect(await cm.isProviderHealthy('claude', 'claude-opus-5')).toBe(true);
        expect(await cm.isProviderHealthy('claude', 'claude-sonnet-4-6')).toBe(true);
      } finally {
        setConfigForTesting(originalConfig);
      }
    });

    test('expires model-scoped cooldowns and cleans up storage on check', async () => {
      const cm = CooldownManager.getInstance();
      const base = new Date('2026-12-01T12:00:00.000Z');
      setSystemTime(base);

      await cm.markProviderFailure('claude', '*fable*', 10_000, 'quota exhausted');
      expect(await cm.isProviderHealthy('claude', 'claude-fable-5-1')).toBe(false);

      setSystemTime(new Date(base.getTime() + 10_001));
      expect(await cm.isProviderHealthy('claude', 'claude-fable-5-1')).toBe(true);
      expect(cm.getCooldowns()).toHaveLength(0);

      // Reloading from storage confirms the expired DB row was removed.
      CooldownManager.resetInstance();
      await CooldownManager.getInstance().loadFromStorage();
      expect(CooldownManager.getInstance().getCooldowns()).toHaveLength(0);
    });

    test('markProviderSuccess on concrete model does not clear model-scoped quota cooldown', async () => {
      const cm = CooldownManager.getInstance();

      await cm.markProviderFailure('claude', '*fable*', 60_000, 'quota exhausted');
      await cm.markProviderSuccess('claude', 'claude-fable-5-1');

      expect(await cm.isProviderHealthy('claude', 'claude-fable-5-1')).toBe(false);
    });

    test('loadFromStorage restores model-scoped cooldowns from DB', async () => {
      const cm = CooldownManager.getInstance();
      await cm.markProviderFailure('claude', '*fable*', 60_000, 'quota exhausted');

      CooldownManager.resetInstance();
      const reloaded = CooldownManager.getInstance();
      await reloaded.loadFromStorage();

      expect(reloaded.getModelScopeCooldownKeys('claude')).toEqual(['*fable*']);
      expect(await reloaded.isProviderHealthy('claude', 'claude-fable-5-1')).toBe(false);
      expect(await reloaded.isProviderHealthy('claude', 'claude-opus-4-6')).toBe(true);
    });

    test('getCooldowns preserves colons in model identifiers', async () => {
      const cm = CooldownManager.getInstance();

      await cm.markProviderFailure('ollama', 'llama3:8b', 60_000, 'rate limit');
      await cm.markProviderFailure('claude', 'claude-fable-5-1:high', 60_000, 'error');

      const cooldowns = cm.getCooldowns();
      expect(cooldowns).toContainEqual(
        expect.objectContaining({ provider: 'ollama', model: 'llama3:8b' })
      );
      expect(cooldowns).toContainEqual(
        expect.objectContaining({
          provider: 'claude',
          model: 'claude-fable-5-1:high',
        })
      );
    });
  });
});
