import { clsx } from 'clsx';
import React, { useMemo, useState } from 'react';

import { formatClockOffset, formatElapsed } from '../../lib/format';
import { clipOverlappingSpans, type SessionAnalysis, type SessionSpan } from '../../lib/sessions';
import { Card } from '../ui/Card';
import { IDLE_HATCH, KIND_COLOR, streamColor, StreamDot } from './shared';

const TICK_STEPS_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
const TARGET_TICKS = 10;

interface SessionTimelineProps {
  analysis: SessionAnalysis;
  selected: SessionSpan | null;
  onSelect: (span: SessionSpan) => void;
}

export const SessionTimeline: React.FC<SessionTimelineProps> = ({
  analysis,
  selected,
  onSelect,
}) => {
  const [zoom, setZoom] = useState(1);
  const wall = Math.max(1, analysis.stats.wallMs);
  const position = (t: number) => ((t - analysis.start) / wall) * 100;

  const rows = useMemo(() => {
    const clippedSpans = clipOverlappingSpans(analysis.spans);
    return analysis.streams.flatMap((stream) => {
      const own = clippedSpans.filter((span) => span.stream === stream.key);
      const gaps = own.filter((span) => span.kind !== 'model');
      return [
        {
          key: `${stream.key}:model`,
          stream: stream.key,
          label: stream.label,
          spans: own.filter((span) => span.kind === 'model'),
        },
        ...(gaps.length > 0
          ? [
              {
                key: `${stream.key}:gaps`,
                stream: null,
                label: stream.role === 'main' ? 'tools · idle (est.)' : 'tools (est.)',
                spans: gaps,
              },
            ]
          : []),
      ];
    });
  }, [analysis]);

  const stepMs =
    (TICK_STEPS_S.find((s) => s >= wall / 1000 / (TARGET_TICKS * zoom)) ??
      TICK_STEPS_S[TICK_STEPS_S.length - 1]) * 1000;
  // Skip tick 0 and any tick that would sit under a turn marker label.
  const markerClearancePct = 4 / zoom;
  const ticks = Array.from(
    { length: Math.floor(wall / stepMs) },
    (_, i) => (i + 1) * stepMs
  ).filter((t) =>
    analysis.turns.every(
      (turn) => Math.abs(position(analysis.start + t) - position(turn.t0)) > markerClearancePct
    )
  );

  return (
    <Card
      title="Timeline"
      flush
      extra={
        <>
          <span className="text-text-muted flex items-center gap-3 text-[11px]">
            <span className="flex items-center gap-1">
              <i className="h-2 w-3 rounded-sm" style={{ background: KIND_COLOR.model }} />
              model
            </span>
            <span className="flex items-center gap-1">
              <i className="h-2 w-3 rounded-sm" style={{ background: KIND_COLOR.tool }} />
              tools
            </span>
            <span className="flex items-center gap-1">
              <i className="h-2 w-3 rounded-sm" style={{ background: IDLE_HATCH }} />
              idle
            </span>
          </span>
          <label className="text-text-secondary flex items-center gap-2 text-[11px]">
            zoom
            <input
              type="range"
              min={1}
              max={12}
              step={0.5}
              value={zoom}
              onChange={(e) => setZoom(Number(e.target.value))}
            />
            <span className="w-8 tabular-nums">{zoom}x</span>
          </label>
        </>
      }
    >
      <div className="flex max-h-[420px] overflow-y-auto">
        <div className="border-border w-28 flex-shrink-0 border-r pt-6 sm:w-56">
          {rows.map((row) => (
            <div
              key={row.key}
              className={clsx('flex h-7 items-center px-3', row.stream === null && 'pl-6')}
            >
              {row.stream === null ? (
                <span className="text-text-muted truncate text-[11px]">{row.label}</span>
              ) : (
                <StreamDot color={streamColor(analysis, row.stream)} label={row.label} />
              )}
            </div>
          ))}
        </div>
        <div className="min-w-0 flex-1 overflow-x-auto">
          <div className="relative min-w-[640px]" style={{ width: `${zoom * 100}%` }}>
            <div className="border-border relative h-6 border-b">
              {ticks.map((t) => (
                <span
                  key={t}
                  className="text-text-muted absolute top-1 -translate-x-1/2 text-[10px] tabular-nums"
                  style={{ left: `${position(analysis.start + t)}%` }}
                >
                  {formatClockOffset(t).slice(0, 5)}
                </span>
              ))}
              {analysis.turns.map((turn) => (
                <span
                  key={turn.index}
                  className="bg-info/20 text-info absolute top-0 rounded-br px-1 text-[10px] font-semibold"
                  style={{ left: `${position(turn.t0)}%` }}
                >
                  T{turn.index}
                </span>
              ))}
            </div>
            {analysis.turns.map((turn) => (
              <div
                key={turn.index}
                className="border-info/50 pointer-events-none absolute top-6 bottom-0 border-l border-dashed"
                style={{ left: `${position(turn.t0)}%` }}
              />
            ))}
            {rows.map((row) => (
              <div key={row.key} className="relative h-7">
                {row.spans.map((span) => {
                  // The draw window is clipped to avoid overlaps; the inspector and tooltip
                  // must still report the span's original (unclipped) timing.
                  const original = analysis.spans.find(
                    (s) =>
                      s.request.id === span.request.id &&
                      s.t0 === span.t0 &&
                      s.stream === span.stream
                  );
                  return (
                    <button
                      key={`${span.kind}-${span.request.id}`}
                      type="button"
                      onClick={() => onSelect(original ?? span)}
                      title={`${span.kind} · ${formatElapsed((original ?? span).t1 - (original ?? span).t0)} · ${span.label}`}
                      className={clsx(
                        'absolute top-1 bottom-1 rounded-sm outline-offset-1',
                        selected === (original ?? span) && 'outline-text outline-2'
                      )}
                      style={{
                        left: `${position(span.t0)}%`,
                        width: `max(${((span.t1 - span.t0) / wall) * 100}%, 2px)`,
                        background:
                          span.kind === 'idle'
                            ? IDLE_HATCH
                            : span.kind === 'tool'
                              ? KIND_COLOR.tool
                              : streamColor(analysis, span.stream),
                      }}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
    </Card>
  );
};
