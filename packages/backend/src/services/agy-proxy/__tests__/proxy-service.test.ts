import 'reflect-metadata';
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { connect as netConnect, type Socket as NetSocket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

import * as x509 from '@peculiar/x509';

import { loadOrCreateCa } from '../ca';
import { AgyProxyService, isAllowedConnectTarget, type UpstreamFetch } from '../proxy-service';
import type { HostResolver } from '../relay';
import {
  AGY_PROXY_DEFAULT_SETTINGS,
  AGY_SETTING_KEYS,
  type AgyProxySettings,
  type AgySettingsStore,
  type BeginRecording,
  type ProxiedRequestInfo,
  type RequestRecording,
} from '../types';

const UPSTREAM_HOST = 'cloudcode-pa.googleapis.com';
const DAY_MS = 24 * 60 * 60 * 1000;

class MemoryStore implements AgySettingsStore {
  readonly values = new Map<string, unknown>();

  async get<T>(key: string, defaultValue: T): Promise<T> {
    return this.values.has(key) ? (this.values.get(key) as T) : defaultValue;
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
}

/** Local plain-HTTP upstream. The injected fetchImpl rewrites https://UPSTREAM_HOST to it. */
const upstream = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/echo') {
      const body = new Uint8Array(await req.arrayBuffer());
      return new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
    }
    if (url.pathname === '/sse') {
      const encoder = new TextEncoder();
      const events = [
        'data: {"response":{"a":1}}\r\n\r\n',
        'data: {"response":{"a":2}}\r\n\r\n',
        'data: [DONE]\r\n\r\n',
      ];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events) controller.enqueue(encoder.encode(event));
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response('not found', { status: 404 });
  },
});

const rewriteToUpstream: UpstreamFetch = (url, init) =>
  fetch(url.replace(`https://${UPSTREAM_HOST}`, `http://127.0.0.1:${upstream.port}`), init);

const services: AgyProxyService[] = [];

afterEach(async () => {
  while (services.length > 0) await services.pop()?.stop();
});

const LOOPBACK_SETTINGS: AgyProxySettings = {
  ...AGY_PROXY_DEFAULT_SETTINGS,
  enabled: true,
  host: '127.0.0.1',
  port: 0,
};

function makeService(
  options: {
    beginRecording?: BeginRecording;
    clock?: () => number;
    fetchImpl?: UpstreamFetch;
    resolveHost?: HostResolver;
  } = {}
) {
  const store = new MemoryStore();
  const service = new AgyProxyService(store, options.beginRecording ?? (() => null), {
    fetchImpl: options.fetchImpl ?? rewriteToUpstream,
    clock: options.clock,
    resolveHost: options.resolveHost,
  });
  services.push(service);
  return { service, store };
}

async function startService(
  service: AgyProxyService,
  overrides: Partial<AgyProxySettings> = {}
): Promise<number> {
  await service.start({ ...LOOPBACK_SETTINGS, ...overrides });
  const port = service.port;
  if (port === null) throw new Error('proxy did not bind a port');
  return port;
}

/** Sends a request through the proxy as a real client would (CONNECT, then TLS verified against the CA). */
function proxiedFetch(
  port: number,
  ca: string,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  return fetch(url, { ...init, proxy: `http://127.0.0.1:${port}`, tls: { ca } });
}

