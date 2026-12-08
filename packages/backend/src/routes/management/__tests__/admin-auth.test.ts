import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn, test } from 'bun:test';

import Fastify, { FastifyInstance } from 'fastify';

import { setConfigForTesting } from '../../../config';
import { BackupService } from '../../../services/configuration/backup-service';
import { Dispatcher } from '../../../services/dispatch/dispatcher';
import { DebugManager } from '../../../services/observability/debug-manager';
import { UsageStorageService } from '../../../services/observability/usage-storage';
import { ProbeService } from '../../../services/probes/probe-service';
import { SelectorFactory } from '../../../services/routing/selectors/factory';
import { VideoJobStorageService } from '../../../services/videos/video-job-storage';
import { registerInferenceRoutes } from '../../inference';
import { registerManagementRoutes } from '../../management';

// Helper to close Fastify instances after tests
const closeFastify = async (fastify: FastifyInstance | undefined) => {
  if (fastify) {
    await fastify.close();
  }
};

const BASE_CONFIG = {
  providers: {},
  models: {},
  keys: {
    'test-key': { secret: 'sk-test-secret', comment: 'Test Key' },
  },
  failover: {
    enabled: false,
    retryableStatusCodes: [429, 500, 502, 503, 504],
    retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
  },
  quotas: [],
};

// Admin key is now read from process.env.ADMIN_KEY
const originalAdminKey = process.env.ADMIN_KEY;

beforeEach(() => {
  process.env.ADMIN_KEY = originalAdminKey;
});

afterEach(() => {
  process.env.ADMIN_KEY = originalAdminKey;
});

afterAll(() => {
  if (originalAdminKey === undefined) {
    delete process.env.ADMIN_KEY;
  } else {
    process.env.ADMIN_KEY = originalAdminKey;
  }
});

// ---------------------------------------------------------------------------
// Shared minimal mocks
// ---------------------------------------------------------------------------

function makeMockDeps() {
  const mockUsageStorage = {
    saveRequest: mock(),
    saveError: mock(),
    updatePerformanceMetrics: mock(),
    emitStartedAsync: mock(),
    emitUpdatedAsync: mock(),
  } as unknown as UsageStorageService;

  const mockDispatcher = {
    dispatch: mock(async () => ({
      id: 'test-id',
      model: 'test-model',
      created: Date.now(),
      content: 'ok',
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    })),
  } as unknown as Dispatcher;

  const mockProbeService = {
    runProbe: mock(async () => ({
      success: true,
      durationMs: 0,
      apiType: 'chat' as const,
      response: 'ok',
    })),
  } as unknown as ProbeService;

  return { mockUsageStorage, mockDispatcher, mockProbeService };
}

// ---------------------------------------------------------------------------
// Suite: /v0/management/auth/verify
// ---------------------------------------------------------------------------

