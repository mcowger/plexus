import { beforeEach, describe, expect, it, type Mock, mock } from 'bun:test';

import { getDatabase, getSchema } from '../../../db/client';
import type { VideoJobRecord } from '../../../types/video';
import type { UsageStorageService } from '../../observability/usage-storage';
import type { QuotaEnforcer } from '../../quota/quota-enforcer';
import { finalizeVideoJob } from '../video-job-finalize';
import { VideoJobStorageService } from '../video-job-storage';

const NOW = 2_000_000;

function job(overrides: Partial<VideoJobRecord> = {}): VideoJobRecord {
  const id = `video_${crypto.randomUUID()}`;
  return {
    id,
    requestId: `req_${id}`,
    apiKey: 'key-a',
    attribution: null,
    dialect: 'openai',
    incomingAlias: 'sora',
    provider: 'openai',
    targetModel: 'sora-2',
    targetApiType: 'openai-videos',
    canonicalModel: null,
    upstreamJobId: `upstream_${id}`,
    upstreamPollUrl: null,
    status: 'in_progress',
    progress: null,
    outputCount: null,
    error: null,
    prompt: 'a cat',
    durationSeconds: 10,
    resolution: null,
    aspectRatio: null,
    size: null,
    hasAudio: null,
    pricing: { source: 'per_second', amount: 0.1 },
    providerDiscount: null,
    usageSnapshot: null,
    cost: null,
    costSource: null,
    createdAt: NOW - 1000,
    updatedAt: NOW,
    completedAt: null,
    expiresAt: null,
    nextPollAt: NOW - 1,
    pollFailures: 0,
    contentDeletedAt: null,
    ...overrides,
  } as VideoJobRecord;
}

describe('finalizeVideoJob', () => {
  let storage: VideoJobStorageService;
  let usage: {
    saveRequest: Mock<(...args: unknown[]) => unknown>;
    saveError: Mock<(...args: unknown[]) => unknown>;
  };
  let quota: { recordUsage: Mock<(...args: unknown[]) => unknown> };
  const deps = () => ({
    videoJobs: storage,
    usageStorage: usage as unknown as UsageStorageService,
    quotaEnforcer: quota as unknown as QuotaEnforcer,
  });

  beforeEach(async () => {
    // The test DB is shared across files; start from an empty video_jobs table.
    await getDatabase().delete(getSchema().videoJobs);
    storage = new VideoJobStorageService();
    usage = { saveRequest: mock(), saveError: mock() };
    quota = { recordUsage: mock() };
  });

  it('claims the terminal transition once: a second claim returns null', async () => {
    const record = job();
    await storage.insert(record);

    const first = await storage.claimTerminal(record.id, { status: 'completed', nextPollAt: null });
    const second = await storage.claimTerminal(record.id, { status: 'failed', nextPollAt: null });

    expect(first?.status).toBe('completed');
    expect(second).toBeNull();
    expect((await storage.get(record.id))?.status).toBe('completed');
  });

  it('books usage and quota once when finalized twice with the same snapshot', async () => {
    const record = job();
    await storage.insert(record);

    await finalizeVideoJob(deps(), record, { status: 'completed', progress: 100 });
    await finalizeVideoJob(deps(), record, { status: 'completed', progress: 100 });

    expect(usage.saveRequest).toHaveBeenCalledTimes(1);
    expect(quota.recordUsage).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a job cancelled while a poll was in flight', async () => {
    const record = job();
    await storage.insert(record);
    await storage.claimTerminal(record.id, { status: 'cancelled', nextPollAt: null });

    await storage.updateActive(record.id, { status: 'in_progress', progress: 40 });

    const stored = await storage.get(record.id);
    expect(stored?.status).toBe('cancelled');
    expect(stored?.progress).toBeNull();
  });

  it('charges nothing and records no quota for a failed job', async () => {
    const record = job();
    await storage.insert(record);

    await finalizeVideoJob(deps(), record, {
      status: 'failed',
      error: { code: 'upstream_failed', message: 'boom' },
    });

    const stored = await storage.get(record.id);
    expect(stored?.cost).toBe(0);
    expect(quota.recordUsage).not.toHaveBeenCalled();
  });

  it('charges nothing and records no quota for a cancelled job', async () => {
    const record = job();
    await storage.insert(record);

    await finalizeVideoJob(deps(), record, { status: 'cancelled' });

    const stored = await storage.get(record.id);
    expect(stored?.cost).toBe(0);
    expect(quota.recordUsage).not.toHaveBeenCalled();
  });

  it('charges the per_second estimate for an expired job without a reported cost', async () => {
    const record = job();
    await storage.insert(record);

    await finalizeVideoJob(deps(), record, {
      status: 'expired',
      error: { code: 'expired', message: 'expired' },
    });

    const stored = await storage.get(record.id);
    expect(stored?.cost).toBeCloseTo(1);
    expect(quota.recordUsage).toHaveBeenCalledTimes(1);
  });

  it('keeps a cost reported earlier in the job when the final update carries none', async () => {
    const record = job({ cost: 0.42, costSource: 'provider_reported' });
    await storage.insert(record);

    await finalizeVideoJob(deps(), record, { status: 'completed', progress: 100 });

    const stored = await storage.get(record.id);
    expect(stored?.cost).toBeCloseTo(0.42);
  });
});