/** Opens a CONNECT tunnel to the proxy and resolves with the raw socket once it is established. */
async function openTunnel(port: number, host: string, targetPort = 443): Promise<NetSocket> {
  const established = Promise.withResolvers<NetSocket>();
  const socket = netConnect(port, '127.0.0.1', () => {
    socket.write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\n\r\n`);
  });
  socket.once('error', established.reject);
  socket.once('data', (chunk) => {
    if (chunk.toString().startsWith('HTTP/1.1 200')) established.resolve(socket);
    else established.reject(new Error(`CONNECT failed: ${chunk}`));
  });
  return established.promise;
}

/** Returns the serial number of the leaf the proxy presents for `host`, verified against `ca`. */
async function leafSerial(port: number, ca: string, host: string): Promise<string> {
  const raw = await openTunnel(port, host);
  const tls = tlsConnect({ socket: raw, servername: host, ca, rejectUnauthorized: true });
  const handshake = Promise.withResolvers<void>();
  tls.once('secureConnect', () => handshake.resolve());
  tls.once('error', handshake.reject);
  await handshake.promise;
  const serial = new x509.X509Certificate(tls.getPeerCertificate(false).raw).serialNumber;
  tls.destroy();
  return serial;
}

describe('AgyProxyService listener', () => {
  test('rejects non-CONNECT requests with 405', async () => {
    const { service } = makeService();
    const port = await startService(service);
    const closed = Promise.withResolvers<string>();
    let data = '';
    const socket = netConnect(port, '127.0.0.1', () =>
      socket.write('GET http://x/ HTTP/1.1\r\nHost: x\r\n\r\n')
    );
    socket.on('data', (chunk) => (data += chunk.toString()));
    socket.on('close', () => closed.resolve(data));
    socket.on('error', closed.reject);
    expect((await closed.promise).startsWith('HTTP/1.1 405')).toBe(true);
  });

  test('start() rejects with a clear error when the port is taken', async () => {
    const blocker = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try {
      const { service } = makeService();
      await expect(service.start({ ...LOOPBACK_SETTINGS, port: blocker.port })).rejects.toThrow(
        /could not listen on 127\.0\.0\.1/
      );
      expect(service.isRunning()).toBe(false);
    } finally {
      blocker.stop(true);
    }
  });

  test('start() on a running service restarts it and stop() stops it', async () => {
    const { service } = makeService();
    await startService(service);
    const restarted = await startService(service);
    expect(restarted).toBeGreaterThan(0);
    expect(service.isRunning()).toBe(true);
    await service.stop();
    expect(service.isRunning()).toBe(false);
    expect(service.port).toBeNull();
  });
});

describe('AgyProxyService forwarding', () => {
  test('request and response bodies pass through byte-identical, and recording sees them', async () => {
    const requestBytes = new Uint8Array(300_000);
    for (let i = 0; i < requestBytes.length; i++) requestBytes[i] = (i * 31 + 7) & 0xff;

    const seen: ProxiedRequestInfo[] = [];
    const bodies: Uint8Array[] = [];
    const heads: number[] = [];
    const chunks: Uint8Array[] = [];
    let finished = 0;
    const beginRecording: BeginRecording = (info) => {
      seen.push(info);
      return {
        onRequestBody: (body) => bodies.push(body),
        onResponseHead: (status) => heads.push(status),
        onResponseChunk: (chunk) => chunks.push(chunk),
        finish: async () => {
          finished++;
        },
        fail: async () => {},
      };
    };
    const { service } = makeService({ beginRecording });
    const port = await startService(service);
    const ca = await service.getCaCertPem();

    const response = await proxiedFetch(port, ca, `https://${UPSTREAM_HOST}/echo?x=1`, {
      method: 'POST',
      body: requestBytes,
    });
    const echoed = new Uint8Array(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(Buffer.from(echoed).equals(Buffer.from(requestBytes))).toBe(true);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.host).toBe(UPSTREAM_HOST);
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.path).toBe('/echo?x=1');
    expect(seen[0]?.sourceIp).toBe('127.0.0.1');

    expect(bodies).toHaveLength(1);
    expect(Buffer.from(bodies[0] ?? []).equals(Buffer.from(requestBytes))).toBe(true);
    expect(heads).toEqual([200]);
    expect(Buffer.from(Buffer.concat(chunks)).equals(Buffer.from(requestBytes))).toBe(true);
    expect(finished).toBe(1);
  });

  test('SSE events stream through unchanged with their CRLF separators', async () => {
    const chunks: Uint8Array[] = [];
    const beginRecording: BeginRecording = () => ({
      onRequestBody: () => {},
      onResponseHead: () => {},
      onResponseChunk: (chunk) => chunks.push(chunk),
      finish: async () => {},
      fail: async () => {},
    });
    const { service } = makeService({ beginRecording });
    const port = await startService(service);
    const ca = await service.getCaCertPem();

    const response = await proxiedFetch(port, ca, `https://${UPSTREAM_HOST}/sse?alt=sse`);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const text = await response.text();

    expect(text).toBe(
      'data: {"response":{"a":1}}\r\n\r\ndata: {"response":{"a":2}}\r\n\r\ndata: [DONE]\r\n\r\n'
    );
    expect(Buffer.concat(chunks).toString()).toBe(text);
  });

  test('a throwing recording never breaks forwarding', async () => {
    const boom = () => {
      throw new Error('recorder bug');
    };
    const broken: RequestRecording = {
      onRequestBody: boom,
      onResponseHead: boom,
      onResponseChunk: boom,
      finish: async () => boom(),
      fail: async () => boom(),
    };
    const { service } = makeService({ beginRecording: () => broken });
    const port = await startService(service);
    const ca = await service.getCaCertPem();

    const response = await proxiedFetch(port, ca, `https://${UPSTREAM_HOST}/echo`, {
      method: 'POST',
      body: 'hello',
    });
    expect(await response.text()).toBe('hello');
  });

  test('a beginRecording that returns null forwards without recording', async () => {
    const { service } = makeService({ beginRecording: () => null });
    const port = await startService(service);
    const ca = await service.getCaCertPem();
    const response = await proxiedFetch(port, ca, `https://${UPSTREAM_HOST}/echo`, {
      method: 'POST',
      body: 'plain',
    });
    expect(await response.text()).toBe('plain');
  });

  test('upstream fetch failure returns 502 and records the error', async () => {
    const failures: string[] = [];
    const beginRecording: BeginRecording = () => ({
      onRequestBody: () => {},
      onResponseHead: () => {},
      onResponseChunk: () => {},
      finish: async () => {},
      fail: async (kind) => {
        failures.push(kind);
      },
    });
    const { service } = makeService({
      beginRecording,
      fetchImpl: () => Promise.reject(new Error('upstream down')),
    });
    const port = await startService(service);
    const ca = await service.getCaCertPem();
    const response = await proxiedFetch(port, ca, `https://${UPSTREAM_HOST}/echo`);
    expect(response.status).toBe(502);
    expect(failures).toEqual(['error']);
  });
});

