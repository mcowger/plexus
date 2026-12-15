import { expect, it, jest } from 'bun:test';

import { recordStage, startRuntimeMetrics } from '../runtime-metrics';

it('shares peaks across subscribers until the last subscriber closes', () => {
  jest.useFakeTimers();
  const first = startRuntimeMetrics();
  const second = startRuntimeMetrics();
  try {
    recordStage('json_parse', 73);
    jest.advanceTimersByTime(60000);
    expect(second.windows()[1]?.stages.find((s) => s.stage === 'json_parse')?.maxMs).toBe(73);
    first.close();
    recordStage('json_parse', 11);
    jest.advanceTimersByTime(60000);
    expect(second.windows()[1]?.stages.find((s) => s.stage === 'json_parse')?.maxMs).toBe(11);
  } finally {
    first.close();
    second.close();
    jest.useRealTimers();
  }
});

it('keeps interval counts separate from scrape totals and evicts the oldest minute', () => {
  jest.useFakeTimers();
  const runtime = startRuntimeMetrics();
  try {
    const before = runtime.snapshot().stages.find((s) => s.stage === 'probe_wait')!.count;
    recordStage('probe_wait', 41, 20);
    jest.advanceTimersByTime(60000);
    recordStage('probe_wait', 7, 11);
    const windows = runtime.windows();
    expect(windows[0]!.stages.find((s) => s.stage === 'probe_wait')).toMatchObject({
      count: 1,
      ms: 7,
      bytes: 11,
      maxMs: 7,
    });
    expect(windows[1]!.stages.find((s) => s.stage === 'probe_wait')).toMatchObject({
      count: 1,
      ms: 41,
      bytes: 20,
    });
    expect(runtime.snapshot().stages.find((s) => s.stage === 'probe_wait')!.count).toBe(before + 2);
    jest.advanceTimersByTime(60 * 60000);
    const history = runtime.windows();
    expect(history).toHaveLength(61);
    expect(history.at(-1)!.stages.find((s) => s.stage === 'probe_wait')!.bytes).toBe(11);
  } finally {
    runtime.close();
    jest.useRealTimers();
  }
});
