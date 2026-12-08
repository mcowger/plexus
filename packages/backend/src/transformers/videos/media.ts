import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

import { z } from 'zod';

import {
  type UnifiedVideoError,
  type UnifiedVideoInput,
  type VideoJobStatus,
  VideoRequestValidationError,
} from '../../types/video';

/** Shared helpers for video transformers: input loading, unsupported-field checks, upstream parsing. */

const MAX_VIDEO_INPUT_BYTES = 50 * 1024 * 1024;
const REMOTE_INPUT_TIMEOUT_MS = 30_000;

/** Host resolver for remote inputs; an object so tests can substitute it. */
export const videoInputDns = {
  lookup: (hostname: string): Promise<LookupAddress[]> =>
    lookup(hostname, { all: true, verbatim: true }),
};

export interface LoadedVideoInput {
  data: Buffer;
  mimeType: string;
  filename: string;
}

/** The public address a remote input is connected to. */
export interface PinnedAddress {
  address: string;
  family: number;
}

const BASE64_DATA_URL = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/s;

function parseBase64DataUrl(url: string): { mimeType: string; data: Buffer } | undefined {
  const match = BASE64_DATA_URL.exec(url);
  if (!match) return undefined;
  const payload = match[2]!;
  if (payload.length * 0.75 > MAX_VIDEO_INPUT_BYTES) throw inputTooLarge();
  const data = Buffer.from(payload, 'base64');
  if (data.length === 0) throw badInput('Video input data URL contains no bytes');
  return { mimeType: match[1]!.toLowerCase(), data };
}

export function rejectUnsupported(target: string, fields: ReadonlyArray<[string, unknown]>): void {
  for (const [name, value] of fields) {
    if (value !== undefined) throw badInput(`${name} is not supported by ${target}`);
  }
}

/**
 * Resolves an input to bytes. Data URLs decode locally; http(s) URLs are fetched
 * server-side after a private-address check, with redirects refused and a byte cap.
 */
export async function loadVideoInput(
  input: UnifiedVideoInput,
  signal?: AbortSignal
): Promise<LoadedVideoInput> {
  const source = input.source;
  const loaded =
    source.type === 'bytes'
      ? { data: source.data, mimeType: source.mimeType, filename: source.filename }
      : await loadUrlInput(source.url, signal);

  if (!loaded.mimeType.startsWith(`${input.kind}/`)) {
    throw badInput(`${input.role} input must be ${input.kind} media, got ${loaded.mimeType}`);
  }
  if (loaded.data.length > MAX_VIDEO_INPUT_BYTES) throw inputTooLarge();

  return {
    data: loaded.data,
    mimeType: loaded.mimeType,
    filename:
      loaded.filename ?? `${input.role}.${loaded.mimeType.split('/')[1]?.split('+')[0] || 'bin'}`,
  };
}

async function loadUrlInput(
  url: string,
  signal?: AbortSignal
): Promise<{ data: Buffer; mimeType: string; filename?: string }> {
  const inline = parseBase64DataUrl(url);
  if (inline) return inline;

  const target = parseRemoteUrl(url);
  const address = await resolvePublicAddress(target.hostname);
  return fetchPinnedInput(target, address, signal);
}

function parseRemoteUrl(url: string): URL {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw badInput('Video input URL is invalid');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw badInput('Video input URL must use http or https');
  }
  if (target.username || target.password) {
    throw badInput('Video input URL must not contain credentials');
  }
  return target;
}

/**
 * Resolves the host once and returns the address the download connects to. Every resolved
 * address must be public, and the connection is pinned to the returned one, so a DNS answer
 * that changes between this check and the request cannot redirect it to an internal host.
 */
async function resolvePublicAddress(hostname: string): Promise<PinnedAddress> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw badInput('Video input URL must not point to a private or loopback host');
  }
  if (isIP(host)) {
    if (isBlockedAddress(host)) {
      throw badInput('Video input URL must not point to a private or loopback host');
    }
    return { address: host, family: isIP(host) };
  }

  let addresses: LookupAddress[];
  try {
    addresses = await videoInputDns.lookup(host);
  } catch {
    throw badInput('Video input URL host could not be resolved');
  }
  if (addresses.some((entry) => isBlockedAddress(entry.address))) {
    throw badInput('Video input URL must not point to a private or loopback host');
  }
  return addresses[0]!;
}