describe('AgyProxyService certificates', () => {
  test('leaf is cached per host and renewed when within 7 days of expiry', async () => {
    let now = Date.now();
    const { service } = makeService({ clock: () => now });
    const port = await startService(service);
    const ca = await service.getCaCertPem();

    const first = await leafSerial(port, ca, UPSTREAM_HOST);
    expect(await leafSerial(port, ca, UPSTREAM_HOST)).toBe(first);

    // 25 days later the 30-day leaf has 5 days left, inside the renewal window.
    now += 25 * DAY_MS;
    expect(await leafSerial(port, ca, UPSTREAM_HOST)).not.toBe(first);

    const response = await proxiedFetch(port, ca, `https://${UPSTREAM_HOST}/echo`, {
      method: 'POST',
      body: 'after-renew',
    });
    expect(await response.text()).toBe('after-renew');
  });

  test('rotateCa replaces the CA and per-host servers', async () => {
    const { service, store } = makeService();
    const port = await startService(service);
    const oldCa = await service.getCaCertPem();
    await leafSerial(port, oldCa, UPSTREAM_HOST);

    const info = await service.rotateCa();
    const newCa = await service.getCaCertPem();
    expect(newCa).not.toBe(oldCa);
    expect(info.fingerprintSha256).toBe((await service.getCaInfo()).fingerprintSha256);
    expect(store.values.get(AGY_SETTING_KEYS.caCertPem)).toBe(newCa);

    expect((await leafSerial(port, newCa, UPSTREAM_HOST)).length).toBeGreaterThan(0);
    await expect(leafSerial(port, oldCa, UPSTREAM_HOST)).rejects.toThrow();
    expect((await loadOrCreateCa(store)).certPem).toBe(newCa);
  });
});

/** Sends a raw CONNECT and resolves with everything the proxy wrote before closing. */
function connectRaw(port: number, authority: string): Promise<string> {
  const closed = Promise.withResolvers<string>();
  let data = '';
  const socket = netConnect(port, '127.0.0.1', () =>
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
  );
  socket.on('data', (chunk) => (data += chunk.toString()));
  socket.on('close', () => closed.resolve(data));
  socket.on('error', closed.reject);
  return closed.promise;
}

