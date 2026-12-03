/**
 * Tests for the Antigravity proxy management routes.
 *
 * The routes receive an in-memory settings store and a fake proxy service, so no
 * sockets are bound and nothing touches the real config table.
 */
import { describe, expect, it } from 'bun:test';

import Fastify from 'fastify';

import {
  AGY_PROXY_DEFAULT_SETTINGS,
  AGY_SETTING_KEYS,
  type AgyProxyServiceApi,
  type AgyProxySettings,
  type AgySettingsStore,
  type CaInfo,
} from '../../../services/agy-proxy/types';
import { registerAgyProxyRoutes } from '../agy-proxy';

const CA_INFO: CaInfo = {
  fingerprintSha256: 'AA:BB:CC',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2036-01-01T00:00:00.000Z',
};
const ROTATED_CA_INFO: CaInfo = { ...CA_INFO, fingerprintSha256: 'DD:EE:FF' };
const CA_CERT_PEM = '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n';
const CA_KEY_PEM = '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n';

function makeStore(initial: Record<string, unknown> = {}): AgySettingsStore & {
  values: Map<string, unknown>;
} {
  const values = new Map<string, unknown>(Object.entries(initial));
  return {
    values,
    async get<T>(key: string, defaultValue: T): Promise<T> {
      return values.has(key) ? (values.get(key) as T) : defaultValue;
    },
    async set(key: string, value: unknown): Promise<void> {
      values.set(key, value);
    },
  };
}

interface FakeService extends AgyProxyServiceApi {
  started: AgyProxySettings[];
  configured: AgyProxySettings[];
  stopCount: number;
  rotateCount: number;
  startError: Error | null;
}

function makeService(options: { running?: boolean } = {}): FakeService {
  let running = options.running ?? false;
  const service: FakeService = {
    started: [],
    configured: [],
    stopCount: 0,
    rotateCount: 0,
    startError: null,
    async start(settings) {
      if (service.startError) throw service.startError;
      service.started.push(settings);
      running = true;
    },
    configure(settings) {
      service.configured.push(settings);
    },
    async stop() {
      service.stopCount += 1;
      running = false;
    },
    isRunning() {
      return running;
    },
    async getCaInfo() {
      return CA_INFO;
    },
    async getCaCertPem() {
      return CA_CERT_PEM;
    },
    async rotateCa() {
      service.rotateCount += 1;
      return ROTATED_CA_INFO;
    },
  };
  return service;
}

async function buildApp(service: FakeService, store: AgySettingsStore) {
  const fastify = Fastify();
  await registerAgyProxyRoutes(fastify, () => service, store);
  return fastify;
}

describe('GET /v0/management/agy-proxy', () => {
  it('reports defaults, not running, and no CA before one exists', async () => {
    const app = await buildApp(makeService(), makeStore());

    const res = await app.inject({ method: 'GET', url: '/v0/management/agy-proxy' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      settings: AGY_PROXY_DEFAULT_SETTINGS,
      running: false,
      ca: null,
    });
    await app.close();
  });

  it('reports CA metadata and never the CA private key', async () => {
    const store = makeStore({
      [AGY_SETTING_KEYS.caCertPem]: CA_CERT_PEM,
      [AGY_SETTING_KEYS.caKeyPem]: CA_KEY_PEM,
      [AGY_SETTING_KEYS.enabled]: true,
    });
    const app = await buildApp(makeService({ running: true }), store);

    const res = await app.inject({ method: 'GET', url: '/v0/management/agy-proxy' });

    expect(res.json()).toEqual({
      settings: { ...AGY_PROXY_DEFAULT_SETTINGS, enabled: true },
      running: true,
      ca: CA_INFO,
    });
    expect(res.body).not.toContain('SECRET');
    await app.close();
  });
});

