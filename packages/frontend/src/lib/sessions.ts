import type { UsageRecord } from '../types/usage';

export type SpanKind = 'model' | 'tool' | 'idle';

/**
 * - main: the root agent's own conversation (root session, tools defined).
 * - agent: a sub-agent, identified by the client's agent id.
 * - aux: root-session requests without tools (titles, advisors, summaries), one stream per model.
 * - error: requests that failed without ever reaching a model, kept out of the agent lanes.
 */
export type StreamRole = 'main' | 'agent' | 'aux' | 'error';

/** Stream key for failed requests; shared with the timeline for coloring. */
export const ERRORS_STREAM_KEY = 'errors';

const ROLE_ORDER: Record<StreamRole, number> = { main: 0, agent: 1, aux: 1, error: 2 };

export interface SessionRequest {
  id: string;
  t0: number;
  t1: number;
  ttftMs: number | null;
  stream: string;
  model: string;
  provider: string;
  finish: string | null;
  toolCalls: number;
  toolNames: string[];
  tokIn: number;
  tokOut: number;
  tokCached: number;
  tokCacheWrite: number;
  cost: number;
  status: string;
}

export interface SessionStream {
  key: string;
  role: StreamRole;
  /** Row label with models, e.g. "main · claude-sonnet-5-5". */
  label: string;
  /** Compact label without models, e.g. "main" or "agent 6c552e66". */
  short: string;
  requests: number;
  cost: number;
  tokens: number;
}

export interface SessionSpan {
  kind: SpanKind;
  t0: number;
  t1: number;
  stream: string;
  /** Model name for model spans; tool names (or a call count) for tool spans. */
  label: string;
  request: SessionRequest;
}

/** A timeline span with its draw window clipped to avoid overlap; `original` carries the unclipped timing. */
export interface ClippedSpan extends SessionSpan {
  original: SessionSpan;
}

export interface SessionTurn {
  index: number;
  t0: number;
  t1: number;
  requests: SessionRequest[];
  modelMs: number;
  toolMs: number;
  idleMs: number;
  cost: number;
  tokens: number;
  toolCalls: number;
}

export interface ToolAggregate {
  name: string;
  calls: number;
  /** Requests whose response called this tool at least once. */
  requests: number;
}

export interface SessionStats {
  wallMs: number;
  modelMs: number;
  /** Estimated: time between a tool-calling response and the next request in the same stream. */
  toolMs: number;
  /** Estimated: time the main agent spent waiting after a non-tool response. */
  idleMs: number;
  turns: number;
  requests: number;
  toolCalls: number;
  agents: number;
  tokens: number;
  cost: number;
}

export interface SessionAnalysis {
  start: number;
  end: number;
  requests: SessionRequest[];
  streams: SessionStream[];
  spans: SessionSpan[];
  turns: SessionTurn[];
  /** Null when no request in the session recorded tool names. */
  toolAggregates: ToolAggregate[] | null;
  stats: SessionStats;
}

const TOOL_FINISH: Record<string, true> = { tool_use: true, tool_calls: true, function_call: true };

export const isToolFinish = (finish: string | null) =>
  finish != null && TOOL_FINISH[finish] === true;

/** A response that hands control back to the user: not a tool call, and not a failure or an unfinished stream. */
const isTurnEnd = (finish: string | null) =>
  finish != null && !isToolFinish(finish) && finish !== 'in_progress' && finish !== 'error';

export const requestTokens = (r: SessionRequest) =>
  r.tokIn + r.tokOut + r.tokCached + r.tokCacheWrite;

