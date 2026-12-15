import { describe, expect, it, jest } from 'bun:test';

import { advanceTimersByTimeAsync } from '../../../../test/test-utils';
import {
  MAX_PROVIDER_ERROR_BODY_BYTES,
  MAX_PROVIDER_ERROR_BODY_READ_MS,
  readProviderErrorBody,
} from '../error-body';

const encoder = new TextEncoder();

describe('readProviderErrorBody', () => {
  it('returns an ordinary small error body unchanged', async () => {
    const body = 'provider said no';
    const text = await readProviderErrorBody(new Response(body, { status: 502 }));
    expect(text).toBe(body);
  });

  it('handles a response with no body', async () => {
    expect(await readProviderErrorBody(new Response(null, { status: 500 }))).toBe('');
  });

  it('caps a large body at the byte limit and stops reading', async () => {
    const body = 'a'.repeat(MAX_PROVIDER_ERROR_BODY_BYTES + 1024);
    const text = await readProviderErrorBody(new Response(body, { status: 400 }));

    expect(text).toContain('[truncated after');
    expect(text.length).toBeLessThan(MAX_PROVIDER_ERROR_BODY_BYTES + 128);
    expect(text.startsWith('a'.repeat(MAX_PROVIDER_ERROR_BODY_BYTES))).toBe(true);
  });

  it('terminates a never-ending stream once the byte limit is reached', async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(1024).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });

    const text = await readProviderErrorBody(new Response(stream, { status: 500 }));
    await Promise.resolve();

    expect(text).toContain('[truncated after');
    expect(text.length).toBeLessThan(MAX_PROVIDER_ERROR_BODY_BYTES + 128);
    // Exactly enough reads to fill the cap (plus at most one buffered pull).
    expect(pulls).toBeLessThanOrEqual(MAX_PROVIDER_ERROR_BODY_BYTES / 1024 + 2);
    expect(cancelled).toBe(true);
  });

  it('propagates a body stream error before the read deadline', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('partial'));
        controller.error(new Error('connection reset'));
      },
    });

    await expect(readProviderErrorBody(new Response(stream, { status: 500 }))).rejects.toThrow(
      'connection reset'
    );
  });

  it('bounds a fast endless stream of empty chunks at the read deadline', async () => {
    jest.useFakeTimers();
    try {
      let cancelled = false;
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          controller.enqueue(new Uint8Array(0));
        },
        cancel() {
          cancelled = true;
        },
      });

      const pending = readProviderErrorBody(new Response(stream, { status: 500 }));
      await advanceTimersByTimeAsync(MAX_PROVIDER_ERROR_BODY_READ_MS + 25);
      const text = await pending;

      expect(text).toContain(`[truncated after ${MAX_PROVIDER_ERROR_BODY_READ_MS}ms read timeout]`);
      expect(pulls).toBeGreaterThan(0);
      expect(cancelled).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('observes a pending read and cancel rejection after the read deadline', async () => {
    jest.useFakeTimers();
    try {
      let rejectRead!: (error: Error) => void;
      let cancelled = false;
      const response = {
        body: {
          getReader: () => ({
            read: () => {
              const pending = Promise.withResolvers<ReadableStreamReadResult<Uint8Array>>();
              rejectRead = pending.reject;
              return pending.promise;
            },
            cancel: () => {
              cancelled = true;
              return Promise.reject(new Error('cancel rejected'));
            },
          }),
        },
        text: async () => '',
      } as unknown as Response;

      const pending = readProviderErrorBody(response);
      await advanceTimersByTimeAsync(MAX_PROVIDER_ERROR_BODY_READ_MS + 25);
      expect(await pending).toContain(
        `[truncated after ${MAX_PROVIDER_ERROR_BODY_READ_MS}ms read timeout]`
      );
      expect(cancelled).toBe(true);

      rejectRead(new Error('late connection reset'));
      await advanceTimersByTimeAsync(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns the partial body when a stalled stream hits the read deadline', async () => {
    jest.useFakeTimers();
    try {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('partial failure detail'));
        },
        pull() {
          return new Promise<void>(() => {});
        },
        cancel() {
          cancelled = true;
        },
      });

      const pending = readProviderErrorBody(new Response(stream, { status: 503 }));
      await advanceTimersByTimeAsync(MAX_PROVIDER_ERROR_BODY_READ_MS + 25);
      const text = await pending;

      expect(text).toContain('partial failure detail');
      expect(text).toContain(`[truncated after ${MAX_PROVIDER_ERROR_BODY_READ_MS}ms read timeout]`);
      expect(cancelled).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
