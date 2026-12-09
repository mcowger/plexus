import { describe, expect, it } from 'bun:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import Fastify from 'fastify';

import { serveAssetBytes } from '../static-asset';

const BODY = Buffer.from('plexus-asset-'.repeat(512));

function buildApp() {
  const app = Fastify();
  app.get('/asset.js', async (request, reply) =>
    serveAssetBytes(request, reply, Buffer.from(BODY), '.js', {
      cacheKey: 'test-asset',
      mimeType: 'application/javascript',
      cacheControl: 'no-cache',
    })
  );
  app.get('/page.html', async (request, reply) =>
    serveAssetBytes(request, reply, Buffer.from(BODY), '.html', {
      cacheKey: 'test-page',
      mimeType: 'text/html',
      cacheControl: 'no-store',
    })
  );
  app.get('/chunk.js', async (request, reply) =>
    serveAssetBytes(request, reply, Buffer.from(BODY), '.js', {
      cacheKey: 'test-chunk',
      mimeType: 'application/javascript',
      cacheControl: 'immutable',
    })
  );
  app.get('/asset-fp.js', async (request, reply) => {
    const marker = (request.headers['x-marker'] as string | undefined) ?? 'a';
    return serveAssetBytes(request, reply, Buffer.from(marker.repeat(4096)), '.js', {
      cacheKey: 'test-asset-fp',
      mimeType: 'application/javascript',
      cacheControl: 'no-cache',
      fingerprint: request.headers['x-fp'] as string | undefined,
    });
  });
  return app;
}

describe('serveAssetBytes', () => {
  it('gzip-compresses when only gzip is accepted', async () => {
    const response = await buildApp().inject({
      url: '/asset.js',
      headers: { 'accept-encoding': 'gzip' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-encoding']).toBe('gzip');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.headers['etag']).toBeDefined();
    expect(response.headers['vary']).toContain('Accept-Encoding');
    expect(response.rawPayload.length).toBeLessThan(BODY.length);
    expect(gunzipSync(response.rawPayload).equals(BODY)).toBe(true);
  });

  it('prefers brotli when both are accepted', async () => {
    const response = await buildApp().inject({
      url: '/asset.js',
      headers: { 'accept-encoding': 'gzip, deflate, br, zstd' },
    });

    expect(response.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(response.rawPayload).equals(BODY)).toBe(true);
  });

  it('serves identity when no encoding is accepted', async () => {
    const app = buildApp();
    const noHeader = await app.inject({ url: '/asset.js' });
    const refused = await app.inject({
      url: '/asset.js',
      headers: { 'accept-encoding': 'br;q=0, gzip;q=0' },
    });

    for (const response of [noHeader, refused]) {
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-encoding']).toBeUndefined();
      expect(response.rawPayload.equals(BODY)).toBe(true);
    }
  });

  it('answers 304 when If-None-Match matches the current variant', async () => {
    const app = buildApp();
    const first = await app.inject({
      url: '/asset.js',
      headers: { 'accept-encoding': 'gzip' },
    });
    const etag = first.headers['etag'] as string;

    const second = await app.inject({
      url: '/asset.js',
      headers: { 'accept-encoding': 'gzip', 'if-none-match': etag },
    });
    expect(second.statusCode).toBe(304);
    expect(second.rawPayload.length).toBe(0);

    const changed = await app.inject({
      url: '/asset.js',
      headers: { 'accept-encoding': 'gzip', 'if-none-match': '"stale"' },
    });
    expect(changed.statusCode).toBe(200);
  });

  it('never sends an ETag for no-store responses', async () => {
    const response = await buildApp().inject({
      url: '/page.html',
      headers: { 'accept-encoding': 'gzip', 'if-none-match': '*' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['etag']).toBeUndefined();
  });

  it('serves immutable chunks with long-lived caching and no ETag', async () => {
    const app = buildApp();
    const response = await app.inject({
      url: '/chunk.js',
      headers: { 'accept-encoding': 'gzip', 'if-none-match': '*' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(response.headers['etag']).toBeUndefined();
    expect(response.headers['content-encoding']).toBe('gzip');
  });
  it('memoizes the hash by fingerprint and rehashes when it changes', async () => {
    const app = buildApp();
    const first = await app.inject({
      url: '/asset-fp.js',
      headers: { 'x-fp': 'v1', 'x-marker': 'a' },
    });
    expect(first.statusCode).toBe(200);
    const etag = first.headers['etag'] as string;

    // Same fingerprint: the memoized hash is reused, so the old ETag still
    // revalidates even though the supplied bytes differ.
    const memoized = await app.inject({
      url: '/asset-fp.js',
      headers: { 'x-fp': 'v1', 'x-marker': 'b', 'if-none-match': etag },
    });
    expect(memoized.statusCode).toBe(304);

    // New fingerprint: bytes are rehashed and served fresh.
    const changed = await app.inject({
      url: '/asset-fp.js',
      headers: { 'x-fp': 'v2', 'x-marker': 'b' },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers['etag']).not.toBe(etag);
    expect(changed.rawPayload.equals(Buffer.from('b'.repeat(4096)))).toBe(true);
  });
});
