import { getVideoSettings } from '../../config';
import {
  isTerminalVideoStatus,
  type UnifiedVideoJobUpdate,
  type VideoJobRecord,
} from '../../types/video';
import { logger } from '../../utils/logger';
import { VideoGenerationTransformerFactory } from '../dispatch/video-transformer-factory';
import type { UsageStorageService } from '../observability/usage-storage';
import type { QuotaEnforcer } from '../quota/quota-enforcer';
import { finalizeVideoJob } from './video-job-finalize';
import type { VideoJobStorageService } from './video-job-storage';
import { fetchVideoUpstream } from './video-upstream';

const TICK_MS = 2_000;
const BATCH_SIZE = 20;
const MAX_CONCURRENT = 4;
const MAX_BACKOFF_EXPONENT = 5;
const POLL_TIMEOUT_MS = 30_000;

export interface VideoJobPollerDeps {
  videoJobs: VideoJobStorageService;
  usageStorage: UsageStorageService;
  quotaEnforcer?: QuotaEnforcer;
}

/** Polls upstream status for non-terminal video jobs and finalizes them when they finish. */
export class VideoJobPoller {
  private timer: Timer | null = null;
  private ticking: Promise<void> | null = null;
  private stopping = false;
  private readonly inFlight = new Map<string, Promise<void>>();
  private stopSignal = new AbortController();

  constructor(private readonly deps: VideoJobPollerDeps) {}

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.stopSignal = new AbortController();
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = this.tick()
        .catch((err) => {
          logger.error('Video job poll tick failed:', err);
        })
        .finally(() => {
          this.ticking = null;
        });
    }, TICK_MS);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopSignal.abort();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.ticking;
    await Promise.allSettled([...this.inFlight.values()]);
  }

  /** One poll pass over due jobs; resolves once the polls it started have settled. */
  async tick(): Promise<void> {
    const due = await this.deps.videoJobs.listDue(Date.now(), BATCH_SIZE);
    const started: Promise<void>[] = [];
    for (const job of due) {
      if (this.stopping) break;
      if (this.inFlight.has(job.id)) continue;
      if (this.inFlight.size >= MAX_CONCURRENT) break;
      const poll = this.pollJob(job)
        .catch((err) => {
          logger.error(`Video job ${job.id} poll failed:`, err);
        })
        .finally(() => this.inFlight.delete(job.id));
      this.inFlight.set(job.id, poll);
      started.push(poll);
    }
    await Promise.all(started);
  }

  private async pollJob(job: VideoJobRecord): Promise<void> {
    const now = Date.now();
    const { pollIntervalSeconds, maxJobMinutes } = getVideoSettings();
    const intervalMs = pollIntervalSeconds * 1000;

    if (now - job.createdAt > maxJobMinutes * 60_000) {
      await finalizeVideoJob(this.deps, job, {
        status: 'expired',
        error: {
          code: 'expired',
          message: `Video job exceeded ${maxJobMinutes} minutes`,
        },
      });
      return;
    }

    let pending: Promise<Response>;
    try {
      const transformer = VideoGenerationTransformerFactory.getTransformer(job.targetApiType);
      // Sync throws mean the provider or its video URL is gone; network failures reject below.
      pending = fetchVideoUpstream(
        { provider: job.provider, model: job.targetModel, targetApiType: job.targetApiType },
        transformer.buildStatusRequest({
          upstreamJobId: job.upstreamJobId,
          upstreamPollUrl: job.upstreamPollUrl,
          outputCount: job.outputCount,
        }),
        { signal: AbortSignal.any([AbortSignal.timeout(POLL_TIMEOUT_MS), this.stopSignal.signal]) }
      );
    } catch (e) {
      await finalizeVideoJob(this.deps, job, {
        status: 'failed',
        error: { code: 'provider_unavailable', message: errorMessage(e) },
      });
      return;
    }

    let response: Response;
    try {
      response = await pending;
    } catch (e) {
      await this.backoff(job, now, intervalMs, e);
      return;
    }

    if (response.status === 404) {
      await finalizeVideoJob(this.deps, job, {
        status: 'failed',
        error: { code: 'not_found', message: `Upstream job ${job.upstreamJobId} not found` },
      });
      return;
    }
    if (!response.ok) {
      await this.backoff(job, now, intervalMs, `upstream status ${response.status}`);
      return;
    }

    let update: UnifiedVideoJobUpdate;
    try {
      const transformer = VideoGenerationTransformerFactory.getTransformer(job.targetApiType);
      update = transformer.parseStatusResponse(await response.json());
    } catch (e) {
      await this.backoff(job, now, intervalMs, e);
      return;
    }

    if (isTerminalVideoStatus(update.status)) {
      await finalizeVideoJob(this.deps, job, update);
      return;
    }

    await this.deps.videoJobs.updateActive(job.id, {
      status: update.status,
      progress: update.progress ?? job.progress,
      outputCount: update.outputCount ?? job.outputCount,
      cost: update.cost ?? job.cost,
      costSource: update.cost === undefined ? job.costSource : 'provider',
      expiresAt: update.expiresAt ?? job.expiresAt,
      pollFailures: 0,
      nextPollAt: Math.max(now + intervalMs, update.nextPollAt ?? 0),
    });
  }

  private async backoff(
    job: VideoJobRecord,
    now: number,
    intervalMs: number,
    cause: unknown
  ): Promise<void> {
    const pollFailures = job.pollFailures + 1;
    const delay = intervalMs * 2 ** Math.min(pollFailures, MAX_BACKOFF_EXPONENT);
    logger.warn(
      `Video job ${job.id} poll failed (${pollFailures}); retrying in ${delay}ms: ${errorMessage(cause)}`
    );
    await this.deps.videoJobs.update(job.id, {
      pollFailures,
      nextPollAt: now + delay,
    });
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
