import { afterEach, describe, expect, it } from 'bun:test';

import type { VideoJobRecord } from '../../../types/video';
import { VideoJobStorageService } from '../video-job-storage';

const storage = new VideoJobStorageService();
const DAY_MS = 24 * 60 * 60 * 1000;

function job(overrides: Partial<VideoJobRecord> = {}): VideoJobRecord {
  const id = `video_${crypto.randomUUID()}`;

  return {
    id,
    requestId: `req_${id}`,
    apiKey: `key_${crypto.randomUUID()}`,
    attribution: null,
    dialect: 'openai',
    incomingAlias: 'sora',
    provider: 'openai',
    targetModel: 'sora-2',
    targetApiType: 'openai-videos',
    canonicalModel: null,
    upstreamJobId: `upstream_${id}`,
    upstreamPollUrl: null,
    status: 'queued',
    progress: null,
    outputCount: null,
    error: null,
    prompt: 'a cat',
    durationSeconds: null,
    resolution: null,
    aspectRatio: null,
    size: null,
    hasAudio: null,
    pricing: null,
    providerDiscount: null,
    usageSnapshot: null,
    cost: null,
    costSource: null,
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    completedAt: null,
    expiresAt: null,
    nextPollAt: null,
    pollFailures: 0,
    contentDeletedAt: null,
    ...overrides,
  };
}

afterEach(async () => {
  await storage.stopCleanupJob();
});

