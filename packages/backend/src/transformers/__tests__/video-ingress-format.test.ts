import { describe, expect, it } from 'bun:test';

import type { VideoJobRecord, VideoJobStatus } from '../../types/video';
import { formatVideoDeleted, formatVideoJob, formatVideoJobList } from '../videos/ingress';

const BASE = 'https://plexus.test';
const CREATED = Date.UTC(2026, 11, 8, 12, 0, 0);

function job(overrides: Partial<VideoJobRecord> = {}): VideoJobRecord {
  return {
    id: 'video_1',
    requestId: 'req_1',
    apiKey: null,
    attribution: null,
    dialect: 'openai',
    incomingAlias: 'sora-2',
    provider: 'p',
    targetModel: 'upstream-model',
    targetApiType: 'openai-videos',
    canonicalModel: null,
    upstreamJobId: 'up_1',
    upstreamPollUrl: null,
    status: 'queued',
    progress: null,
    outputCount: null,
    error: null,
    prompt: 'a fox',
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
    createdAt: CREATED,
    updatedAt: CREATED,
    completedAt: null,
    expiresAt: null,
    nextPollAt: null,
    pollFailures: 0,
    contentDeletedAt: null,
    ...overrides,
  };
}

const openrouter = (overrides: Partial<VideoJobRecord> = {}) =>
  job({ dialect: 'openrouter', incomingAlias: 'veo', ...overrides });

describe('formatVideoJob: openrouter dialect', () => {
  it('shows a queued job as pending with only id, polling_url and status', () => {
    expect(formatVideoJob(openrouter(), BASE)).toEqual({
      id: 'video_1',
      polling_url: 'https://plexus.test/v1/videos/video_1',
      status: 'pending',
    });
  });

  it('maps in_progress through unchanged', () => {
    expect(formatVideoJob(openrouter({ status: 'in_progress' }), BASE).status).toBe('in_progress');
  });

  it('maps expired to failed with an expired error', () => {
    const out = formatVideoJob(openrouter({ status: 'expired' }), BASE);
    expect(out.status).toBe('failed');
    expect(out.error).toEqual({ code: 'expired', message: 'Video job expired before completion' });
  });

  it('keeps cancelled as cancelled', () => {
    expect(formatVideoJob(openrouter({ status: 'cancelled' }), BASE).status).toBe('cancelled');
  });

  it('includes unsigned_urls, usage and expires_at once completed and costed', () => {
    const out = formatVideoJob(
      openrouter({
        status: 'completed',
        outputCount: 2,
        cost: 0.5,
        expiresAt: Date.UTC(2026, 11, 9, 0, 0, 0),
      }),
      BASE
    );
    expect(out).toEqual({
      id: 'video_1',
      polling_url: 'https://plexus.test/v1/videos/video_1',
      status: 'completed',
      unsigned_urls: [
        'https://plexus.test/v1/videos/video_1/content?index=0',
        'https://plexus.test/v1/videos/video_1/content?index=1',
      ],
      usage: { cost: 0.5 },
      expires_at: 1796774400,
    });
  });

  it('omits unsigned_urls for a completed job with no outputs', () => {
    const out = formatVideoJob(openrouter({ status: 'completed', outputCount: 0 }), BASE);
    expect(out).not.toHaveProperty('unsigned_urls');
  });

  it('includes the error on failure', () => {
    const out = formatVideoJob(
      openrouter({ status: 'failed', error: { code: 'moderation', message: 'blocked' } }),
      BASE
    );
    expect(out.error).toEqual({ code: 'moderation', message: 'blocked' });
    expect(out).not.toHaveProperty('unsigned_urls');
  });
});

