import { monitorEventLoopDelay } from 'node:perf_hooks';

import { logger } from '../../utils/logger';

const stages = [
  'json_parse',
  'request_transform',
  'request_serialize',
  'error_read',
  'error_process',
  'probe_wait',
  'probe_parse',
  'reconstruction',
  'debug_serialize',
  'error_serialize',
  'debug_insert',
  'error_insert',
] as const;
type Stage = (typeof stages)[number];

// Fixed label set. Never retain requests, payloads or provider identifiers.
const totals = stages.map((stage) => ({
  stage,
  count: 0,
  ms: 0,
  bytes: 0,
  maxMs: 0,
  peakBytes: 0,
}));
const byStage = new Map(totals.map((row) => [row.stage, row]));

export function recordStage(stage: Stage, elapsedMs: number, bytes = 0) {
  const row = byStage.get(stage)!;
  row.count++;
  row.ms += elapsedMs;
  row.bytes += bytes;
  if (elapsedMs > row.maxMs) {
    row.maxMs = elapsedMs;
    row.peakBytes = bytes;
  }
}

export function measureSync<T>(stage: Stage, fn: () => T, bytes?: number): T {
  const start = performance.now();
  try {
    return fn();
  } finally {
    recordStage(stage, performance.now() - start, bytes);
  }
}

export async function measureAsync<T>(
  stage: Stage,
  fn: () => Promise<T>,
  bytes?: number
): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    recordStage(stage, performance.now() - start, bytes);
  }
}

interface RuntimeWindow {
  startedAt: number;
  delayMs: Record<'p50' | 'p95' | 'p99' | 'max', number>;
  stages: { stage: Stage; count: number; ms: number; bytes: number; maxMs: number }[];
}

interface RuntimeCollector {
  windows(): RuntimeWindow[];
  snapshot(): Pick<RuntimeWindow, 'delayMs' | 'stages'>;
  close(): void;
}

let collector: RuntimeCollector | undefined;
let subscribers = 0;

// The counters and peak resets are process-wide, even with multiple Fastify instances.
export function startRuntimeMetrics(): RuntimeCollector {
  const shared = (collector ??= createCollector());
  subscribers++;
  let closed = false;
  return {
    windows: shared.windows,
    snapshot: shared.snapshot,
    close() {
      if (closed) return;
      closed = true;
      if (--subscribers === 0) {
        shared.close();
        collector = undefined;
      }
    },
  };
}

function createCollector(): RuntimeCollector {
  for (const row of totals) {
    row.maxMs = 0;
    row.peakBytes = 0;
  }
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();

  function windowStats() {
    const ms = (p: number) => (delay.count ? delay.percentile(p) / 1e6 : 0);
    return { p50: ms(50), p95: ms(95), p99: ms(99), max: delay.max / 1e6 };
  }

  let startedAt = Date.now();
  const baseline = totals.map((row) => ({ ...row }));
  const history: RuntimeWindow[] = [];
  function current(): RuntimeWindow {
    return {
      startedAt,
      delayMs: windowStats(),
      stages: totals.map(({ stage, count, ms, bytes, maxMs }, i) => {
        const before = baseline[i]!;
        return {
          stage,
          count: count - before.count,
          ms: ms - before.ms,
          bytes: bytes - before.bytes,
          maxMs,
        };
      }),
    };
  }
  const timer = setInterval(() => {
    const previous = current();
    history.unshift(previous);
    if (history.length > 60) history.pop();
    startedAt = Date.now();
    delay.reset();
    if (previous.delayMs.max >= 100) {
      logger.warn('Gateway event loop delay exceeded 100 ms', {
        delayMs: previous.delayMs,
        stagePeaks: totals
          .filter((row) => row.maxMs >= 10)
          .map(({ stage, maxMs, peakBytes }) => ({ stage, maxMs, peakBytes })),
      });
    }
    totals.forEach((row, i) => {
      Object.assign(baseline[i]!, row);
      row.maxMs = 0;
      row.peakBytes = 0;
    });
  }, 60_000);
  timer.unref();

  return {
    windows() {
      return [current(), ...history];
    },
    snapshot() {
      return {
        delayMs: history[0]?.delayMs ?? windowStats(),
        stages: totals.map(({ stage, count, ms, bytes, maxMs }, i) => ({
          stage,
          count,
          ms,
          bytes,
          maxMs: history[0]?.stages[i]?.maxMs ?? maxMs,
        })),
      };
    },
    close() {
      clearInterval(timer);
      delay.disable();
    },
  };
}
