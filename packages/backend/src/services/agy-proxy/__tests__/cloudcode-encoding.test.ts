import { describe, expect, it } from 'bun:test';

import { decodeContentEncoding, formatWireBody, unwrapUnaryCloudCodeResponse } from '../cloudcode';

const unary = {
  response: {
    candidates: [{ content: { role: 'model', parts: [{ text: 'PONG' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
    modelVersion: 'gemini-4-hydrogen',
  },
  traceId: 'abc',
};
const plain = new TextEncoder().encode(JSON.stringify(unary));

describe('decodeContentEncoding', () => {
  it('decodes a gzipped unary Cloud Code response so it can be parsed', () => {
    const gz = Bun.gzipSync(plain);
    const decoded = decodeContentEncoding(gz, 'gzip');
    expect(decoded).not.toBeNull();
    const inner = unwrapUnaryCloudCodeResponse(decoded as Uint8Array);
    expect(inner?.modelVersion).toBe('gemini-4-hydrogen');
  });

  it('decodes zstd', () => {
    expect(decodeContentEncoding(Bun.zstdCompressSync(plain), 'zstd')).toEqual(plain);
  });

  it('passes identity and absent encodings through untouched', () => {
    expect(decodeContentEncoding(plain, null)).toBe(plain);
    expect(decodeContentEncoding(plain, 'identity')).toBe(plain);
  });

  it('returns null for unknown encodings and corrupt data', () => {
    expect(decodeContentEncoding(plain, 'br')).toBeNull();
    expect(decodeContentEncoding(plain, 'gzip')).toBeNull();
  });
});

describe('formatWireBody', () => {
  it('stores plain bodies as text', () => {
    expect(formatWireBody(plain, null)).toBe(JSON.stringify(unary));
  });

  it('stores compressed bodies as exact base64 bytes', () => {
    const gz = Bun.gzipSync(plain);
    const stored = formatWireBody(gz, 'gzip');
    expect(stored).toEqual({
      encoding: 'base64',
      data: Buffer.from(gz).toString('base64'),
      byteLength: gz.byteLength,
      contentEncoding: 'gzip',
    });
  });
});
