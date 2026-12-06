import React from 'react';

import { formatClockOffset, formatElapsed, formatTokens } from '../../lib/format';
import type { SessionAnalysis, SessionSpan } from '../../lib/sessions';
import { Card } from '../ui/Card';
import { CopyButton } from '../ui/CopyButton';
import { useFormatCost } from './shared';

interface SessionInspectorProps {
  analysis: SessionAnalysis;
  span: SessionSpan;
  onClear: () => void;
}

export const SessionInspector: React.FC<SessionInspectorProps> = ({ analysis, span, onClear }) => {
  const formatCost = useFormatCost();
  const { request } = span;
  const stream = analysis.streams.find((s) => s.key === span.stream);

  const fields: [string, string][] = [
    ['Agent', stream?.short ?? span.stream],
    ['Offset', formatClockOffset(span.t0 - analysis.start)],
    ['Duration', formatElapsed(span.t1 - span.t0)],
    [
      span.kind === 'model' ? 'Model' : span.kind === 'tool' ? 'Tools (est.)' : 'Detail',
      span.label,
    ],
  ];
  if (span.kind === 'model') {
    fields.push(
      ['Finish', request.finish ?? '—'],
      ['TTFT', request.ttftMs != null ? formatElapsed(request.ttftMs) : '—'],
      [
        'Tokens',
        `${formatTokens(request.tokIn)} in · ${formatTokens(request.tokCached)} cached · ${formatTokens(request.tokOut)} out`,
      ],
      ['Cost', formatCost(request.cost, 4)]
    );
  }

  return (
    <Card
      title={`Inspector · ${span.kind}`}
      dense
      extra={
        <>
          <span className="text-text-muted flex items-center gap-1 font-mono text-[11px]">
            {request.id.slice(0, 8)}
            <CopyButton value={request.id} label="Copy request id" size="sm" />
          </span>
          <button
            type="button"
            className="text-text-muted hover:text-text text-xs"
            onClick={onClear}
          >
            clear
          </button>
        </>
      }
    >
      <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs md:grid-cols-4">
        {fields.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-text-muted">{label}</dt>
            <dd className="text-text m-0 truncate" title={value}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
};