describe('VideoJobStorageService', () => {
  it('round-trips JSON and boolean fields through insert and get', async () => {
    const input = job({
      hasAudio: true,
      error: { code: 'rate_limited', message: 'slow down' } as VideoJobRecord['error'],
      pricing: { source: 'simple', input: 1, output: 2 },
      usageSnapshot: { requestId: 'req_x', provider: 'openai' },
      nextPollAt: 2_000_000,
      completedAt: 3_000_000,
    });
    await storage.insert(input);

    const loaded = await storage.get(input.id);
    expect(loaded).toEqual(input);
    expect(loaded?.hasAudio).toBe(true);
  });

  it('keeps false and null booleans distinct', async () => {
    const off = job({ hasAudio: false });
    const unknown = job({ hasAudio: null });
    await storage.insert(off);
    await storage.insert(unknown);

    expect((await storage.get(off.id))?.hasAudio).toBe(false);
    expect((await storage.get(unknown.id))?.hasAudio).toBeNull();
  });

  it('returns null for an unknown id', async () => {
    expect(await storage.get(`video_missing_${crypto.randomUUID()}`)).toBeNull();
  });

  it('update applies the patch and bumps updatedAt', async () => {
    const original = job({ updatedAt: 1_000_000, error: null });
    await storage.insert(original);

    await storage.update(original.id, {
      status: 'failed',
      error: { code: 'upstream', message: 'boom' } as VideoJobRecord['error'],
      pollFailures: 3,
    });

    const loaded = await storage.get(original.id);
    expect(loaded?.status).toBe('failed');
    expect(loaded?.pollFailures).toBe(3);
    expect(loaded?.error).toEqual({ code: 'upstream', message: 'boom' });
    expect(loaded?.prompt).toBe('a cat');
    expect(loaded?.updatedAt).toBeGreaterThan(1_000_000);
  });

  it('listByApiKey returns newest first and scopes to the key', async () => {
    const key = `key_${crypto.randomUUID()}`;
    const other = `key_${crypto.randomUUID()}`;
    const a = job({ apiKey: key, createdAt: 1_000 });
    const b = job({ apiKey: key, createdAt: 2_000 });
    const c = job({ apiKey: key, createdAt: 3_000 });
    const foreign = job({ apiKey: other, createdAt: 4_000 });
    for (const j of [a, b, c, foreign]) await storage.insert(j);

    const page = await storage.listByApiKey(key, { limit: 10 });
    expect(page.data.map((j) => j.id)).toEqual([c.id, b.id, a.id]);
    expect(page.hasMore).toBe(false);
  });

  it('listByApiKey pages forward with after and back with before', async () => {
    const key = `key_${crypto.randomUUID()}`;
    const oldest = job({ apiKey: key, createdAt: 1_000 });
    const second = job({ apiKey: key, createdAt: 2_000 });
    const third = job({ apiKey: key, createdAt: 3_000 });
    const fourth = job({ apiKey: key, createdAt: 4_000 });
    const newest = job({ apiKey: key, createdAt: 5_000 });
    for (const j of [oldest, second, third, fourth, newest]) await storage.insert(j);

    const first = await storage.listByApiKey(key, { limit: 2 });
    expect(first.data.map((j) => j.id)).toEqual([newest.id, fourth.id]);
    expect(first.hasMore).toBe(true);

    const next = await storage.listByApiKey(key, { limit: 2, after: first.data.at(-1)?.id });
    expect(next.data.map((j) => j.id)).toEqual([third.id, second.id]);
    expect(next.hasMore).toBe(true);

    const last = await storage.listByApiKey(key, { limit: 2, after: next.data.at(-1)?.id });
    expect(last.data.map((j) => j.id)).toEqual([oldest.id]);
    expect(last.hasMore).toBe(false);

    const backward = await storage.listByApiKey(key, { limit: 2, before: oldest.id });
    expect(backward.data.map((j) => j.id)).toEqual([third.id, second.id]);
    expect(backward.hasMore).toBe(true);
  });

  it('listByApiKey with a null key returns only jobs without a key', async () => {
    const anonymous = job({ apiKey: null, createdAt: 5_000_000 });
    const keyed = job({ apiKey: `key_${crypto.randomUUID()}`, createdAt: 5_000_001 });
    await storage.insert(anonymous);
    await storage.insert(keyed);

    const page = await storage.listByApiKey(null, { limit: 1000 });
    const seen = page.data.map((j) => j.id);
    expect(seen).toContain(anonymous.id);
    expect(seen).not.toContain(keyed.id);
    expect(page.data.every((j) => j.apiKey === null)).toBe(true);
  });

  it('listByApiKey yields nothing for an unknown cursor', async () => {
    const key = `key_${crypto.randomUUID()}`;
    await storage.insert(job({ apiKey: key }));

    const page = await storage.listByApiKey(key, { limit: 10, after: 'video_missing' });
    expect(page).toEqual({ data: [], hasMore: false });
  });

  it('listDue returns only non-terminal jobs whose poll time has arrived, oldest poll first', async () => {
    const now = 10_000_000;
    const due = job({ status: 'in_progress', nextPollAt: now - 5_000 });
    const dueLater = job({ status: 'queued', nextPollAt: now - 1_000 });
    const neverPolled = job({ status: 'queued', nextPollAt: null });
    const notYet = job({ status: 'in_progress', nextPollAt: now + 60_000 });
    const terminal = job({ status: 'completed', nextPollAt: now - 5_000 });
    for (const j of [due, dueLater, neverPolled, notYet, terminal]) await storage.insert(j);

    const mine = new Set([neverPolled.id, due.id, dueLater.id, notYet.id, terminal.id]);
    const result = (await storage.listDue(now, 10_000)).filter((j) => mine.has(j.id));
    expect(result.map((j) => j.id)).toEqual([neverPolled.id, due.id, dueLater.id]);
  });

  it('listDue honours the limit', async () => {
    const now = 20_000_000;
    const first = job({ status: 'queued', nextPollAt: now - 2_000 });
    const second = job({ status: 'queued', nextPollAt: now - 1_000 });
    await storage.insert(first);
    await storage.insert(second);

    const result = await storage.listDue(now, 1);
    expect(result).toHaveLength(1);
  });

  it('cleanup deletes only terminal jobs older than the TTL', async () => {
    const stale = job({ status: 'completed', updatedAt: Date.now() - 40 * DAY_MS });
    const staleActive = job({ status: 'in_progress', updatedAt: Date.now() - 40 * DAY_MS });
    const freshTerminal = job({ status: 'failed', updatedAt: Date.now() - 1 * DAY_MS });
    for (const j of [stale, staleActive, freshTerminal]) await storage.insert(j);

    storage.startCleanupJob(24, 30);
    await storage.stopCleanupJob();

    expect(await storage.get(stale.id)).toBeNull();
    expect(await storage.get(staleActive.id)).not.toBeNull();
    expect(await storage.get(freshTerminal.id)).not.toBeNull();
  });
});