describe('GET /v0/management/auth/verify', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    process.env.ADMIN_KEY = 'correct-admin-key';
    setConfigForTesting(BASE_CONFIG);
    DebugManager.getInstance().resetForTesting();
    DebugManager.getInstance().setEnabled(false);
    fastify = Fastify();
    const { mockUsageStorage, mockDispatcher, mockProbeService } = makeMockDeps();
    await registerManagementRoutes(fastify, mockUsageStorage, mockDispatcher, mockProbeService);
    await fastify.ready();
  });

  afterEach(async () => {
    await closeFastify(fastify);
    DebugManager.getInstance().resetForTesting();
    DebugManager.getInstance().setEnabled(false);
  });

  it('returns 200 with admin principal info when the correct admin key is provided', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { 'x-admin-key': 'correct-admin-key' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; role: string };
    expect(body.ok).toBe(true);
    expect(body.role).toBe('admin');
  });

  it('returns 200 with limited principal info when an api_keys secret is provided', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { 'x-admin-key': 'sk-test-secret' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      role: string;
      keyName: string;
      allowedProviders: string[];
      allowedModels: string[];
    };
    expect(body.ok).toBe(true);
    expect(body.role).toBe('limited');
    expect(body.keyName).toBe('test-key');
  });

  it('returns 401 when an incorrect admin key is provided', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { 'x-admin-key': 'wrong-key' },
    });

    expect(res.statusCode).toBe(401);
  });

  it('returns 401 when no x-admin-key header is present', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
    });

    expect(res.statusCode).toBe(401);
  });

  it('returns a well-formed error body on rejection', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { 'x-admin-key': 'bad-key' },
    });

    const body = res.json();
    expect(body.error).toBeDefined();
    expect(body.error.message).toBe('Unauthorized');
    expect(body.error.type).toBe('auth_error');
    expect(body.error.code).toBe(401);
  });

  it('returns 401 when x-admin-key is an empty string', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { 'x-admin-key': '' },
    });

    expect(res.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Suite: Limited management auth enforces IP allowlists
// ---------------------------------------------------------------------------

describe('Limited management key IP allowlist', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    process.env.ADMIN_KEY = 'correct-admin-key';
    setConfigForTesting({
      ...BASE_CONFIG,
      trustedProxies: ['127.0.0.0/8'],
      keys: {
        'ip-limited-key': {
          secret: 'sk-ip-limited',
          comment: 'IP limited key',
          allowedIps: ['10.0.0.0/8'],
        },
      },
    });
    fastify = Fastify();
    const { mockUsageStorage, mockDispatcher, mockProbeService } = makeMockDeps();
    await registerManagementRoutes(fastify, mockUsageStorage, mockDispatcher, mockProbeService);
    await fastify.ready();
  });

  afterEach(async () => {
    await closeFastify(fastify);
  });

  it('allows a limited management key from an allowed forwarded IP', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: {
        'x-admin-key': 'sk-ip-limited',
        'x-forwarded-for': '10.1.2.3',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; role: string; keyName: string };
    expect(body.ok).toBe(true);
    expect(body.role).toBe('limited');
    expect(body.keyName).toBe('ip-limited-key');
  });

  it('rejects a limited management key from a disallowed forwarded IP', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: {
        'x-admin-key': 'sk-ip-limited',
        'x-forwarded-for': '8.8.8.8',
      },
    });

    expect(res.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Suite: Protected management routes enforce admin key
// ---------------------------------------------------------------------------

describe('Management route protection', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    process.env.ADMIN_KEY = 'correct-admin-key';
    setConfigForTesting(BASE_CONFIG);
    DebugManager.getInstance().resetForTesting();
    DebugManager.getInstance().setEnabled(false);
    fastify = Fastify();
    const { mockUsageStorage, mockDispatcher, mockProbeService } = makeMockDeps();
    await registerManagementRoutes(fastify, mockUsageStorage, mockDispatcher, mockProbeService);
    await fastify.ready();
  });

  afterEach(async () => {
    await closeFastify(fastify);
    DebugManager.getInstance().resetForTesting();
    DebugManager.getInstance().setEnabled(false);
  });

  it('authenticates restore requests before parsing their bodies', async () => {
    for (const [key, status] of [
      [undefined, 401],
      ['wrong-key', 401],
      ['sk-test-secret', 403],
      ['correct-admin-key', 400],
    ] as const) {
      const res = await fastify.inject({
        method: 'POST',
        url: '/v0/management/restore',
        headers: {
          'content-type': 'application/json',
          ...(key ? { 'x-admin-key': key } : {}),
        },
        payload: '{invalid json',
      });

      expect(res.statusCode).toBe(status);
    }
  });

  it('returns a backup-specific 413 for oversized restore requests', async () => {
    for (const contentType of ['application/gzip', 'application/json']) {
      const res = await fastify.inject({
        method: 'POST',
        url: '/v0/management/restore',
        headers: {
          'content-type': contentType,
          'content-length': String(512 * 1024 * 1024 + 1),
          'x-admin-key': 'correct-admin-key',
        },
        payload: 'x',
      });

      expect(res.statusCode).toBe(413);
      expect(res.json()).toEqual({
        error: 'Backup exceeds the maximum request body size (512 MiB)',
      });
    }
  });

  it('allows an admin to restore an archive', async () => {
    const restore = spyOn(BackupService.prototype, 'restoreFullBackup').mockResolvedValue({
      success: true,
      restored: {},
      message: 'Restored',
    });
    const payload = Buffer.from('backup');
    const res = await fastify.inject({
      method: 'POST',
      url: '/v0/management/restore',
      headers: {
        'content-type': 'application/gzip',
        'x-admin-key': 'correct-admin-key',
      },
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(restore).toHaveBeenCalledWith(payload);
  });

  it('rejects GET /v0/management/cooldowns without admin key', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/cooldowns',
    });

    expect(res.statusCode).toBe(401);
  });

  it('rejects GET /v0/management/cooldowns with wrong admin key', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/cooldowns',
      headers: { 'x-admin-key': 'not-the-right-key' },
    });

    expect(res.statusCode).toBe(401);
  });

  it('allows GET /v0/management/cooldowns with correct admin key', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/cooldowns',
      headers: { 'x-admin-key': 'correct-admin-key' },
    });

    expect(res.statusCode).toBe(200);
  });

  it('rejects DELETE /v0/management/cooldowns without admin key', async () => {
    const res = await fastify.inject({
      method: 'DELETE',
      url: '/v0/management/cooldowns',
    });

    expect(res.statusCode).toBe(401);
  });

  it('allows DELETE /v0/management/cooldowns with correct admin key', async () => {
    const res = await fastify.inject({
      method: 'DELETE',
      url: '/v0/management/cooldowns',
      headers: { 'x-admin-key': 'correct-admin-key' },
    });

    expect(res.statusCode).toBe(200);
  });

  it('round-trips in-memory debug capture targets', async () => {
    const patchRes = await fastify.inject({
      method: 'PATCH',
      url: '/v0/management/debug',
      headers: { 'x-admin-key': 'correct-admin-key' },
      payload: {
        enabled: false,
        keys: ['mobile-app'],
        aliases: ['gpt-4o-mini'],
        providers: ['openai'],
      },
    });

    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json()).toMatchObject({
      enabled: false,
      enabledGlobal: false,
      enabledKeys: ['mobile-app'],
      keys: ['mobile-app'],
      aliases: ['gpt-4o-mini'],
      providers: ['openai'],
    });

    const getRes = await fastify.inject({
      method: 'GET',
      url: '/v0/management/debug',
      headers: { 'x-admin-key': 'correct-admin-key' },
    });

    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toMatchObject({
      enabled: false,
      enabledGlobal: false,
      enabledKeys: ['mobile-app'],
      keys: ['mobile-app'],
      aliases: ['gpt-4o-mini'],
      providers: ['openai'],
    });

    const clearRes = await fastify.inject({
      method: 'PATCH',
      url: '/v0/management/debug',
      headers: { 'x-admin-key': 'correct-admin-key' },
      payload: {
        keys: null,
        aliases: null,
        providers: null,
      },
    });

    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json()).toMatchObject({
      enabledKeys: [],
      keys: [],
      aliases: [],
      providers: null,
    });
  });
});