describe('isAllowedConnectTarget', () => {
  test('allows Google API, user content and Cloud Run names on 443', () => {
    for (const host of [
      'googleapis.com',
      'cloudcode-pa.googleapis.com',
      'lh3.googleusercontent.com',
      'svc-abc.a.run.app',
    ]) {
      expect(isAllowedConnectTarget(host, 443)).toBe(true);
    }
  });

  test('rejects look-alike, apex-only and non-443 targets', () => {
    for (const host of [
      'evilgoogleapis.com',
      'googleapis.com.evil.example',
      'notgoogleusercontent.com',
      'googleusercontent.com',
      'run.app',
      'notrun.app',
      'upstream.test',
      '127.0.0.1',
    ]) {
      expect(isAllowedConnectTarget(host, 443)).toBe(false);
    }
    expect(isAllowedConnectTarget('cloudcode-pa.googleapis.com', 80)).toBe(false);
    expect(isAllowedConnectTarget('cloudcode-pa.googleapis.com', 8443)).toBe(false);
  });
});

describe('AgyProxyService CONNECT allowlist', () => {
  test('disallowed CONNECT targets get 403 and the connection closes', async () => {
    const { service } = makeService();
    const port = await startService(service);
    expect(await connectRaw(port, 'evil.example:443')).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(await connectRaw(port, `${UPSTREAM_HOST}:8443`)).toMatch(
      /^HTTP\/1\.1 403 Forbidden\r\n/
    );
  });
});

