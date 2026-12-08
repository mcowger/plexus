import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';

import type { Pricing } from '../../config';
import { getCurrentDialect, getDatabase, getSchema } from '../../db/client';
import type { UsageRecord } from '../../types/usage';
import {
  TERMINAL_VIDEO_STATUSES,
  type UnifiedVideoError,
  type VideoDialect,
  type VideoJobRecord,
  type VideoJobStatus,
} from '../../types/video';
import { logger } from '../../utils/logger';
import { toDbTimestampMs, toEpochMs } from '../../utils/normalize';

const JSON_FIELDS: Partial<Record<keyof VideoJobRecord, true>> = {
  error: true,
  pricing: true,
  usageSnapshot: true,
};

const TIMESTAMP_FIELDS: Partial<Record<keyof VideoJobRecord, true>> = {
  createdAt: true,
  updatedAt: true,
  completedAt: true,
  expiresAt: true,
  nextPollAt: true,
  contentDeletedAt: true,
};

type JobFields = Partial<Omit<VideoJobRecord, 'id'>>;

/** A `video_jobs` row as drizzle returns it: sqlite yields `Date` timestamps, postgres yields epoch ms. */
type VideoJobRow = Omit<
  VideoJobRecord,
  | 'dialect'
  | 'status'
  | 'error'
  | 'pricing'
  | 'usageSnapshot'
  | 'createdAt'
  | 'updatedAt'
  | 'completedAt'
  | 'expiresAt'
  | 'nextPollAt'
  | 'contentDeletedAt'
> & {
  dialect: string;
  status: string;
  error: string | null;
  pricing: string | null;
  usageSnapshot: string | null;
  createdAt: Date | number;
  updatedAt: Date | number;
  completedAt: Date | number | null;
  expiresAt: Date | number | null;
  nextPollAt: Date | number | null;
  contentDeletedAt: Date | number | null;
};

function toRow(fields: JobFields): Record<string, unknown> {
  const dialect = getCurrentDialect();
  const row: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key in JSON_FIELDS) {
      row[key] = value == null ? null : JSON.stringify(value);
    } else if (key in TIMESTAMP_FIELDS) {
      row[key] = toDbTimestampMs(value as number | null | undefined, dialect);
    } else {
      row[key] = value;
    }
  }
  return row;
}

function parseJson<T>(value: string | null): T | null {
  return value == null ? null : (JSON.parse(value) as T);
}

function fromRow(row: VideoJobRow): VideoJobRecord {
  const {
    dialect,
    status,
    error,
    pricing,
    usageSnapshot,
    createdAt,
    updatedAt,
    completedAt,
    expiresAt,
    nextPollAt,
    contentDeletedAt,
    ...rest
  } = row;
  return {
    ...rest,
    dialect: dialect as VideoDialect,
    status: status as VideoJobStatus,
    error: parseJson<UnifiedVideoError>(error),
    pricing: parseJson<Pricing>(pricing),
    usageSnapshot: parseJson<Partial<UsageRecord>>(usageSnapshot),
    createdAt: createdAt instanceof Date ? createdAt.getTime() : createdAt,
    updatedAt: updatedAt instanceof Date ? updatedAt.getTime() : updatedAt,
    completedAt: toEpochMs(completedAt),
    expiresAt: toEpochMs(expiresAt),
    nextPollAt: toEpochMs(nextPollAt),
    contentDeletedAt: toEpochMs(contentDeletedAt),
  };
}

/**
 * Durable storage for async video jobs (`video_jobs`).
 *
 * Domain timestamps are epoch milliseconds; dialect encoding is handled by
 * `toDbTimestampMs` on write and by the row mapper on read.
 */
export class VideoJobStorageService {
  private cleanupInterval: NodeJS.Timeout | null = null;
  /** In-flight initial sweep, awaited by stopCleanupJob so it cannot outlive the caller. */
  private initialSweep: Promise<unknown> | null = null;

  async insert(job: VideoJobRecord): Promise<void> {
    const { id, ...fields } = job;
    await getDatabase()
      .insert(getSchema().videoJobs)
      .values({ id, ...toRow(fields) });
  }

  async get(id: string): Promise<VideoJobRecord | null> {
    const t = getSchema().videoJobs;
    const rows = await getDatabase().select().from(t).where(eq(t.id, id)).limit(1);
    const row = rows[0];
    return row ? fromRow(row) : null;
  }

  /** Applies `patch` and always bumps `updatedAt`. */
  async update(id: string, patch: JobFields): Promise<void> {
    const t = getSchema().videoJobs;
    await getDatabase()
      .update(t)
      .set({ ...toRow(patch), updatedAt: toDbTimestampMs(Date.now(), getCurrentDialect()) })
      .where(eq(t.id, id));
  }

