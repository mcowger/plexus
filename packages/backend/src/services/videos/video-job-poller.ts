import { getVideoSettings } from '../../config';
import {
  isTerminalVideoStatus,
  type UnifiedVideoJobUpdate,
  type VideoJobRecord,
  VideoRequestValidationError,
} from '../../types/video';
import { logger } from '../../utils/logger';
import { VideoGenerationTransformerFactory } from '../dispatch/video-transformer-factory';
import type { UsageStorageService } from '../observability/usage-storage';
import type { QuotaEnforcer } from '../quota/quota-enforcer';
import { finalizeVideoJob } from './video-job-finalize';
import type { VideoJobStorageService } from './video-job-storage';
import { cancelVideoUpstreamJob, fetchVideoUpstream } from './video-upstream';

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
  private stopSignal = new AbortController();

  constructor(private readonly deps: VideoJobPollerDeps) {}

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.stopSignal = new AbortController();
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = this.tick().finally(() => {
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
  }

  /**
   * One pass over the due jobs with up to `MAX_CONCURRENT` workers pulling from a shared queue,
   * so a slow upstream occupies one slot instead of stalling a whole chunk. Ticks never overlap
   * (the interval skips while one runs), so a job is never polled twice concurrently.
   */
  async tick(): Promise<void> {
    const due = await this.deps.videoJobs.listDue(Date.now(), BATCH_SIZE);
    let next = 0;
    const worker = async () => {
      while (!this.stopping && next < due.length) {
        await this.pollSafely(due[next++]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, due.length) }, worker));
  }

  private async pollSafely(job: VideoJobRecord): Promise<void> {
    try {
      await this.pollJob(job);
    } catch (err) {
      logger.error(`Video job ${job.id} poll failed:`, err);
    }
  }

  private async pollJob(job: VideoJobRecord): Promise<void> {
    const now = Date.now();
    const { pollIntervalSeconds, maxJobMinutes } = getVideoSettings();
    const intervalMs = pollIntervalSeconds * 1000;

    if (now - job.createdAt > maxJobMinutes * 60_000) {
      await this.expire(job, maxJobMinutes);
      return;
    }

    let pending: Promise<Response>;
    try {
      // Synchronous throws mean the provider is no longer usable; rejections come from the request.
      pending = this.sendStatusRequest(job);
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
      // A rejected poll URL (untrusted absolute URL) can never succeed, so retrying is pointless.
      if (e instanceof VideoRequestValidationError) {
        await finalizeVideoJob(this.deps, job, {
          status: 'failed',
          error: { code: e.routingContext.code, message: e.message },
        });
        return;
      }
      await this.backoff(job, now, intervalMs, e);
      return;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 404) {
        await finalizeVideoJob(this.deps, job, {
          status: 'failed',
          error: {
            code: 'not_found',
            message: `Upstream job ${job.upstreamJobId} not found`,
          },
        });
      } else {
        await this.backoff(job, now, intervalMs, `upstream status ${response.status}`);
      }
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

  private sendStatusRequest(job: VideoJobRecord): Promise<Response> {
    const transformer = VideoGenerationTransformerFactory.getTransformer(job.targetApiType);
    return fetchVideoUpstream(
      {
        provider: job.provider,
        model: job.targetModel,
        targetApiType: job.targetApiType,
      },
      transformer.buildStatusRequest({
        upstreamJobId: job.upstreamJobId,
        upstreamPollUrl: job.upstreamPollUrl,
        outputCount: job.outputCount,
      }),
      {
        signal: AbortSignal.any([AbortSignal.timeout(POLL_TIMEOUT_MS), this.stopSignal.signal]),
      }
    );
  }

  /**
   * The local deadline passed. Checks upstream once more so a job that finished during backoff
   * is finalized with its real outcome; otherwise cancels upstream (best effort) and expires it.
   */
  private async expire(job: VideoJobRecord, maxJobMinutes: number): Promise<void> {
    const last = await this.fetchStatus(job);
    if (last && isTerminalVideoStatus(last.status)) {
      await finalizeVideoJob(this.deps, job, last);
      return;
    }
    try {
      await cancelVideoUpstreamJob(
        {
          provider: job.provider,
          model: job.targetModel,
          targetApiType: job.targetApiType,
        },
        {
          upstreamJobId: job.upstreamJobId,
          upstreamPollUrl: job.upstreamPollUrl,
          outputCount: job.outputCount,
        }
      );
    } catch (e) {
      logger.warn(`Video job ${job.id} upstream cancel on expiry failed: ${errorMessage(e)}`);
    }
    await finalizeVideoJob(this.deps, job, {
      status: 'expired',
      error: {
        code: 'expired',
        message: `Video job exceeded ${maxJobMinutes} minutes`,
      },
    });
  }

  /** One status read for the expiry check; undefined when upstream cannot be read. */
  private async fetchStatus(job: VideoJobRecord): Promise<UnifiedVideoJobUpdate | undefined> {
    try {
      const response = await this.sendStatusRequest(job);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return undefined;
      }
      const transformer = VideoGenerationTransformerFactory.getTransformer(job.targetApiType);
      return transformer.parseStatusResponse(await response.json());
    } catch (e) {
      logger.warn(`Video job ${job.id} final status check failed: ${errorMessage(e)}`);
      return undefined;
    }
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
