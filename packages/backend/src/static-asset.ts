import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

import type { FastifyReply, FastifyRequest } from 'fastify';

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

type ContentEncoding = 'br' | 'gzip';

// Already-compressed formats gain nothing from re-compression; text formats do.
const COMPRESSIBLE_EXTENSIONS: Record<string, true> = {
  '.html': true,
  '.js': true,
  '.css': true,
  '.svg': true,
  '.webmanifest': true,
  '.json': true,
  '.txt': true,
  '.xml': true,
};

const MIN_COMPRESS_BYTES = 1024;

// Latest hash and compressed variants per asset, keyed by cacheKey and
// validated by fingerprint (size + mtime on disk, size for embedded blobs),
// so a dev-mode rebuild (same path, new bytes) never serves a stale variant
// and an unchanged asset never rehashes — including on 304 revalidations.
const compressedCache = new Map<
  string,
  { hash: string; fingerprint?: string; br?: Buffer; gzip?: Buffer }
>();

/** Pick br over gzip from Accept-Encoding, honoring q=0 and `*`. */
export function negotiateEncoding(header: string | string[] | undefined): ContentEncoding | null {
  if (!header) return null;
  const accepted = new Map<string, number>();
  for (const part of (Array.isArray(header) ? header.join(',') : header).split(',')) {
    const [name, ...params] = part
      .trim()
      .split(';')
      .map((p) => p.trim());
    if (!name) continue;
    const qParam = params.find((p) => p.startsWith('q='));
    const q = qParam ? Number.parseFloat(qParam.slice(2)) : 1;
    accepted.set(name.toLowerCase(), Number.isNaN(q) ? 0 : q);
  }
  const allows = (encoding: ContentEncoding) =>
    (accepted.get(encoding) ?? accepted.get('*') ?? 0) > 0;
  if (allows('br')) return 'br';
  if (allows('gzip')) return 'gzip';
  return null;
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  return value
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === '*' || candidate === etag);
}

function hashFor(cacheKey: string, raw: Buffer, fingerprint: string | undefined): string {
  const entry = compressedCache.get(cacheKey);
  if (fingerprint !== undefined && entry?.fingerprint === fingerprint) {
    return entry.hash;
  }
  const hash = createHash('sha256').update(raw).digest('hex');
  if (entry && entry.hash === hash) {
    entry.fingerprint = fingerprint;
  } else {
    compressedCache.set(cacheKey, { hash, fingerprint });
  }
  return hash;
}

async function compressedVariant(
  cacheKey: string,
  hash: string,
  raw: Buffer,
  encoding: ContentEncoding
): Promise<Buffer> {
  let entry = compressedCache.get(cacheKey);
  if (!entry || entry.hash !== hash) {
    entry = { hash, fingerprint: entry?.fingerprint };
    compressedCache.set(cacheKey, entry);
  }
  entry[encoding] ??=
    encoding === 'br'
      ? await brotliAsync(raw, {
          params: { [constants.BROTLI_PARAM_QUALITY]: 6 },
        })
      : await gzipAsync(raw, { level: 6 });
  return entry[encoding];
}

export interface ServeAssetOptions {
  /** Stable identity for the compression cache (file path or asset name). */
  cacheKey: string;
  mimeType: string;
  /**
   * `no-cache` assets carry an ETag and revalidate; `no-store` never caches;
   * `immutable` is for content-hashed chunks (name changes with bytes, so
   * the entry bundle's revalidation is sufficient — no per-chunk 304 RTTs).
   */
  cacheControl: 'no-store' | 'no-cache' | 'immutable';
  /**
   * Identifies the current bytes without hashing them (e.g. `size:mtime`
   * from `Bun.file`, or the blob size for embedded assets). When it matches
   * the cached entry, the memoized hash is reused instead of rehashing.
   */
  fingerprint?: string;
}

/**
 * Send a frontend asset with content-hash ETag revalidation (unless
 * no-store) and br/gzip compression for text assets. The caller supplies
 * fresh bytes each request, so dev rebuilds are picked up immediately;
 * only the compressed variants are cached, keyed by content hash.
 */
export async function serveAssetBytes(
  request: FastifyRequest,
  reply: FastifyReply,
  body: Buffer,
  ext: string,
  { cacheKey, mimeType, cacheControl, fingerprint }: ServeAssetOptions
) {
  const compressible = COMPRESSIBLE_EXTENSIONS[ext] === true && body.length >= MIN_COMPRESS_BYTES;
  if (compressible) reply.header('Vary', 'Accept-Encoding');
  reply.header(
    'Cache-Control',
    cacheControl === 'immutable' ? 'public, max-age=31536000, immutable' : cacheControl
  );

  let etag: string | undefined;
  let payload = body;
  let encoding: ContentEncoding | null = null;

  if (cacheControl === 'no-cache') {
    const hash = hashFor(cacheKey, body, fingerprint);
    encoding = compressible ? negotiateEncoding(request.headers['accept-encoding']) : null;
    etag = `"${encoding ? `${hash}-${encoding}` : hash}"`;
    reply.header('ETag', etag);
    if (etagMatches(request.headers['if-none-match'], etag)) {
      return reply.code(304).send();
    }
    if (encoding) {
      payload = await compressedVariant(cacheKey, hash, body, encoding);
    }
  } else {
    encoding = compressible ? negotiateEncoding(request.headers['accept-encoding']) : null;
    if (encoding) {
      const hash = hashFor(cacheKey, body, fingerprint);
      payload = await compressedVariant(cacheKey, hash, body, encoding);
    }
  }

  if (encoding) reply.header('Content-Encoding', encoding);
  reply.header('Content-Length', payload.length);
  return reply.type(mimeType).send(payload);
}
