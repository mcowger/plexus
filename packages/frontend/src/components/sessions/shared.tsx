import React, { useCallback } from 'react';

import { useCurrency } from '../../lib/CurrencyContext';
import { formatCostIn } from '../../lib/format';
import {
  ERRORS_STREAM_KEY,
  isToolFinish,
  type SessionAnalysis,
  type SpanKind,
} from '../../lib/sessions';
import { Badge } from '../ui/Badge';

/** Span fill by kind. Model spans use their stream's color instead (see `streamColor`). */
export const KIND_COLOR: Record<SpanKind, string> = {
  model: 'var(--color-primary)',
  tool: 'var(--color-warning)',
  idle: 'var(--color-text-muted)',
};

/** Hatched fill so idle gaps read as "no activity" without relying on color alone. */
export const IDLE_HATCH =
  'repeating-linear-gradient(45deg, color-mix(in srgb, var(--color-text-muted) 55%, transparent) 0 4px, color-mix(in srgb, var(--color-text-muted) 20%, transparent) 4px 8px)';

// Three distinct theme hues, then tints of them, so any number of streams stays on theme tokens.
const STREAM_COLORS = [
  'var(--color-primary)',
  'var(--color-secondary)',
  'var(--color-success)',
  'color-mix(in srgb, var(--color-primary) 55%, var(--color-text))',
  'color-mix(in srgb, var(--color-secondary) 55%, var(--color-text))',
  'color-mix(in srgb, var(--color-success) 55%, var(--color-text))',
];

export const streamColor = (analysis: SessionAnalysis, key: string) =>
  key === ERRORS_STREAM_KEY
    ? 'var(--color-danger)'
    : STREAM_COLORS[
        Math.max(
          0,
          analysis.streams.findIndex((s) => s.key === key)
        ) % STREAM_COLORS.length
      ];

export const percent = (part: number, whole: number) =>
  whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '0%';

/** Cost formatter honoring the user's selected display currency. */
export function useFormatCost() {
  const { currency, rate, symbol } = useCurrency();
  return useCallback(
    (usd: number, decimals = 2) => formatCostIn(usd, { currency, rate, symbol, decimals }),
    [currency, rate, symbol]
  );
}

interface KpiProps {
  label: string;
  value: React.ReactNode;
  sub?: string;
  /** Inferred from gaps between requests rather than measured; labelled "est." in text. */
  estimated?: boolean;
}

export const Kpi: React.FC<KpiProps> = ({ label, value, sub, estimated }) => (
  <div className="min-w-0">
    <div className="text-text-muted flex items-center gap-1 text-[11px] font-medium">
      {label}
      {estimated && <span className="text-warning">est.</span>}
    </div>
    <div className="font-heading text-text mt-0.5 text-lg leading-tight font-semibold tabular-nums">
      {value}
    </div>
    {sub && <div className="text-text-secondary text-[11px] tabular-nums">{sub}</div>}
  </div>
);

export const StreamDot: React.FC<{ color: string; label: string }> = ({ color, label }) => (
  <span className="inline-flex min-w-0 items-center gap-1.5">
    <span className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: color }} />
    <span className="text-text-secondary truncate text-[11px]">{label}</span>
  </span>
);

export const FinishBadge: React.FC<{ finish: string | null }> = ({ finish }) => {
  let status: 'neutral' | 'warning' | 'danger' | 'success' = 'success';
  if (!finish) status = 'neutral';
  else if (isToolFinish(finish)) status = 'warning';
  else if (finish === 'error') status = 'danger';
  return (
    <Badge noDot status={status}>
      {finish ?? '—'}
    </Badge>
  );
};
