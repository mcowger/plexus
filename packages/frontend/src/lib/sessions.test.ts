import { describe, expect, it } from 'bun:test';

import type { UsageRecord } from '../types/usage';
import { analyzeSession, clipOverlappingSpans, type SessionSpan } from './sessions';

const T0 = Date.UTC(2026, 11, 6, 3, 0, 0);

let counter = 0;
function rec(offsetMs: number, durationMs: number, extra: Partial<UsageRecord> = {}): UsageRecord {
  counter += 1;
  return {
    requestId: `r${counter}`,
    date: new Date(T0 + offsetMs).toISOString(),
    startTime: T0 + offsetMs,
    durationMs,
    isStreamed: true,
    responseStatus: 'success',
    canonicalModelName: 'sonnet',
    toolsDefined: 10,
    finishReason: 'tool_use',
    toolCallsCount: 1,
    costTotal: 0.1,
    tokensInput: 1,
    tokensOutput: 2,
    tokensCached: 10,
    tokensCacheWrite: 0,
    ...extra,
  };
}

describe('analyzeSession', () => {
  it('returns null for an empty session', () => {
    expect(analyzeSession([])).toBeNull();
  });

  it('splits turns after a non-tool response and attributes spans to them', () => {
    const analysis = analyzeSession([
      rec(0, 1000, { finishReason: 'tool_use' }),
      rec(2000, 1000, { finishReason: 'end_turn', toolCallsCount: 0 }),
      rec(60_000, 1000, { finishReason: 'tool_use' }),
      rec(62_000, 1000, { finishReason: 'end_turn', toolCallsCount: 0 }),
    ])!;

    expect(analysis.turns.map((t) => t.requests.length)).toEqual([2, 2]);
    expect(analysis.turns[1].t0).toBe(T0 + 60_000);
    // 1s gap after the first tool call is tool time; 57s after the end_turn response is idle.
    expect(analysis.turns[0]).toMatchObject({ modelMs: 2000, toolMs: 1000, idleMs: 57_000 });
    expect(analysis.stats).toMatchObject({
      turns: 2,
      wallMs: 63_000,
      modelMs: 4000,
      toolMs: 2000,
      idleMs: 57_000,
      requests: 4,
    });
  });

  it('does not start a new turn after a failed or unfinished response', () => {
    const analysis = analyzeSession([
      rec(0, 500, { finishReason: 'error' }),
      rec(1000, 500, { finishReason: 'in_progress' }),
      rec(2000, 500, { finishReason: 'end_turn', toolCallsCount: 0 }),
    ])!;
    expect(analysis.turns).toHaveLength(1);
  });

  it('separates sub-agents by agent id and keeps their requests out of the main turn boundaries', () => {
    const analysis = analyzeSession([
      rec(0, 1000, { finishReason: 'tool_use' }),
      rec(1500, 4000, {
        agentSessionId: 'agent-aaaaaaaa-1',
        finishReason: 'end_turn',
        toolCallsCount: 0,
      }),
      rec(6000, 1000, { finishReason: 'end_turn', toolCallsCount: 0 }),
    ])!;

    expect(analysis.streams.map((s) => [s.key, s.role])).toEqual([
      ['main', 'main'],
      ['agent:agent-aaaaaaaa-1', 'agent'],
    ]);
    expect(analysis.turns).toHaveLength(1);
    expect(analysis.stats.agents).toBe(2);
    // Sub-agent ran inside the main agent's tool gap: busy time is the union, not the sum.
    expect(analysis.stats.modelMs).toBe(6000);
  });

  it('labels sibling sub-agents distinctly even when their UUIDv7 ids share a timestamp prefix', () => {
    // Codex thread ids are UUIDv7: the first 8 characters are a ~65s timestamp, so siblings collide there.
    const root = '01a249af-c41d-7ec1-8559-6923a7cae124';
    const first = '01a249af-fb43-7933-ac79-fa796c552e66';
    const second = '01a249af-fe10-7a41-91c2-0d4f3b7a9c11';
    const analysis = analyzeSession([
      rec(0, 1000, { finishReason: 'tool_use' }),
      rec(1500, 1000, { agentSessionId: first, finishReason: 'end_turn', toolCallsCount: 0 }),
      rec(1600, 1000, { agentSessionId: second, finishReason: 'end_turn', toolCallsCount: 0 }),
      rec(4000, 1000, { finishReason: 'end_turn', toolCallsCount: 0 }),
    ])!;

    const labels = analysis.streams.filter((s) => s.role === 'agent').map((s) => s.short);
    expect(new Set(labels).size).toBe(2);
    expect(labels.every((label) => !label.includes(root.slice(0, 8)))).toBe(true);
  });

  it('puts root requests without tools (titles, advisors) in per-model aux streams that never create idle time', () => {
    const analysis = analyzeSession([
      rec(0, 1000, { finishReason: 'end_turn', toolCallsCount: 0 }),
      rec(100, 800, {
        canonicalModelName: 'haiku',
        toolsDefined: 0,
        finishReason: 'end_turn',
        toolCallsCount: 0,
      }),
      rec(5000, 800, {
        canonicalModelName: 'haiku',
        toolsDefined: 0,
        finishReason: 'end_turn',
        toolCallsCount: 0,
      }),
    ])!;

    expect(analysis.streams.find((s) => s.key === 'aux:haiku')?.role).toBe('aux');
    expect(analysis.spans.filter((s) => s.stream === 'aux:haiku' && s.kind !== 'model')).toEqual(
      []
    );
    expect(analysis.stats.agents).toBe(1);
  });

  it('promotes the busiest root stream to main when no request recorded tool definitions', () => {
    const analysis = analyzeSession([
      rec(0, 500, { toolsDefined: undefined, finishReason: 'tool_calls' }),
      rec(1000, 500, { toolsDefined: undefined, finishReason: 'stop', toolCallsCount: 0 }),
    ])!;
    expect(analysis.streams[0]).toMatchObject({ key: 'main', role: 'main', requests: 2 });
    expect(analysis.turns).toHaveLength(1);
  });

  it('aggregates tool names by calls and requests, tolerating bad JSON', () => {
    const analysis = analyzeSession([
      rec(0, 500, { toolNames: JSON.stringify(['Read', 'Read', 'Bash']) }),
      rec(1000, 500, { toolNames: JSON.stringify(['Read']) }),
      rec(2000, 500, { toolNames: '{broken' }),
      rec(3000, 500, { finishReason: 'end_turn', toolNames: null }),
    ])!;

    expect(analysis.toolAggregates).toEqual([
      { name: 'Read', calls: 3, requests: 2 },
      { name: 'Bash', calls: 1, requests: 1 },
    ]);
  });

  it('has no tool aggregates when no request recorded tool names', () => {
    expect(analyzeSession([rec(0, 500), rec(1000, 500)])!.toolAggregates).toBeNull();
  });

  it('labels tool spans with names when known and with a call count otherwise', () => {
    const analysis = analyzeSession([
      rec(0, 500, { toolNames: JSON.stringify(['Read', 'Bash']), toolCallsCount: 2 }),
      rec(1000, 500, { toolCallsCount: 3 }),
      rec(2000, 500, { finishReason: 'end_turn', toolCallsCount: 0 }),
    ])!;

    expect(analysis.spans.filter((s) => s.kind === 'tool').map((s) => s.label)).toEqual([
      'Read, Bash',
      '3 tool calls',
    ]);
  });

  it('sums tokens including cache reads and writes, and cost', () => {
    const analysis = analyzeSession([
      rec(0, 500, {
        tokensInput: 1,
        tokensOutput: 2,
        tokensCached: 100,
        tokensCacheWrite: 7,
        costTotal: 0.5,
      }),
    ])!;
    expect(analysis.stats).toMatchObject({ tokens: 110, cost: 0.5 });
  });

  it('keeps requests that failed before reaching a model in their own lane, outside agents and turns', () => {
    const failed = (offsetMs: number) =>
      rec(offsetMs, 2, {
        responseStatus: 'error',
        toolsDefined: undefined,
        finishReason: undefined,
        canonicalModelName: 'anthropic/missing-model',
        tokensInput: 0,
        tokensOutput: 0,
        tokensCached: 0,
        costTotal: 0,
      });
    const analysis = analyzeSession([
      rec(0, 1000, { finishReason: 'end_turn', toolCallsCount: 0 }),
      failed(5000),
      failed(6000),
    ])!;

    expect(analysis.streams.map((s) => [s.key, s.role, s.requests])).toEqual([
      ['main', 'main', 1],
      ['errors', 'error', 2],
    ]);
    expect(analysis.stats.agents).toBe(1);
    expect(analysis.turns).toHaveLength(1);
  });

  it('treats a session made only of failed requests as the main stream', () => {
    const analysis = analyzeSession([
      rec(0, 2, { responseStatus: 'error', toolsDefined: undefined, finishReason: undefined }),
    ])!;
    expect(analysis.streams.map((s) => [s.key, s.role])).toEqual([['main', 'main']]);
    expect(analysis.turns).toHaveLength(1);
  });

  it('clips overlapping model spans within a stream so the timeline does not draw them on top of each other', () => {
    // The second request starts before the first one finishes; the rendered timeline should
    // shorten the first span to end where the second begins, while `original` keeps the
    // true duration for the inspector and tooltip.
    const analysis = analyzeSession([
      rec(0, 5000, { finishReason: 'tool_calls', toolNames: '["bash"]', toolCallsCount: 1 }),
      rec(3000, 2000),
    ])!;
    const modelSpans = analysis.spans
      .filter((s) => s.stream === 'main' && s.kind === 'model')
      .sort((a, b) => a.t0 - b.t0);
    expect(modelSpans).toHaveLength(2);
    expect(modelSpans[0].t1).toBeGreaterThan(modelSpans[1].t0);
    const clipped = clipOverlappingSpans(analysis.spans);
    const clippedModel = clipped
      .filter((s) => s.stream === 'main' && s.kind === 'model')
      .sort((a, b) => a.t0 - b.t0);
    expect(clippedModel[0].t1).toBe(clippedModel[1].t0);
    expect(clippedModel[1].t1).toBe(modelSpans[1].t1);
    expect(clippedModel[0].original).toBe(modelSpans[0]);
    expect(clippedModel[0].original.t1).toBe(modelSpans[0].t1);
  });

  it('clips against the first later span even when spans share a start time', () => {
    // A[0,10], B[0,5], C[3,8]: A must stop at 3 (C's start), not stay at 10.
    const span = (t0: number, t1: number): SessionSpan => ({
      kind: 'model',
      t0,
      t1,
      stream: 'main',
      label: 'x',
      request: {} as SessionSpan['request'],
    });
    const clipped = clipOverlappingSpans([span(0, 10), span(0, 5), span(3, 8)]).sort(
      (a, b) => a.t0 - b.t0 || a.t1 - b.t1
    );
    expect(clipped.map((s) => [s.t0, s.t1])).toEqual([
      [0, 3],
      [0, 3],
      [3, 8],
    ]);
  });
});