  /**
   * Applies `patch` only while the job is non-terminal, so a late poll cannot
   * overwrite a job that was cancelled or finalized concurrently.
   */
  async updateActive(id: string, patch: JobFields): Promise<void> {
    const t = getSchema().videoJobs;
    await getDatabase()
      .update(t)
      .set({ ...toRow(patch), updatedAt: toDbTimestampMs(Date.now(), getCurrentDialect()) })
      .where(and(eq(t.id, id), notInArray(t.status, [...TERMINAL_VIDEO_STATUSES])));
  }

  /**
   * Moves a non-terminal job to a terminal state in one conditional UPDATE. Returns the
   * updated row, or null when another caller already finalized it.
   */
  async claimTerminal(id: string, patch: JobFields): Promise<VideoJobRecord | null> {
    const t = getSchema().videoJobs;
    const rows = await getDatabase()
      .update(t)
      .set({ ...toRow(patch), updatedAt: toDbTimestampMs(Date.now(), getCurrentDialect()) })
      .where(and(eq(t.id, id), notInArray(t.status, [...TERMINAL_VIDEO_STATUSES])))
      .returning();
    const row = rows[0];
    return row ? fromRow(row) : null;
  }

  /**
   * Newest first. `after` pages to older jobs than the cursor; `before` pages to newer jobs
   * than the cursor (returned newest first). Cursors are job ids; an unknown cursor yields no rows.
   */
  async listByApiKey(
    apiKey: string | null,
    opts: { limit: number; after?: string; before?: string }
  ): Promise<{ data: VideoJobRecord[]; hasMore: boolean }> {
    const t = getSchema().videoJobs;
    const dialect = getCurrentDialect();
    const conditions = [apiKey === null ? isNull(t.apiKey) : eq(t.apiKey, apiKey)];

    for (const [cursorId, older] of [
      [opts.after, true],
      [opts.before, false],
    ] as const) {
      if (cursorId === undefined) continue;
      const cursor = await this.get(cursorId);
      if (!cursor) return { data: [], hasMore: false };
      const createdAt = toDbTimestampMs(cursor.createdAt, dialect);
      const beyond = older ? lt : gt;
      conditions.push(
        or(
          beyond(t.createdAt, createdAt),
          and(eq(t.createdAt, createdAt), beyond(t.id, cursor.id))
        )!
      );
    }

    // Walking backwards from `before` queries oldest-first so the page is the nearest jobs.
    const ascending = opts.before !== undefined && opts.after === undefined;
    const rows = await getDatabase()
      .select()
      .from(t)
      .where(and(...conditions))
      .orderBy(...(ascending ? [asc(t.createdAt), asc(t.id)] : [desc(t.createdAt), desc(t.id)]))
      .limit(opts.limit + 1);

    const hasMore = rows.length > opts.limit;
    const page = rows.slice(0, opts.limit).map(fromRow);
    return { data: ascending ? page.reverse() : page, hasMore };
  }

  /** Non-terminal jobs due for polling. Never-polled jobs (null `nextPollAt`) sort first. */
  async listDue(now: number, limit: number): Promise<VideoJobRecord[]> {
    const t = getSchema().videoJobs;
    const rows = await getDatabase()
      .select()
      .from(t)
      .where(
        and(
          notInArray(t.status, [...TERMINAL_VIDEO_STATUSES]),
          or(isNull(t.nextPollAt), lte(t.nextPollAt, toDbTimestampMs(now, getCurrentDialect())))
        )
      )
      .orderBy(sql`${t.nextPollAt} ASC NULLS FIRST`, asc(t.createdAt))
      .limit(limit);
    return rows.map(fromRow);
  }

  /**
   * Deletes terminal jobs whose `updatedAt` is older than `ttlDays`.
   * Runs one sweep immediately, then every `intervalHours`.
   */
  startCleanupJob(intervalHours: number = 24, ttlDays: number = 30): void {
    if (this.cleanupInterval) {
      logger.warn('Video job cleanup job already running');
      return;
    }

    this.initialSweep = this.cleanupOldJobs(ttlDays).catch((err) =>
      logger.error('Initial video job cleanup failed:', err)
    );

    this.cleanupInterval = setInterval(
      () => {
        this.cleanupOldJobs(ttlDays).catch((err) =>
          logger.error('Scheduled video job cleanup failed:', err)
        );
      },
      intervalHours * 60 * 60 * 1000
    );

    logger.debug(`Video job cleanup job started (every ${intervalHours}h, TTL ${ttlDays} days)`);
  }

  async stopCleanupJob(): Promise<void> {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
      logger.debug('Video job cleanup job stopped');
    }
    const sweep = this.initialSweep;
    this.initialSweep = null;
    await sweep;
  }

  private async cleanupOldJobs(ttlDays: number): Promise<void> {
    const t = getSchema().videoJobs;
    const cutoff = toDbTimestampMs(Date.now() - ttlDays * 24 * 60 * 60 * 1000, getCurrentDialect());
    await getDatabase()
      .delete(t)
      .where(and(inArray(t.status, [...TERMINAL_VIDEO_STATUSES]), lt(t.updatedAt, cutoff)));
  }
}
