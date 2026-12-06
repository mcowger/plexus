import { clsx } from 'clsx';
import React, { useMemo } from 'react';

import { formatClockOffset, formatElapsed, formatTokens } from '../../lib/format';
import { requestTokens, type SessionAnalysis, type SessionSpan } from '../../lib/sessions';
import { Card } from '../ui/Card';
import { FinishBadge, streamColor, StreamDot, useFormatCost } from './shared';

interface SessionTranscriptProps {
  analysis: SessionAnalysis;
  selected: SessionSpan | null;
  onSelect: (span: SessionSpan) => void;
}

export const SessionTranscript: React.FC<SessionTranscriptProps> = ({
  analysis,
  selected,
  onSelect,
}) => {
  const formatCost = useFormatCost();
  const modelSpanByRequest = useMemo(
    () =>
      new Map(
        analysis.spans
          .filter((span) => span.kind === 'model')
          .map((span) => [span.request.id, span])
      ),
    [analysis]
  );
  const shortByStream = useMemo(
    () => new Map(analysis.streams.map((stream) => [stream.key, stream.short])),
    [analysis]
  );

  return (
    <Card
      title="Transcript"
      flush
      extra={
        <span className="text-text-muted text-[11px]">
          every request in order; click to inspect
        </span>
      }
    >
      <div className="max-h-[440px] overflow-auto">
        <div className="min-w-[680px] text-xs">
          {analysis.turns.map((turn) => (
            <React.Fragment key={turn.index}>
              <div className="bg-bg-surface border-border text-text sticky top-0 flex items-center gap-2 border-y px-3 py-1.5 font-semibold">
                Turn {turn.index}
                <span className="text-text-secondary font-normal">
                  {formatElapsed(turn.t1 - turn.t0)} · {turn.requests.length} requests ·{' '}
                  {formatCost(turn.cost)}
                </span>
              </div>
              {turn.requests.map((request) => {
                const span = modelSpanByRequest.get(request.id) ?? null;
                return (
                  <button
                    type="button"
                    key={request.id}
                    onClick={() => span && onSelect(span)}
                    className={clsx(
                      'hover:bg-bg-hover grid w-full grid-cols-[58px_150px_84px_minmax(0,1fr)_60px_64px_52px] items-center gap-x-3 px-3 py-1.5 text-left',
                      span && selected === span && 'bg-bg-hover'
                    )}
                  >
                    <span className="text-text-muted tabular-nums">
                      {formatClockOffset(request.t0 - analysis.start)}
                    </span>
                    <StreamDot
                      color={streamColor(analysis, request.stream)}
                      label={shortByStream.get(request.stream) ?? request.stream}
                    />
                    <FinishBadge finish={request.finish} />
                    <span className="text-text-secondary truncate">
                      {request.toolNames.length > 0
                        ? request.toolNames.join(', ')
                        : request.toolCalls > 0
                          ? `${request.toolCalls} tool call(s)`
                          : ''}
                    </span>
                    <span className="text-text-secondary text-right tabular-nums">
                      {formatTokens(requestTokens(request))}
                    </span>
                    <span className="text-text-secondary text-right tabular-nums">
                      {formatCost(request.cost, 3)}
                    </span>
                    <span className="text-text text-right tabular-nums">
                      {formatElapsed(request.t1 - request.t0)}
                    </span>
                  </button>
                );
              })}
            </React.Fragment>
          ))}
        </div>
      </div>
    </Card>
  );
};
