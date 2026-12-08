import type { UsageRecord } from '../../types/usage';
import {
  type UnifiedVideoJobUpdate,
  type VideoJobRecord,
  type VideoJobStatus,
} from '../../types/video';
import { calculateCosts } from '../../utils/calculate-costs';
import { applyProviderReportedCost } from '../../utils/provider-cost';
import type { UsageStorageService } from '../observability/usage-storage';
import type { QuotaEnforcer } from '../quota/quota-enforcer';
import { recordQuotaUsage } from '../quota/quota-middleware';
import type { VideoJobStorageService } from './video-job-storage';

export interface VideoFinalizeDeps {
  videoJobs: VideoJobStorageService;
  usageStorage: UsageStorageService;
  quotaEnforcer?: QuotaEnforcer;
}

/** Outcomes that bill the per-second estimate when upstream reports no cost. */
const ESTIMATED_BILLABLE_STATUSES: readonly VideoJobStatus[] = ['completed', 'expired'];

/**
 * Moves a job to its terminal state: prices it, claims the row, then upserts its usage
 * row and records quota usage. The claim is a conditional UPDATE, so only the caller
 * that flips the row out of a non-terminal state books usage; concurrent callers no-op.
 */
export async function finalizeVideoJob(
  deps: VideoFinalizeDeps,
  job: VideoJobRecord,
  update: UnifiedVideoJobUpdate
): Promise<void> {
  const now = Date.now();
  const seconds = update.durationSeconds ?? job.durationSeconds;
  const resolution = update.resolution ?? job.resolution;
  const hasAudio = update.hasAudio ?? job.hasAudio;
  const reportedCost = update.cost ?? job.cost ?? undefined;

  const record: Partial<UsageRecord> = {
    ...job.usageSnapshot,
    requestId: job.requestId,
    responseStatus: update.status === 'completed' ? 'success' : 'error',
    durationMs: now - job.createdAt,
  };

  if (ESTIMATED_BILLABLE_STATUSES.includes(update.status)) {
    if (job.pricing) {
      calculateCosts(record, job.pricing, job.providerDiscount ?? undefined, undefined, {
        seconds: seconds ?? 0,
        resolution: resolution ?? undefined,
        hasAudio: hasAudio ?? undefined,
      });
    }
  } else {
    record.costTotal = 0;
  }
  if (typeof reportedCost === 'number') {
    applyProviderReportedCost(record, { request_cost_usd: reportedCost });
  }

  const claimed = await deps.videoJobs.claimTerminal(job.id, {
    status: update.status,
    progress: update.progress ?? job.progress,
    outputCount: update.outputCount ?? job.outputCount,
    error: update.error ?? null,
    durationSeconds: seconds ?? null,
    resolution: resolution ?? null,
    aspectRatio: update.aspectRatio ?? job.aspectRatio,
    size: update.size ?? job.size,
    hasAudio: hasAudio ?? null,
    expiresAt: update.expiresAt ?? job.expiresAt,
    cost: record.costTotal ?? job.cost,
    costSource: record.costSource ?? job.costSource,
    completedAt: now,
    nextPollAt: null,
  });
  if (!claimed) return;

  await deps.usageStorage.saveRequest(record as UsageRecord);
  if (update.error) {
    await deps.usageStorage.saveError(job.requestId, new Error(update.error.message), {
      apiType: 'videos',
      code: update.error.code,
    });
  }
  const billable =
    ESTIMATED_BILLABLE_STATUSES.includes(update.status) || (record.costTotal ?? 0) > 0;
  if (deps.quotaEnforcer && billable) {
    await recordQuotaUsage(
      job.apiKey ?? undefined,
      job.provider,
      job.targetModel,
      record,
      deps.quotaEnforcer
    );
  }
}