describe('PATCH /v0/management/agy-proxy', () => {
  it('starts the service and persists settings when enabling', async () => {
    const store = makeStore();
    const service = makeService();
    const app = await buildApp(service, store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { enabled: true, port: 9000 },
    });

    expect(res.statusCode).toBe(200);
    expect(service.started).toEqual([{ ...AGY_PROXY_DEFAULT_SETTINGS, enabled: true, port: 9000 }]);
    expect(res.json()).toMatchObject({
      settings: { enabled: true, host: '0.0.0.0', port: 9000 },
      running: true,
    });
    expect(store.values.get(AGY_SETTING_KEYS.enabled)).toBe(true);
    expect(store.values.get(AGY_SETTING_KEYS.port)).toBe(9000);
    await app.close();
  });

  it('stops a running service when disabling', async () => {
    const store = makeStore({ [AGY_SETTING_KEYS.enabled]: true });
    const service = makeService({ running: true });
    const app = await buildApp(service, store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { enabled: false },
    });

    expect(res.statusCode).toBe(200);
    expect(service.stopCount).toBe(1);
    expect(res.json()).toMatchObject({ running: false, settings: { enabled: false } });
    expect(store.values.get(AGY_SETTING_KEYS.enabled)).toBe(false);
    await app.close();
  });

  it('restarts the listener when the port changes while running', async () => {
    const store = makeStore({ [AGY_SETTING_KEYS.enabled]: true });
    const service = makeService({ running: true });
    const app = await buildApp(service, store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { port: 9100 },
    });

    expect(res.statusCode).toBe(200);
    expect(service.stopCount).toBe(1);
    expect(service.started).toEqual([{ ...AGY_PROXY_DEFAULT_SETTINGS, enabled: true, port: 9100 }]);
    await app.close();
  });

  it('rejects an out-of-range port without touching the service', async () => {
    const store = makeStore();
    const service = makeService();
    const app = await buildApp(service, store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { port: 70000 },
    });

    expect(res.statusCode).toBe(400);
    expect(service.started).toEqual([]);
    expect(store.values.has(AGY_SETTING_KEYS.port)).toBe(false);
    await app.close();
  });

  it('rejects unknown fields', async () => {
    const app = await buildApp(makeService(), makeStore());

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { enabled: true, caKeyPem: 'nope' },
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('returns 409 and restores the previous settings when the port is already in use', async () => {
    const store = makeStore();
    const service = makeService();
    service.startError = Object.assign(new Error('listen EADDRINUSE: address already in use'), {
      code: 'EADDRINUSE',
    });
    const app = await buildApp(service, store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { enabled: true, port: 8899 },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('EADDRINUSE');
    expect(store.values.get(AGY_SETTING_KEYS.enabled)).toBe(false);
    expect(store.values.get(AGY_SETTING_KEYS.port)).toBe(AGY_PROXY_DEFAULT_SETTINGS.port);
    await app.close();
  });

  it('returns 409 when the listener error only reaches us through its cause', async () => {
    const service = makeService();
    service.startError = new Error('agy proxy could not listen on 0.0.0.0:8899', {
      cause: Object.assign(new Error('Failed to listen at 0.0.0.0'), { code: 'EADDRINUSE' }),
    });
    const app = await buildApp(service, makeStore());

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(409);
    await app.close();
  });

  it.each(['EADDRNOTAVAIL', 'EACCES', 'ENOTFOUND'])(
    'returns 400 when the address is rejected as user input (%s)',
    async (code) => {
      const store = makeStore();
      const service = makeService();
      service.startError = Object.assign(new Error('Failed to listen'), { code });
      const app = await buildApp(service, store);

      const res = await app.inject({
        method: 'PATCH',
        url: '/v0/management/agy-proxy',
        payload: { enabled: true, host: 'bad.example' },
      });

      expect(res.statusCode).toBe(400);
      expect(store.values.get(AGY_SETTING_KEYS.host)).toBe(AGY_PROXY_DEFAULT_SETTINGS.host);
      await app.close();
    }
  );

  it('returns 500 and restores the previous settings for other start failures', async () => {
    const store = makeStore();
    const service = makeService();
    service.startError = new Error('bad certificate material');
    const app = await buildApp(service, store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toContain('bad certificate material');
    expect(store.values.get(AGY_SETTING_KEYS.enabled)).toBe(false);
    await app.close();
  });

  it('restores already-written keys when a persist fails partway', async () => {
    const store = makeStore();
    const service = makeService();
    const failingStore: AgySettingsStore = {
      get: store.get,
      async set(key, value) {
        if (key === AGY_SETTING_KEYS.port && value === 9000) throw new Error('db unavailable');
        return store.set(key, value);
      },
    };
    const app = await buildApp(service, failingStore);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { enabled: true, port: 9000 },
    });

    expect(res.statusCode).toBe(500);
    expect(service.started).toEqual([]);
    expect(store.values.get(AGY_SETTING_KEYS.enabled)).toBe(false);
    expect(store.values.get(AGY_SETTING_KEYS.port)).toBe(AGY_PROXY_DEFAULT_SETTINGS.port);
    await app.close();
  });

  it('applies concurrent updates one at a time so the store matches the running listener', async () => {
    const store = makeStore({ [AGY_SETTING_KEYS.enabled]: true });
    const service = makeService({ running: true });
    const start = service.start.bind(service);
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    service.start = async (settings) => {
      if (settings.port === 9000) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      return start(settings);
    };
    const app = await buildApp(service, store);

    const first = app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { port: 9000 },
    });
    await firstEntered.promise;
    const second = app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { port: 9100 },
    });
    releaseFirst.resolve();
    const [a, b] = await Promise.all([first, second]);

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(service.started.map((s) => s.port)).toEqual([9000, 9100]);
    expect(store.values.get(AGY_SETTING_KEYS.port)).toBe(9100);
    expect(service.isRunning()).toBe(true);
    await app.close();
  });

  it('applies pass-through changes to a running service without restarting it', async () => {
    const store = makeStore({ [AGY_SETTING_KEYS.enabled]: true });
    const service = makeService({ running: true });
    const app = await buildApp(service, store);
    const clients = ['192.168.1.0/24', '::1'];

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { passthroughEnabled: true, passthroughAllowedClients: clients },
    });

    expect(res.statusCode).toBe(200);
    expect(service.stopCount).toBe(0);
    expect(service.started).toEqual([]);
    expect(service.configured).toEqual([
      {
        ...AGY_PROXY_DEFAULT_SETTINGS,
        enabled: true,
        passthroughEnabled: true,
        passthroughAllowedClients: clients,
      },
    ]);
    expect(store.values.get(AGY_SETTING_KEYS.passthroughAllowedClients)).toEqual(clients);
    expect(res.json().settings).toMatchObject({
      passthroughEnabled: true,
      passthroughAllowedClients: clients,
    });
    await app.close();
  });

  it('rejects enabling pass-through when no client is allowed', async () => {
    const store = makeStore({ [AGY_SETTING_KEYS.enabled]: true });
    const service = makeService({ running: true });
    const app = await buildApp(service, store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { passthroughEnabled: true },
    });

    expect(res.statusCode).toBe(400);
    expect(service.configured).toEqual([]);
    expect(store.values.has(AGY_SETTING_KEYS.passthroughEnabled)).toBe(false);
    await app.close();
  });

  it('rejects emptying the allowed clients while pass-through is on', async () => {
    const store = makeStore({
      [AGY_SETTING_KEYS.enabled]: true,
      [AGY_SETTING_KEYS.passthroughEnabled]: true,
      [AGY_SETTING_KEYS.passthroughAllowedClients]: ['10.0.0.0/8'],
    });
    const service = makeService({ running: true });
    const app = await buildApp(service, store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { passthroughAllowedClients: [] },
    });

    expect(res.statusCode).toBe(400);
    expect(service.configured).toEqual([]);
    expect(store.values.get(AGY_SETTING_KEYS.passthroughAllowedClients)).toEqual(['10.0.0.0/8']);
    await app.close();
  });

  it.each(['not-an-ip', '10.0.0.0/33', '10.0.0.0/8/8', 'fe80::1%eth0'])(
    'rejects the malformed allowed client %s',
    async (entry) => {
      const store = makeStore();
      const service = makeService();
      const app = await buildApp(service, store);

      const res = await app.inject({
        method: 'PATCH',
        url: '/v0/management/agy-proxy',
        payload: { passthroughAllowedClients: [entry] },
      });

      expect(res.statusCode).toBe(400);
      expect(store.values.has(AGY_SETTING_KEYS.passthroughAllowedClients)).toBe(false);
      await app.close();
    }
  );

  it.each(['0.0.0.0/0', '::/0'])('rejects the match-everything range %s', async (entry) => {
    const store = makeStore();
    const app = await buildApp(makeService(), store);

    const res = await app.inject({
      method: 'PATCH',
      url: '/v0/management/agy-proxy',
      payload: { passthroughAllowedClients: [entry] },
    });

    expect(res.statusCode).toBe(400);
    expect(store.values.has(AGY_SETTING_KEYS.passthroughAllowedClients)).toBe(false);
    await app.close();
  });
});

