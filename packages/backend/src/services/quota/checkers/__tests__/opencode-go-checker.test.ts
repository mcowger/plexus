import { beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';

import { createMeterContext, isCheckerRegistered } from '../../checker-registry';
import checkerDef from '../opencode-go-checker';

const makeCtx = (opts: Record<string, unknown> = {}) =>
  createMeterContext('opencode-go-test', 'opencode-go', {
    apiKey: 'test-api-key',
    ...opts,
  });

const usageResponse = (overrides: Record<string, unknown> = {}) => ({
  usage: {
    rolling: {
      status: 'ok',
      percent: 30,
      resetsAt: '2026-11-21T15:00:00.000Z',
    },
    weekly: {
      status: 'ok',
      percent: 40,
      resetsAt: '2026-11-23T00:00:00.000Z',
    },
    monthly: {
      status: 'rate-limited',
      percent: 100,
      resetsAt: '2026-12-01T00:00:00.000Z',
    },
    ...overrides,
  },
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('opencode-go checker', () => {
  const setFetchMock = (impl: (...args: unknown[]) => Promise<Response>): void => {
    spyOn(globalThis, 'fetch').mockImplementation(mock(impl) as unknown as typeof fetch);
  };

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('is registered under opencode-go', () => {
    expect(isCheckerRegistered('opencode-go')).toBe(true);
  });

  it('queries the default usage endpoint with Bearer auth', async () => {
    let capturedUrl: string | undefined;
    let capturedAuth: string | undefined;
    let capturedAccept: string | undefined;

    setFetchMock(async (input: unknown, init: unknown) => {
      capturedUrl = String(input);
      const headers = new Headers((init as RequestInit | undefined)?.headers);
      capturedAuth = headers.get('Authorization') ?? undefined;
      capturedAccept = headers.get('Accept') ?? undefined;
      return jsonResponse(usageResponse());
    });

    await checkerDef.check(makeCtx({ apiKey: 'my-api-key' }));

    expect(capturedUrl).toBe('https://opencode.ai/inference/go/v1/usage');
    expect(capturedAuth).toBe('Bearer my-api-key');
    expect(capturedAccept).toBe('application/json');
  });

  it('maps rolling, weekly, and monthly usage to allowance meters', async () => {
    setFetchMock(async () => jsonResponse(usageResponse()));

    const meters = await checkerDef.check(makeCtx());

    expect(meters).toHaveLength(3);
    expect(meters.map((m) => m.key)).toEqual(['rolling_5h', 'weekly', 'monthly']);

    expect(meters[0]).toMatchObject({
      label: 'Rolling 5h quota',
      kind: 'allowance',
      unit: 'percentage',
      used: 30,
      remaining: 70,
      periodValue: 5,
      periodUnit: 'hour',
      periodCycle: 'rolling',
      resetsAt: '2026-11-21T15:00:00.000Z',
    });
    expect(meters[1]).toMatchObject({
      label: 'Weekly',
      used: 40,
      remaining: 60,
      periodValue: 7,
      periodUnit: 'day',
      resetsAt: '2026-11-23T00:00:00.000Z',
    });
    expect(meters[2]).toMatchObject({
      label: 'Monthly quota',
      used: 100,
      remaining: 0,
      status: 'exhausted',
      periodValue: 1,
      periodUnit: 'month',
      resetsAt: '2026-12-01T00:00:00.000Z',
    });
  });

  it('uses a custom endpoint when configured', async () => {
    let capturedUrl: string | undefined;

    setFetchMock(async (input: unknown) => {
      capturedUrl = String(input);
      return jsonResponse(usageResponse());
    });

    await checkerDef.check(makeCtx({ endpoint: 'https://custom.example.com/usage' }));

    expect(capturedUrl).toBe('https://custom.example.com/usage');
  });

  it('throws an actionable error when the API key is missing', async () => {
    await expect(
      checkerDef.check(createMeterContext('opencode-go-test', 'opencode-go', {}))
    ).rejects.toThrow('OpenCode Go requires an API key');
  });

  it('throws on a non-OK response', async () => {
    setFetchMock(
      async () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' },
          }),
          { status: 403, statusText: 'Forbidden' }
        )
    );

    await expect(checkerDef.check(makeCtx())).rejects.toThrow(
      'OpenCode Go usage error 403: Forbidden'
    );
  });

  it('rejects a malformed usage response', async () => {
    setFetchMock(async () => jsonResponse({ usage: { rolling: { percent: 'bad' } } }));

    await expect(checkerDef.check(makeCtx())).rejects.toThrow();
  });
});