// ---------------------------------------------------------------------------
// Suite: Admin key change via env var is reflected immediately
// ---------------------------------------------------------------------------

describe('Admin key env var change', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    process.env.ADMIN_KEY = 'original-key';
    setConfigForTesting(BASE_CONFIG);
    fastify = Fastify();
    const { mockUsageStorage, mockDispatcher, mockProbeService } = makeMockDeps();
    await registerManagementRoutes(fastify, mockUsageStorage, mockDispatcher, mockProbeService);
    await fastify.ready();
  });

  afterEach(async () => {
    await closeFastify(fastify);
  });

  it('accepts original key initially', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { 'x-admin-key': 'original-key' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects the old key and accepts new key after env var update', async () => {
    process.env.ADMIN_KEY = 'rotated-key';

    const oldKeyRes = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { 'x-admin-key': 'original-key' },
    });
    expect(oldKeyRes.statusCode).toBe(401);

    const newKeyRes = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { 'x-admin-key': 'rotated-key' },
    });
    expect(newKeyRes.statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Suite: v1 inference routes are unaffected by admin key middleware
// ---------------------------------------------------------------------------

describe('v1 inference routes are unaffected by admin key auth', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    process.env.ADMIN_KEY = 'correct-admin-key';
    setConfigForTesting(BASE_CONFIG);
    fastify = Fastify();
    const { mockUsageStorage, mockDispatcher, mockProbeService } = makeMockDeps();

    DebugManager.getInstance().setStorage(mockUsageStorage);
    SelectorFactory.setUsageStorage(mockUsageStorage);

    await registerInferenceRoutes(
      fastify,
      mockDispatcher,
      mockUsageStorage,
      new VideoJobStorageService()
    );
    await registerManagementRoutes(fastify, mockUsageStorage, mockDispatcher, mockProbeService);
    await fastify.ready();
  });

  afterEach(async () => {
    await closeFastify(fastify);
    // Clean up singletons to prevent test hangs
    SelectorFactory.setUsageStorage(null as any);
    DebugManager.getInstance().setStorage(null as any);
  });

  it('accepts a v1 request using a valid API key (no admin key needed)', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer sk-test-secret',
        'content-type': 'application/json',
      },
      payload: { model: 'test-model', messages: [] },
    });

    // 200 or a downstream error (404/500) are both fine — what matters is it
    // is NOT a 401 due to missing admin key.
    expect(res.statusCode).not.toBe(401);
  });

  it('rejects a v1 request that sends only an admin key (no API key)', async () => {
    const res = await fastify.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        'x-admin-key': 'correct-admin-key',
        'content-type': 'application/json',
      },
      payload: { model: 'test-model', messages: [] },
    });

    // Bearer auth should reject it — admin key alone is not valid for v1
    expect(res.statusCode).toBe(401);
  });

  it('management verify still requires admin key on combined server', async () => {
    const res = await fastify.inject({
      method: 'GET',
      url: '/v0/management/auth/verify',
      headers: { authorization: 'Bearer sk-test-secret' },
    });

    // A valid API key must not grant access to management endpoints
    expect(res.statusCode).toBe(401);
  });
});