describe('GET /v0/management/agy-proxy/ca.pem', () => {
  it('returns 404 before a CA has been generated', async () => {
    const app = await buildApp(makeService(), makeStore());

    const res = await app.inject({ method: 'GET', url: '/v0/management/agy-proxy/ca.pem' });

    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('serves the public certificate as a PEM attachment', async () => {
    const store = makeStore({ [AGY_SETTING_KEYS.caCertPem]: CA_CERT_PEM });
    const app = await buildApp(makeService(), store);

    const res = await app.inject({ method: 'GET', url: '/v0/management/agy-proxy/ca.pem' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-pem-file');
    expect(res.headers['content-disposition']).toBe('attachment; filename="plexus-ca.pem"');
    expect(res.body).toBe(CA_CERT_PEM);
    expect(res.body).not.toContain('PRIVATE KEY');
    await app.close();
  });
});

describe('POST /v0/management/agy-proxy/ca/rotate', () => {
  it('rotates the CA and returns the new metadata', async () => {
    const service = makeService();
    const app = await buildApp(service, makeStore());

    const res = await app.inject({ method: 'POST', url: '/v0/management/agy-proxy/ca/rotate' });

    expect(res.statusCode).toBe(200);
    expect(service.rotateCount).toBe(1);
    expect(res.json()).toEqual(ROTATED_CA_INFO);
    await app.close();
  });
});
