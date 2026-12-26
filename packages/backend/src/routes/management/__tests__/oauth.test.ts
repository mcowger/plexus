import { afterEach, beforeEach, describe, expect, it, jest, mock, test } from 'bun:test';

import Fastify from 'fastify';

import { registerSpy } from '../../../../test/test-utils';
import { ConfigService } from '../../../services/configuration/config-service';
import { CodexVersionService } from '../../../services/oauth/codex-version-service';
import { OAuthAuthManager } from '../../../services/oauth/oauth-auth-manager';
import { recordOAuthEvent } from '../../../services/oauth/oauth-events';
import { OAuthLoginSessionManager } from '../../../services/oauth/oauth-login-session';
import type { OAuthProviderDescriptor } from '../../../services/oauth/oauth-providers';
import { CODEX_IMAGE_MODELS } from '../../../services/providers/provider-model-discovery';
import { registerConfigRoutes } from '../config';
import { registerOAuthRoutes } from '../oauth';

// @earendil-works/pi-ai is mocked globally in bun-test.setup.ts — do not add a
// per-file mock.module() call here.  With isolate: false all files share one
// module registry and competing registrations create last-writer-wins races.

const waitForStatus = async (
  fastify: ReturnType<typeof Fastify>,
  sessionId: string,
  status: string
) => {
  for (let i = 0; i < 50; i += 1) {
    const response = await fastify.inject({
      method: 'GET',
      url: `/v0/management/oauth/sessions/${sessionId}`,
    });
    const json = response.json() as { data?: { status?: string; error?: string } };
    if (json.data?.status === status) {
      return json;
    }
    if (json.data?.status === 'error') {
      throw new Error(`OAuth session failed: ${json.data.error ?? 'unknown error'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timeout waiting for status ${status}`);
};

describe('OAuth management routes', () => {
  let fastify: ReturnType<typeof Fastify>;
  let manager: OAuthLoginSessionManager;

  beforeEach(async () => {
    OAuthAuthManager.resetForTesting();

    const provider: OAuthProviderDescriptor = {
      id: 'test-provider',
      name: 'Test Provider',
      usesCallbackServer: false,
      oauth: {
        name: 'Test Provider',
        async login(interaction) {
          interaction.notify({
            type: 'auth_url',
            url: 'https://example.com/auth',
            instructions: 'Test instructions',
          });
          const code = await interaction.prompt({ type: 'text', message: 'Enter code' });
          if (code !== 'test-code') {
            throw new Error('Invalid code');
          }
          return {
            type: 'oauth',
            access: 'access-token',
            refresh: 'refresh-token',
            expires: Date.now() + 60_000,
          };
        },
        async refresh(credential) {
          return credential;
        },
        async toAuth(credential) {
          return { apiKey: credential.access };
        },
      },
    };

    manager = new OAuthLoginSessionManager((id) => (id === provider.id ? provider : undefined));
    fastify = Fastify();
    await registerOAuthRoutes(fastify, manager);
  });

  afterEach(() => {
    manager.dispose();
    OAuthAuthManager.resetForTesting();
  });

  it('stores credentials after prompt flow', async () => {
    const configService = ConfigService.getInstance();
    const saveCredentials = registerSpy(configService, 'setOAuthCredentials').mockResolvedValue();
    const deleteCredentials = registerSpy(
      configService,
      'deleteOAuthCredentials'
    ).mockResolvedValue();
    const accountId = 'work';
    const response = await fastify.inject({
      method: 'POST',
      url: '/v0/management/oauth/sessions',
      payload: { providerId: 'test-provider', accountId },
    });
    const session = response.json() as { data: { id: string } };

    const awaiting = await waitForStatus(fastify, session.data.id, 'awaiting_prompt');
    // Text prompts surface through the generic prompt input, and blank
    // submission stays enabled (providers validate blank semantics, e.g.
    // Copilot's blank-for-github.com domain).
    const prompt = (awaiting.data as { prompt?: { message?: string; allowEmpty?: boolean } })
      ?.prompt;
    expect(prompt?.message).toBe('Enter code');
    expect(prompt?.allowEmpty).toBe(true);

    await fastify.inject({
      method: 'POST',
      url: `/v0/management/oauth/sessions/${session.data.id}/prompt`,
      payload: { value: 'test-code' },
    });

    await waitForStatus(fastify, session.data.id, 'success');

    // The route calls the persistence seam before the session reports success.
    expect(saveCredentials).toHaveBeenCalledWith(
      'test-provider',
      accountId,
      expect.objectContaining({ accessToken: 'access-token' })
    );
    const authManager = OAuthAuthManager.getInstance();
    expect(authManager.hasProvider('test-provider' as any, accountId)).toBe(true);

    const deleteResponse = await fastify.inject({
      method: 'DELETE',
      url: '/v0/management/oauth/credentials',
      payload: { providerId: 'test-provider', accountId },
    });
    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteCredentials).toHaveBeenCalledWith('test-provider', accountId);

    // After delete, the in-memory cache should reflect the removal.
    await authManager.reload();
    expect(authManager.hasProvider('test-provider' as any, accountId)).toBe(false);
  });

  it('accepts manual code input for callback flows', async () => {
    const saveCredentials = registerSpy(
      ConfigService.getInstance(),
      'setOAuthCredentials'
    ).mockResolvedValue();
    const accountId = 'personal';
    const manualProvider: OAuthProviderDescriptor = {
      id: 'manual-provider',
      name: 'Manual Provider',
      usesCallbackServer: true,
      oauth: {
        name: 'Manual Provider',
        async login(interaction) {
          interaction.notify({ type: 'auth_url', url: 'https://example.com/callback' });
          const manual = await interaction.prompt({
            type: 'manual_code',
            message: 'Enter the code from the browser',
          });
          if (manual !== 'manual-code') {
            throw new Error('Invalid manual code');
          }
          return {
            type: 'oauth',
            access: 'manual-access',
            refresh: 'manual-refresh',
            expires: Date.now() + 60_000,
          };
        },
        async refresh(credential) {
          return credential;
        },
        async toAuth(credential) {
          return { apiKey: credential.access };
        },
      },
    };

    manager.dispose();
    manager = new OAuthLoginSessionManager((id) =>
      id === manualProvider.id ? manualProvider : undefined
    );
    fastify = Fastify();
    await registerOAuthRoutes(fastify, manager);

    const response = await fastify.inject({
      method: 'POST',
      url: '/v0/management/oauth/sessions',
      payload: { providerId: 'manual-provider', accountId },
    });
    const session = response.json() as { data: { id: string } };

    const awaiting = await waitForStatus(fastify, session.data.id, 'awaiting_manual_code');
    // Manual-code entry uses the dedicated redirect-URL input only — the
    // generic prompt object must stay unset so the UI renders one input. The
    // provider's own message/placeholder ride along so the input is not
    // hardcoded to one provider.
    expect((awaiting.data as { prompt?: unknown })?.prompt).toBeUndefined();
    expect(
      (awaiting.data as { manualCode?: { message?: string; placeholder?: string } }).manualCode
    ).toEqual({ message: 'Enter the code from the browser' });

    await fastify.inject({
      method: 'POST',
      url: `/v0/management/oauth/sessions/${session.data.id}/manual-code`,
      payload: { value: 'manual-code' },
    });

    await waitForStatus(fastify, session.data.id, 'success');

    expect(saveCredentials).toHaveBeenCalledWith(
      'manual-provider',
      accountId,
      expect.objectContaining({ accessToken: 'manual-access' })
    );
    const authManager = OAuthAuthManager.getInstance();
    expect(authManager.hasProvider('manual-provider' as any, accountId)).toBe(true);
  });

  it('surfaces a select prompt and submits the chosen method', async () => {
    const saveCredentials = registerSpy(
      ConfigService.getInstance(),
      'setOAuthCredentials'
    ).mockResolvedValue();
    const accountId = 'personal';
    const selectProvider: OAuthProviderDescriptor = {
      id: 'select-provider',
      name: 'Select Provider',
      usesCallbackServer: false,
      oauth: {
        name: 'Select Provider',
        async login(interaction) {
          const method = await interaction.prompt({
            type: 'select',
            message: 'Select login method:',
            options: [
              { id: 'browser', label: 'Browser login (default)' },
              { id: 'device_code', label: 'Device code login (headless)' },
            ],
          });
          return {
            type: 'oauth',
            access: method,
            refresh: 'select-refresh',
            expires: Date.now() + 60_000,
          };
        },
        async refresh(credential) {
          return credential;
        },
        async toAuth(credential) {
          return { apiKey: credential.access };
        },
      },
    };

    manager.dispose();
    manager = new OAuthLoginSessionManager((id) =>
      id === selectProvider.id ? selectProvider : undefined
    );
    fastify = Fastify();
    await registerOAuthRoutes(fastify, manager);

    const response = await fastify.inject({
      method: 'POST',
      url: '/v0/management/oauth/sessions',
      payload: { providerId: 'select-provider', accountId },
    });
    const session = response.json() as { data: { id: string } };

    const awaiting = await waitForStatus(fastify, session.data.id, 'awaiting_select');
    expect((awaiting.data as { select?: unknown }).select).toEqual({
      message: 'Select login method:',
      options: [
        { id: 'browser', label: 'Browser login (default)' },
        { id: 'device_code', label: 'Device code login (headless)' },
      ],
    });

    await fastify.inject({
      method: 'POST',
      url: `/v0/management/oauth/sessions/${session.data.id}/select`,
      payload: { value: 'device_code' },
    });

    await waitForStatus(fastify, session.data.id, 'success');

    expect(saveCredentials).toHaveBeenCalledWith(
      'select-provider',
      accountId,
      expect.objectContaining({ accessToken: 'device_code' })
    );
  });

  it('fetches OAuth provider models', async () => {
    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/oauth/models?providerId=anthropic',
    });

    expect(response.statusCode).toBe(200);
    const json = response.json() as {
      data: Array<{
        id: string;
        name?: string;
        context_length?: number;
        pricing?: { prompt?: string; completion?: string };
      }>;
    };
    expect(Array.isArray(json.data)).toBe(true);
    expect(json.data.length).toBeGreaterThan(0);

    // Verify the first model has expected structure
    const firstModel = json.data[0];
    expect(firstModel).toBeDefined();
    if (firstModel) {
      expect(firstModel.id).toBeDefined();
      expect(typeof firstModel.id).toBe('string');

      // Check optional fields exist if present
      if (firstModel.name) {
        expect(typeof firstModel.name).toBe('string');
      }
      if (firstModel.context_length) {
        expect(typeof firstModel.context_length).toBe('number');
      }
      if (firstModel.pricing) {
        expect(firstModel.pricing).toBeDefined();
      }
    }
  });

  it('returns 400 for invalid providerId', async () => {
    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/oauth/models?providerId=',
    });

    expect(response.statusCode).toBe(400);
    const json = response.json() as { error: string };
    expect(json.error).toBeDefined();
  });

  it('handles unknown provider gracefully', async () => {
    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/oauth/models?providerId=unknown-provider',
    });

    // getModels returns empty array for unknown providers instead of throwing
    expect(response.statusCode).toBe(200);
    const json = response.json() as { data: Array<any> };
    expect(Array.isArray(json.data)).toBe(true);
    expect(json.data.length).toBe(0);
  });

  it('labels static-catalog answers with their source', async () => {
    const response = await fastify.inject({
      method: 'GET',
      url: '/v0/management/oauth/models?providerId=anthropic',
    });

    const json = response.json() as { source?: string; warning?: string };
    expect(json.source).toBe('catalog');
    expect(json.warning).toBeUndefined();
  });

  describe('Codex live model discovery', () => {
    beforeEach(() => {
      CodexVersionService.resetForTesting();
    });

    afterEach(() => {
      jest.restoreAllMocks();
      CodexVersionService.resetForTesting();
    });

    it('forwards accountId to the Codex backend and reports the live source', async () => {
      const getApiKey = registerSpy(OAuthAuthManager.getInstance(), 'getApiKey').mockResolvedValue(
        'codex-token'
      );
      const fetchSpy = registerSpy(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          models: [
            {
              slug: 'gpt-5.4-codex',
              display_name: 'GPT-5.4 Codex',
              visibility: 'list',
              priority: 5,
              context_window: 272000,
            },
          ],
        }),
      } as any);

      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/models?providerId=openai-codex&accountId=work',
      });

      expect(response.statusCode).toBe(200);
      expect(getApiKey).toHaveBeenCalledWith('openai-codex', 'work');
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const json = response.json() as {
        data: Array<{ id: string }>;
        source: string;
        warning?: string;
      };
      expect(json.source).toBe('codex-backend');
      expect(json.warning).toBeUndefined();
      const ids = json.data.map((model) => model.id);
      expect(ids).toContain('gpt-5.4-codex');
      for (const image of CODEX_IMAGE_MODELS) {
        expect(ids).toContain(image.id);
      }
    });

    it('degrades to the catalog with a warning when discovery fails', async () => {
      registerSpy(OAuthAuthManager.getInstance(), 'getApiKey').mockRejectedValue(
        new Error('OAuth: Not authenticated for provider')
      );
      const fetchSpy = registerSpy(globalThis, 'fetch');

      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/models?providerId=openai-codex',
      });

      expect(response.statusCode).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();

      const json = response.json() as {
        data: Array<{ id: string }>;
        source: string;
        warning?: string;
      };
      expect(json.source).toBe('catalog');
      expect(json.warning).toEqual(expect.stringContaining('static catalog'));
      expect(json.data.map((model) => model.id)).toContain('gpt-image-2');
    });
  });

  describe('Muse Code live model discovery', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('forwards accountId to the Muse backend and reports the live source', async () => {
      const getApiKey = registerSpy(OAuthAuthManager.getInstance(), 'getApiKey').mockResolvedValue(
        'mk_live_abc'
      );
      const fetchSpy = registerSpy(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          object: 'list',
          data: [
            { id: 'muse-spark-1.3', object: 'model' },
            { id: 'muse-spark-1.2', object: 'model' },
          ],
        }),
      } as any);

      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/models?providerId=meta&accountId=work',
      });

      expect(response.statusCode).toBe(200);
      expect(getApiKey).toHaveBeenCalledWith('meta', 'work');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0]!;
      expect(url).toBe('https://api.meta.ai/v1/models');
      expect((init?.headers as Record<string, string>)['x-api-version']).toBe('1.0.0');

      const json = response.json() as {
        data: Array<{ id: string }>;
        source: string;
        warning?: string;
      };
      expect(json.source).toBe('muse-backend');
      expect(json.warning).toBeUndefined();
      expect(json.data.map((model) => model.id)).toEqual(['muse-spark-1.2', 'muse-spark-1.3']);
    });

    it('degrades to the static catalog with a warning when discovery fails', async () => {
      registerSpy(OAuthAuthManager.getInstance(), 'getApiKey').mockRejectedValue(
        new Error('OAuth: Not authenticated for provider')
      );
      const fetchSpy = registerSpy(globalThis, 'fetch');

      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/models?providerId=meta',
      });

      expect(response.statusCode).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();

      const json = response.json() as {
        data: Array<{ id: string }>;
        source: string;
        warning?: string;
      };
      expect(json.source).toBe('catalog');
      expect(json.warning).toEqual(expect.stringContaining('static catalog'));
      expect(json.data.map((model) => model.id)).toContain('muse-spark-1.3-contributor');
    });
  });

  describe('credential status', () => {
    beforeEach(() => {
      ConfigService.resetInstance();
    });

    afterEach(() => {
      jest.restoreAllMocks();
      ConfigService.resetInstance();
    });

    it('reports a cascade deletion even if the account was not cached', async () => {
      const app = Fastify();
      registerSpy(ConfigService.getInstance(), 'deleteProvider').mockResolvedValue({
        providerType: 'anthropic',
        accountId: 'cascade-account',
      });
      await registerConfigRoutes(app);
      try {
        const deleted = await app.inject({
          method: 'DELETE',
          url: '/v0/management/providers/cascade-account?cascade=true',
        });
        expect(deleted.statusCode).toBe(200);
        const history = await fastify.inject({
          method: 'GET',
          url: '/v0/management/oauth/events?providerId=anthropic&accountId=cascade-account',
        });
        expect(history.json().data[0].event).toBe('deleted');
      } finally {
        await app.close();
      }
    });

    it('returns structured query errors for invalid event limits', async () => {
      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/events?limit=201',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: 'Invalid query parameters',
        details: [{ path: ['limit'] }],
      });
    });
    it('returns only the requested account’s most recent sanitized OAuth event', async () => {
      await recordOAuthEvent('anthropic', 'event-route', 'login');
      await recordOAuthEvent('anthropic', 'event-route', 'refresh_failed', {
        reason: 'invalid_grant',
      });
      await recordOAuthEvent('anthropic', 'another-route', 'login');
      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/events?providerId=anthropic&accountId=event-route&limit=1',
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toEqual([
        expect.objectContaining({
          accountId: 'event-route',
          event: 'refresh_failed',
          reason: 'invalid_grant',
        }),
      ]);
    });
    it('reports credential age and expiry when ready', async () => {
      const authManager = OAuthAuthManager.getInstance();
      const hasProvider = registerSpy(authManager, 'hasProvider').mockReturnValue(true);
      const getCredentials = registerSpy(authManager, 'getCredentials').mockReturnValue({
        access: 'secret_access',
        refresh: 'secret_refresh',
        expires: 1_900_000_000_000,
      });
      const getTimestamps = registerSpy(
        ConfigService.getInstance(),
        'getOAuthCredentialTimestamps'
      ).mockResolvedValue({
        createdAt: 1_700_000_000_000,
        updatedAt: 1_800_000_000_000,
        expiresAt: 1_850_000_000_000,
      });

      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/credentials/status?providerId=meta&accountId=%20work%20',
      });

      expect(response.statusCode).toBe(200);
      expect(hasProvider).toHaveBeenCalledWith('meta', 'work');
      expect(getTimestamps).toHaveBeenCalledWith('meta', 'work');
      expect(getCredentials).toHaveBeenCalledWith('meta', 'work');
      // The in-memory expiry wins over the row's; tokens never leave.
      expect(response.json()).toEqual({
        data: {
          ready: true,
          connectedAt: 1_700_000_000_000,
          refreshedAt: 1_800_000_000_000,
          expiresAt: 1_900_000_000_000,
        },
      });
      expect(response.body).not.toContain('secret_');
    });

    it('still reports readiness and expiry when the timestamps cannot be read', async () => {
      const authManager = OAuthAuthManager.getInstance();
      registerSpy(authManager, 'hasProvider').mockReturnValue(true);
      registerSpy(authManager, 'getCredentials').mockReturnValue({
        access: 'a',
        refresh: 'r',
        expires: 1_900_000_000_000,
      });
      registerSpy(ConfigService.getInstance(), 'getOAuthCredentialTimestamps').mockRejectedValue(
        new Error('db unavailable')
      );

      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/credentials/status?providerId=meta&accountId=work',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ data: { ready: true, expiresAt: 1_900_000_000_000 } });
    });

    it('omits a missing expiry and a missing row', async () => {
      const authManager = OAuthAuthManager.getInstance();
      registerSpy(authManager, 'hasProvider').mockReturnValue(true);
      registerSpy(authManager, 'getCredentials').mockReturnValue({
        access: 'a',
        refresh: 'r',
        expires: 0,
      });
      registerSpy(ConfigService.getInstance(), 'getOAuthCredentialTimestamps').mockResolvedValue(
        null
      );

      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/credentials/status?providerId=meta&accountId=work',
      });

      expect(response.json()).toEqual({ data: { ready: true } });
    });

    it('returns only readiness when not ready', async () => {
      const authManager = OAuthAuthManager.getInstance();
      registerSpy(authManager, 'hasProvider').mockReturnValue(false);
      const getCredentials = registerSpy(authManager, 'getCredentials');
      const getTimestamps = registerSpy(
        ConfigService.getInstance(),
        'getOAuthCredentialTimestamps'
      );

      const response = await fastify.inject({
        method: 'GET',
        url: '/v0/management/oauth/credentials/status?providerId=meta&accountId=work',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ data: { ready: false } });
      expect(getTimestamps).not.toHaveBeenCalled();
      expect(getCredentials).not.toHaveBeenCalled();
    });
  });
});
