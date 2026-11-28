import { beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';

import { createMeterContext, isCheckerRegistered } from '../../checker-registry';
import checkerDef from '../martllm-checker';

const makeCtx = () => createMeterContext('martllm-test', 'martllm', { apiKey: 'sk-test' });

describe('martllm checker', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('is registered under martllm', () => {
    expect(isCheckerRegistered('martllm')).toBe(true);
  });

  it('maps available_usd to a USD balance meter with bearer auth', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      mock(
        async () =>
          new Response(
            JSON.stringify({ balance_usd: 12.4, held_usd: 0.1, available_usd: 12.345678 }),
            {
              status: 200,
            }
          )
      ) as unknown as typeof fetch
    );

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(1);
    expect(meters[0]!.kind).toBe('balance');
    expect(meters[0]!.unit).toBe('usd');
    expect(meters[0]!.remaining).toBe(12.345678);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.martllm.com/v1/balance');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
  });

  it('throws on HTTP errors', async () => {
    spyOn(globalThis, 'fetch').mockImplementation(
      mock(
        async () => new Response('bad key', { status: 401, statusText: 'Unauthorized' })
      ) as unknown as typeof fetch
    );

    await expect(checkerDef.check(makeCtx())).rejects.toThrow('HTTP 401');
  });
});