describe('AgyProxyService pass-through', () => {
  /** Port the tests relay to; the spy below redirects it to the echo server. */
  const RELAY_PORT = 9443;
  /** Destination addresses the service tried to open on RELAY_PORT, in order. */
  const relayed: string[] = [];
  /** Plain TCP echo server standing in for every relayed destination. */
  const echo = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket, chunk) {
        socket.write(chunk);
      },
    },
  });
  const dnsRecords: Record<string, string[]> = {
    'tools.lan.test': ['10.0.0.5'],
    'mixed.test': ['169.254.169.254', '10.0.0.6'],
    'rebind.test': ['169.254.169.254'],
  };
  const resolveHost: HostResolver = async (host) => dnsRecords[host] ?? [];
  const allowLoopback = { passthroughEnabled: true, passthroughAllowedClients: ['127.0.0.1'] };

  beforeEach(() => {
    relayed.length = 0;
    const realConnect = Bun.connect.bind(Bun);
    spyOn(Bun, 'connect').mockImplementation(((options: { hostname: string; port: number }) => {
      if (options.port !== RELAY_PORT) return realConnect(options as never);
      relayed.push(options.hostname);
      return realConnect({ ...options, hostname: '127.0.0.1', port: echo.port } as never);
    }) as unknown as typeof Bun.connect);
  });

  afterAll(() => {
    echo.stop(true);
  });

  async function echoThrough(raw: NetSocket): Promise<string> {
    const echoed = Promise.withResolvers<string>();
    raw.once('data', (chunk) => echoed.resolve(chunk.toString()));
    raw.write('ping');
    return echoed.promise;
  }

  test('relays an allowed client to loopback and private-range targets as opaque TCP', async () => {
    const { service } = makeService();
    const port = await startService(service, allowLoopback);

    const targets = [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.9',
      '192.168.1.50',
      '100.64.0.1',
      '[fd00::1]',
    ];
    for (const target of targets) {
      const raw = await openTunnel(port, target, RELAY_PORT);
      expect(await echoThrough(raw)).toBe('ping');
      raw.destroy();
    }

    expect(relayed).toEqual([
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.9',
      '192.168.1.50',
      '100.64.0.1',
      'fd00::1',
    ]);
  });

  test('relays on any destination port, not only 443', async () => {
    const { service } = makeService();
    const port = await startService(service, allowLoopback);

    const raw = await openTunnel(port, '127.0.0.1', echo.port);

    expect(await echoThrough(raw)).toBe('ping');
    expect(relayed).toEqual([]);
    raw.destroy();
  });

  test('connects to the validated address, never the name, and drops blocked addresses', async () => {
    const { service } = makeService({ resolveHost });
    const port = await startService(service, allowLoopback);

    (await openTunnel(port, 'tools.lan.test', RELAY_PORT)).destroy();
    (await openTunnel(port, 'mixed.test', RELAY_PORT)).destroy();
    expect(await connectRaw(port, `rebind.test:${RELAY_PORT}`)).toMatch(
      /^HTTP\/1\.1 403 Forbidden\r\n/
    );

    expect(relayed).toEqual(['10.0.0.5', '10.0.0.6']);
  });

  test.each([
    '169.254.169.254',
    '[fe80::1]',
    '[::ffff:169.254.169.254]',
    '[::ffff:a9fe:a9fe]',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
  ])('refuses link-local, unspecified, multicast and reserved target %s', async (target) => {
    const { service } = makeService();
    const port = await startService(service, allowLoopback);

    expect(await connectRaw(port, `${target}:${RELAY_PORT}`)).toMatch(
      /^HTTP\/1\.1 403 Forbidden\r\n/
    );
    expect(relayed).toEqual([]);
  });

  test.each([
    ['pass-through is off', { passthroughAllowedClients: ['127.0.0.1'] }, `10.1.2.3:${RELAY_PORT}`],
    [
      'the client is not in the allowed list',
      { passthroughEnabled: true, passthroughAllowedClients: ['192.168.9.0/24'] },
      `10.1.2.3:${RELAY_PORT}`,
    ],
  ])('refuses a relay when %s', async (_reason, settings, authority) => {
    const { service } = makeService();
    const port = await startService(service, settings);

    expect(await connectRaw(port, authority)).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(relayed).toEqual([]);
  });

  test('Google hosts stay intercepted and recorded while pass-through is on', async () => {
    const { service } = makeService();
    const port = await startService(service, allowLoopback);
    const ca = await service.getCaCertPem();

    const response = await proxiedFetch(port, ca, `https://${UPSTREAM_HOST}/echo`, {
      method: 'POST',
      body: 'intercepted',
    });

    expect(await response.text()).toBe('intercepted');
    expect(relayed).toEqual([]);
  });

  test('configure() closes open relays whose client lost access, and refuses new ones', async () => {
    const { service } = makeService();
    const port = await startService(service, allowLoopback);
    const raw = await openTunnel(port, '10.1.2.3', RELAY_PORT);
    raw.on('error', () => {});
    const closed = Promise.withResolvers<void>();
    raw.once('close', () => closed.resolve());

    service.configure({ ...LOOPBACK_SETTINGS, passthroughAllowedClients: ['127.0.0.1'] });
    await closed.promise;

    expect(await connectRaw(port, `10.1.2.3:${RELAY_PORT}`)).toMatch(
      /^HTTP\/1\.1 403 Forbidden\r\n/
    );
  });
});

describe('AgyProxyService teardown and lifecycle', () => {
  test('when the host server drops, the client socket is ended too', async () => {
    const { service } = makeService();
    const port = await startService(service);
    const raw = await openTunnel(port, UPSTREAM_HOST);
    raw.on('error', () => {});
    const ended = Promise.withResolvers<void>();
    raw.once('end', () => ended.resolve());
    raw.once('close', () => ended.resolve());
    await service.rotateCa();
    await ended.promise;
  });

  test('start() keeps the bind error code when the port is taken', async () => {
    const blocker = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try {
      const { service } = makeService();
      await expect(
        service.start({ ...LOOPBACK_SETTINGS, port: blocker.port })
      ).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      blocker.stop(true);
    }
  });

  test('a failed CA load is not memoized; the next call retries', async () => {
    class FlakyStore extends MemoryStore {
      failures = 1;
      override async get<T>(key: string, defaultValue: T): Promise<T> {
        if (this.failures > 0) {
          this.failures--;
          throw new Error('store unavailable');
        }
        return super.get(key, defaultValue);
      }
    }
    const service = new AgyProxyService(new FlakyStore(), () => null, {
      fetchImpl: rewriteToUpstream,
    });
    services.push(service);
    await expect(service.getCaCertPem()).rejects.toThrow('store unavailable');
    expect(await service.getCaCertPem()).toContain('BEGIN CERTIFICATE');
  });
});
