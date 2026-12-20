import { Workflow } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { PageContainer } from '../components/layout/PageContainer';
import { PageHeader } from '../components/layout/PageHeader';
import { useFormatCost } from '../components/sessions/shared';
import { EmptyState } from '../components/ui/EmptyState';
import { SearchInput } from '../components/ui/SearchInput';
import { Select } from '../components/ui/Select';
import { useAuth } from '../contexts/AuthContext';
import { api } from '../lib/api';
import { formatElapsed, formatTimeAgo, formatTokens } from '../lib/format';
import type { SessionSummary } from '../types/session';

const HOUR_MS = 60 * 60 * 1000;

const RANGES = [
  { value: '1h', label: 'Last hour', ms: HOUR_MS },
  { value: '24h', label: 'Last 24 hours', ms: 24 * HOUR_MS },
  { value: '7d', label: 'Last 7 days', ms: 7 * 24 * HOUR_MS },
  { value: '30d', label: 'Last 30 days', ms: 30 * 24 * HOUR_MS },
];

const SESSION_LIMIT = 100;

export const Sessions: React.FC = () => {
  const navigate = useNavigate();
  const { isLimited } = useAuth();
  const formatCost = useFormatCost();
  const [searchParams, setSearchParams] = useSearchParams();
  const range = RANGES.find((r) => r.value === searchParams.get('range')) ?? RANGES[1];
  const [keyFilter, setKeyFilter] = useState('');
  const [debouncedKey, setDebouncedKey] = useState('');
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedKey(keyFilter.trim()), 300);
    return () => clearTimeout(timer);
  }, [keyFilter]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    api
      .getSessions({
        limit: SESSION_LIMIT,
        startDate: new Date(Date.now() - range.ms).toISOString(),
        apiKey: debouncedKey || undefined,
      })
      .then((data) => {
        if (!cancelled) setSessions(data);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Failed to load sessions');
      });
    return () => {
      cancelled = true;
    };
  }, [range.ms, debouncedKey]);

  return (
    <>
      <PageHeader
        title="Sessions"
        subtitle="Requests grouped by the client's session id (Claude Code, Codex, omp, OpenCode, ...)"
        actions={
          <>
            {!isLimited && (
              <SearchInput
                value={keyFilter}
                onChange={setKeyFilter}
                placeholder="Key..."
                aria-label="Filter by API key"
              />
            )}
            <Select
              value={range.value}
              onChange={(value) => setSearchParams({ range: value }, { replace: true })}
              options={RANGES.map(({ value, label }) => ({ value, label }))}
            />
          </>
        }
      />
      <PageContainer>
        {error && <p className="text-danger text-sm">{error}</p>}
        {!error && sessions === null && (
          <p className="text-text-secondary text-sm">Loading sessions...</p>
        )}
        {sessions?.length === 0 && (
          <EmptyState
            icon={<Workflow />}
            title="No sessions in this range"
            description="Sessions appear when a client sends a conversation id with its requests. Claude Code, Codex, omp and OpenCode do this automatically."
          />
        )}
        {sessions && sessions.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-xs">
              <thead>
                <tr className="text-text-muted border-border border-b text-left">
                  <th className="py-2 pr-3 font-medium">Session</th>
                  <th className="px-3 py-2 font-medium">Key</th>
                  <th className="px-3 py-2 font-medium">Last active</th>
                  <th className="px-3 py-2 text-right font-medium">Duration</th>
                  <th className="px-3 py-2 text-right font-medium">Requests</th>
                  <th className="px-3 py-2 text-right font-medium">Sub-agents</th>
                  <th className="px-3 py-2 text-right font-medium">Tool calls</th>
                  <th className="px-3 py-2 text-right font-medium">Tokens</th>
                  <th className="py-2 pl-3 text-right font-medium">Cost</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr
                    key={s.sessionId}
                    tabIndex={0}
                    role="link"
                    onClick={() => navigate(`/session?id=${encodeURIComponent(s.sessionId)}`)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter')
                        void navigate(`/session?id=${encodeURIComponent(s.sessionId)}`);
                    }}
                    className="border-border hover:bg-bg-hover cursor-pointer border-b last:border-0"
                  >
                    <td className="text-text py-2 pr-3 font-mono" title={s.sessionId}>
                      {s.sessionId.length > 18 ? `${s.sessionId.slice(0, 18)}…` : s.sessionId}
                    </td>
                    <td className="text-text-secondary px-3">{s.apiKey ?? '—'}</td>
                    <td className="text-text-secondary px-3">
                      {formatTimeAgo(Math.max(0, Math.floor((Date.now() - s.endTime) / 1000)))}
                    </td>
                    <td className="text-text px-3 text-right tabular-nums">
                      {formatElapsed(s.endTime - s.startTime)}
                    </td>
                    <td className="text-text px-3 text-right tabular-nums">{s.requests}</td>
                    <td className="text-text-secondary px-3 text-right tabular-nums">{s.agents}</td>
                    <td className="text-text-secondary px-3 text-right tabular-nums">
                      {s.toolCalls}
                    </td>
                    <td className="text-text-secondary px-3 text-right tabular-nums">
                      {formatTokens(s.tokens)}
                    </td>
                    <td className="text-text pl-3 text-right tabular-nums">
                      {formatCost(s.costTotal)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </PageContainer>
    </>
  );
};