function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family !== 6) return true;

  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isBlockedIpv4(mapped[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (mappedHex) {
    const high = parseInt(mappedHex[1]!, 16);
    const low = parseInt(mappedHex[2]!, 16);
    return isBlockedIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  // IPv4-compatible (::a.b.c.d) addresses can embed a private IPv4. URL and DNS normalization
  // rewrite the dotted form to hex (::7f00:1), so accept both.
  const compatible = /^::(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (compatible) return isBlockedIpv4(compatible[1]!);
  const compatibleHex = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (compatibleHex) {
    const high = parseInt(compatibleHex[1]!, 16);
    const low = parseInt(compatibleHex[2]!, 16);
    return isBlockedIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('64:ff9b:') || // NAT64 64:ff9b::/96 can embed a private IPv4
    /^2002:/.test(lower) || // 6to4
    /^2001:0*:/.test(lower) || // Teredo
    /^f[cd]/.test(lower) || // fc00::/7 unique local
    /^fe[89a-f]/.test(lower) || // fe80::/10 link-local and fec0::/10 site-local
    lower.startsWith('ff') // multicast
  );
}

function isBlockedIpv4(address: string): boolean {
  const [a, b, c] = address.split('.').map(Number) as [number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast and reserved
  );
}

/**
 * Downloads `url` over a connection to `address`, the address that passed the public check.
 * The hostname is used only for the Host header and TLS server name, so DNS is never consulted
 * again. Exported for tests; callers go through `loadVideoInput`.
 */
export async function fetchPinnedInput(
  url: URL,
  address: PinnedAddress,
  signal?: AbortSignal
): Promise<{ data: Buffer; mimeType: string }> {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(REMOTE_INPUT_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const options = {
    host: address.address,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    method: 'GET',
    headers: { Accept: 'image/*, video/*, audio/*', Host: url.host },
    servername: isIP(hostname) ? undefined : hostname,
    signal: requestSignal,
  };
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req =
        url.protocol === 'https:' ? httpsRequest(options, resolve) : httpRequest(options, resolve);
      req.on('error', reject);
      req.end();
    });
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      response.resume();
      throw badInput(`Video input URL returned HTTP ${status}`);
    }
    const data = await readCapped(response);
    const contentType = response.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
    return { data, mimeType: contentType || 'application/octet-stream' };
  } catch (error) {
    if (error instanceof VideoRequestValidationError) throw error;
    signal?.throwIfAborted();
    throw badInput('Video input URL could not be downloaded');
  }
}

async function readCapped(response: IncomingMessage): Promise<Buffer> {
  const declared = Number(response.headers['content-length']);
  if (declared > MAX_VIDEO_INPUT_BYTES) {
    response.resume();
    throw inputTooLarge();
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > MAX_VIDEO_INPUT_BYTES) throw inputTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function badInput(message: string): VideoRequestValidationError {
  return new VideoRequestValidationError(message, 400);
}

function inputTooLarge(): VideoRequestValidationError {
  return badInput(`Video input exceeds the ${MAX_VIDEO_INPUT_BYTES} byte limit`);
}

function upstreamInvalid(target: string, detail: string): VideoRequestValidationError {
  return new VideoRequestValidationError(`${target} returned an invalid response: ${detail}`, 502);
}

export function parseUpstream<T>(schema: z.ZodType<T>, json: unknown, target: string): T {
  const result = schema.safeParse(json);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw upstreamInvalid(target, detail);
  }
  return result.data;
}

export const upstreamErrorSchema = z
  .union([
    z.string(),
    z
      .object({
        code: z.union([z.string(), z.number()]).nullish(),
        message: z.string().nullish(),
      })
      .passthrough(),
  ])
  .nullish();

export function toUnifiedError(
  error: z.infer<typeof upstreamErrorSchema>
): UnifiedVideoError | undefined {
  if (error === null || error === undefined) return undefined;
  if (typeof error === 'string') return error ? { message: error } : undefined;
  const code = error.code === null || error.code === undefined ? undefined : String(error.code);
  return { code, message: error.message || code || 'Video generation failed' };
}

const JOB_STATUSES = [
  'queued',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
  'expired',
] as const satisfies readonly VideoJobStatus[];

/** Maps an upstream status that uses the Plexus status names 1:1; anything else is an invalid upstream response. */
export function identityJobStatus(status: string, target: string): VideoJobStatus {
  if (isJobStatus(status)) return status;
  throw upstreamInvalid(target, `unknown status "${status}"`);
}

function isJobStatus(status: string): status is VideoJobStatus {
  return (JOB_STATUSES as readonly string[]).includes(status);
}

/** Upstream-ready URL for an input: URLs pass through, uploaded bytes become data URLs. */
export function inputToUrl(input: UnifiedVideoInput): string {
  if (input.source.type === 'url') return input.source.url;
  const { data, mimeType } = input.source;
  if (!mimeType.startsWith(`${input.kind}/`)) {
    throw badInput(`${input.role} input must be ${input.kind} media, got ${mimeType}`);
  }
  if (data.length > MAX_VIDEO_INPUT_BYTES) throw inputTooLarge();
  return `data:${mimeType};base64,${data.toString('base64')}`;
}