describe('formatVideoJob: openai dialect', () => {
  it('formats a queued Sora video object without optional extras', () => {
    expect(formatVideoJob(job(), BASE)).toEqual({
      id: 'video_1',
      object: 'video',
      model: 'sora-2',
      status: 'queued',
      progress: 0,
      created_at: Math.floor(CREATED / 1000),
      completed_at: null,
      expires_at: null,
      seconds: null,
      size: null,
      prompt: 'a fox',
      error: null,
    });
  });

  it('maps queued and in_progress statuses and reports progress', () => {
    expect(formatVideoJob(job({ status: 'in_progress', progress: 40 }), BASE)).toMatchObject({
      status: 'in_progress',
      progress: 40,
    });
  });

  it('maps expired to failed with error code expired', () => {
    const out = formatVideoJob(job({ status: 'expired' }), BASE);
    expect(out.status).toBe('failed');
    expect(out.error).toEqual({ code: 'expired', message: 'Video job expired before completion' });
  });

  it('keeps cancelled as cancelled', () => {
    expect(formatVideoJob(job({ status: 'cancelled' }), BASE).status).toBe('cancelled');
  });

  it('includes Wokey extras and content_url once completed', () => {
    const out = formatVideoJob(
      job({
        status: 'completed',
        progress: 100,
        outputCount: 1,
        cost: 0.25,
        durationSeconds: 5,
        aspectRatio: '16:9',
        resolution: '720p',
        size: '1280x720',
        completedAt: CREATED + 60_000,
        expiresAt: CREATED + 3_600_000,
      }),
      BASE
    );
    expect(out).toMatchObject({
      status: 'completed',
      progress: 100,
      seconds: '5',
      size: '1280x720',
      completed_at: Math.floor((CREATED + 60_000) / 1000),
      expires_at: Math.floor((CREATED + 3_600_000) / 1000),
      price_usd: 0.25,
      duration_seconds: 5,
      ratio: '16:9',
      video_resolution: '720p',
      content_url: 'https://plexus.test/v1/videos/video_1/content?index=0',
      error: null,
    });
  });

  it('omits content_url and price_usd when not relevant', () => {
    const out = formatVideoJob(job({ status: 'in_progress', outputCount: 1 }), BASE);
    expect(out).not.toHaveProperty('content_url');
    expect(out).not.toHaveProperty('price_usd');
  });

  it('reports a failed job error with its code', () => {
    const out = formatVideoJob(
      job({ status: 'failed', error: { code: 'bad_input', message: 'no' } }),
      BASE
    );
    expect(out.error).toEqual({ code: 'bad_input', message: 'no' });
  });

  it('never uses openrouter shape for openai jobs', () => {
    const out = formatVideoJob(job({ status: 'completed', outputCount: 1 }), BASE);
    expect(out).not.toHaveProperty('polling_url');
    expect(out).not.toHaveProperty('unsigned_urls');
  });
});

describe('formatVideoJobList', () => {
  it('wraps items in the OpenAI list envelope, formatting each in the openai dialect', () => {
    const jobs = [
      job({ id: 'video_a', dialect: 'openrouter', status: 'queued' }),
      job({ id: 'video_b', status: 'completed', outputCount: 1 }),
    ];
    const out = formatVideoJobList(jobs, BASE, true);
    expect(out).toMatchObject({
      object: 'list',
      first_id: 'video_a',
      last_id: 'video_b',
      has_more: true,
    });
    const data = out.data as Array<Record<string, unknown>>;
    expect(data.map((item) => item.object)).toEqual(['video', 'video']);
    expect(data[0]).not.toHaveProperty('polling_url');
    expect(data[1]?.content_url).toBe('https://plexus.test/v1/videos/video_b/content?index=0');
  });

  it('returns null cursors for an empty page', () => {
    expect(formatVideoJobList([], BASE, false)).toEqual({
      object: 'list',
      data: [],
      first_id: null,
      last_id: null,
      has_more: false,
    });
  });
});

describe('formatVideoDeleted', () => {
  it.each<VideoJobStatus>(['completed'])('returns the deleted envelope for a %s job', (status) => {
    expect(formatVideoDeleted(job({ status }))).toEqual({
      id: 'video_1',
      object: 'video.deleted',
      deleted: true,
    });
  });
});