/** Tool names are stored as a JSON array in call order. */
export function parseToolNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((name): name is string => typeof name === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Total length covered by the union of the intervals (overlaps counted once). */
function unionMs(intervals: [number, number][]): number {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curStart = 0;
  let curEnd = -Infinity;
  for (const [a, b] of sorted) {
    if (a > curEnd) {
      if (curEnd > -Infinity) total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else if (b > curEnd) {
      curEnd = b;
    }
  }
  if (curEnd > -Infinity) total += curEnd - curStart;
  return total;
}

/**
 * Trim each span so its draw window ends at the first later span in the same stream that
 * starts strictly after it, so overlapping spans never stack. `original` keeps the
 * unclipped span for inspectors and tooltips that must report true durations.
 */
export function clipOverlappingSpans(spans: SessionSpan[]): ClippedSpan[] {
  const byStream = new Map<string, SessionSpan[]>();
  for (const s of spans) {
    byStream.set(s.stream, [...(byStream.get(s.stream) ?? []), s]);
  }
  const clipped: ClippedSpan[] = [];
  for (const streamSpans of byStream.values()) {
    const sorted = [...streamSpans].sort((a, b) => a.t0 - b.t0 || a.kind.localeCompare(b.kind));
    for (let i = 0; i < sorted.length; i++) {
      const span = sorted[i];
      let t1 = span.t1;
      for (let j = i + 1; j < sorted.length; j++) {
        if (sorted[j].t0 > span.t0) {
          t1 = Math.min(t1, sorted[j].t0);
          break;
        }
      }
      clipped.push({ ...span, t1, original: span });
    }
  }
  return clipped;
}

const sum = <T>(items: T[], pick: (item: T) => number) =>
  items.reduce((acc, item) => acc + pick(item), 0);

function toRequest(rec: UsageRecord): SessionRequest {
  const t0 = rec.startTime ?? Date.parse(rec.date);
  const model =
    rec.canonicalModelName || rec.incomingModelAlias || rec.selectedModelName || 'unknown';
  let stream: string;
  if (rec.agentSessionId) stream = `agent:${rec.agentSessionId}`;
  else if ((rec.toolsDefined ?? 0) > 0) stream = 'main';
  // Requests rejected before the body is parsed (e.g. unknown model) record no tool definitions.
  else if (rec.responseStatus === 'error') stream = ERRORS_STREAM_KEY;
  else stream = `aux:${model}`;

  return {
    id: rec.requestId,
    t0,
    t1: t0 + (rec.durationMs ?? 0),
    ttftMs: rec.ttftMs ?? null,
    stream,
    model,
    provider: rec.provider ?? rec.finalAttemptProvider ?? '',
    finish: rec.finishReason ?? null,
    toolCalls: rec.toolCallsCount ?? 0,
    toolNames: parseToolNames(rec.toolNames),
    tokIn: rec.tokensInput ?? 0,
    tokOut: rec.tokensOutput ?? 0,
    tokCached: rec.tokensCached ?? 0,
    tokCacheWrite: rec.tokensCacheWrite ?? 0,
    cost: rec.costTotal ?? 0,
    status: rec.responseStatus,
  };
}

function streamLabels(
  key: string,
  role: StreamRole,
  models: string[]
): { label: string; short: string } {
  if (role === 'error') return { label: 'failed requests', short: 'failed' };
  const modelText = models.length > 2 ? `${models[0]} +${models.length - 1}` : models.join(', ');
  if (role === 'main') return { label: `main · ${modelText}`, short: 'main' };
  if (role === 'agent') {
    // Tail, not head: Codex and omp ids are UUIDv7, whose first 8 characters are a ~65s timestamp.
    const short = `agent ${key.slice('agent:'.length).slice(-8)}`;
    return { label: `${short} · ${modelText}`, short };
  }
  return { label: modelText, short: models[0] };
}

export function analyzeSession(records: UsageRecord[]): SessionAnalysis | null {
  if (records.length === 0) return null;

  const requests = records.map(toRequest).sort((a, b) => a.t0 - b.t0);
  const start = requests[0].t0;
  const end = Math.max(...requests.map((r) => r.t1));

  const byStream = new Map<string, SessionRequest[]>();
  for (const r of requests) byStream.set(r.stream, [...(byStream.get(r.stream) ?? []), r]);

  // A session of only failed requests has no other lane to separate them from.
  const onlyFailures = byStream.size === 1 ? byStream.get(ERRORS_STREAM_KEY) : undefined;
  if (onlyFailures) {
    byStream.clear();
    for (const r of onlyFailures) r.stream = 'main';
    byStream.set('main', onlyFailures);
  }

  // Clients that record no tool definitions leave every root request in an aux stream;
  // promote the busiest root stream so turns and idle time still have a main agent.
  if (!byStream.has('main')) {
    const candidates = [...byStream.entries()].filter(([key]) => key !== ERRORS_STREAM_KEY);
    const rootStreams = candidates.filter(([key]) => !key.startsWith('agent:'));
    const busiest = (rootStreams.length > 0 ? rootStreams : candidates).reduce((a, b) =>
      b[1].length > a[1].length ? b : a
    );
    byStream.delete(busiest[0]);
    for (const r of busiest[1]) r.stream = 'main';
    byStream.set('main', busiest[1]);
  }

  const streams: SessionStream[] = [...byStream.entries()]
    .map(([key, rs]) => {
      const role: StreamRole =
        key === 'main'
          ? 'main'
          : key === ERRORS_STREAM_KEY
            ? 'error'
            : key.startsWith('agent:')
              ? 'agent'
              : 'aux';
      return {
        key,
        role,
        ...streamLabels(key, role, [...new Set(rs.map((r) => r.model))]),
        requests: rs.length,
        cost: sum(rs, (r) => r.cost),
        tokens: sum(rs, requestTokens),
      };
    })
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || b.requests - a.requests);

  const spans: SessionSpan[] = [];
  for (const [key, rs] of byStream) {
    rs.forEach((r, i) => {
      spans.push({ kind: 'model', t0: r.t0, t1: r.t1, stream: key, label: r.model, request: r });
      const next = rs[i + 1];
      if (!next || next.t0 <= r.t1) return;
      if (isToolFinish(r.finish)) {
        const label =
          r.toolNames.length > 0
            ? r.toolNames.join(', ')
            : `${r.toolCalls} tool call${r.toolCalls === 1 ? '' : 's'}`;
        spans.push({ kind: 'tool', t0: r.t1, t1: next.t0, stream: key, label, request: r });
      } else if (key === 'main') {
        spans.push({
          kind: 'idle',
          t0: r.t1,
          t1: next.t0,
          stream: key,
          label: 'waiting for user',
          request: r,
        });
      }
    });
  }

  const intervals = (list: SessionSpan[], kinds: SpanKind[]) =>
    list.filter((s) => kinds.includes(s.kind)).map((s): [number, number] => [s.t0, s.t1]);
  const wallMs = end - start;
  const modelMs = unionMs(intervals(spans, ['model']));
  const busyMs = unionMs(intervals(spans, ['model', 'tool']));

  // A new turn starts at the first main-agent request after a response that ended without a tool call.
  const main = byStream.get('main')!;
  const boundaries = main.filter((_, i) => i === 0 || isTurnEnd(main[i - 1].finish));
  const turns: SessionTurn[] = boundaries.map((b, i) => {
    const t0 = i === 0 ? start : b.t0;
    const t1 = i + 1 < boundaries.length ? boundaries[i + 1].t0 : end;
    const inTurn = requests.filter((r) => r.t0 >= t0 && r.t0 < t1);
    const turnSpans = spans.filter((s) => s.t0 >= t0 && s.t0 < t1);
    const turnModelMs = unionMs(intervals(turnSpans, ['model']));
    const turnBusyMs = unionMs(intervals(turnSpans, ['model', 'tool']));
    return {
      index: i + 1,
      t0,
      t1,
      requests: inTurn,
      modelMs: turnModelMs,
      toolMs: turnBusyMs - turnModelMs,
      idleMs: Math.max(0, t1 - t0 - turnBusyMs),
      cost: sum(inTurn, (r) => r.cost),
      tokens: sum(inTurn, requestTokens),
      toolCalls: sum(inTurn, (r) => r.toolCalls),
    };
  });

  const aggregates = new Map<string, ToolAggregate>();
  for (const r of requests) {
    for (const name of r.toolNames) {
      const agg = aggregates.get(name) ?? { name, calls: 0, requests: 0 };
      agg.calls += 1;
      aggregates.set(name, agg);
    }
    for (const name of new Set(r.toolNames)) aggregates.get(name)!.requests += 1;
  }

  return {
    start,
    end,
    requests,
    streams,
    spans,
    turns,
    toolAggregates:
      aggregates.size > 0 ? [...aggregates.values()].sort((a, b) => b.calls - a.calls) : null,
    stats: {
      wallMs,
      modelMs,
      toolMs: busyMs - modelMs,
      idleMs: Math.max(0, wallMs - busyMs),
      turns: turns.length,
      requests: requests.length,
      toolCalls: sum(requests, (r) => r.toolCalls),
      agents: streams.filter((s) => s.role === 'main' || s.role === 'agent').length,
      tokens: sum(requests, requestTokens),
      cost: sum(requests, (r) => r.cost),
    },
  };
}
