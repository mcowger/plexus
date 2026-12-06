import { ArrowLeft, RefreshCw } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { PageContainer } from '../components/layout/PageContainer';
import { PageHeader } from '../components/layout/PageHeader';
import { SessionInspector } from '../components/sessions/SessionInspector';
import { SessionTimeline } from '../components/sessions/SessionTimeline';
import { SessionTranscript } from '../components/sessions/SessionTranscript';
import { Kpi, percent, useFormatCost } from '../components/sessions/shared';
import { ToolTable } from '../components/sessions/ToolTable';
import { Button } from '../components/ui/Button';
import { CopyButton } from '../components/ui/CopyButton';
import { EmptyState } from '../components/ui/EmptyState';
import { api } from '../lib/api';
import { formatElapsed, formatTokens } from '../lib/format';
import { analyzeSession, type SessionSpan } from '../lib/sessions';
import type { UsageRecord } from '../types/usage';

export const SessionDetail: React.FC = () => {
  const sessionId = useSearchParams()[0].get('id') ?? '';
  const formatCost = useFormatCost();
  const [records, setRecords] = useState<UsageRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<SessionSpan | null>(null);

  const load = useCallback(async () => {
    // An empty id would make the backend's sessionId filter a no-op and return every request.
    if (!sessionId) {
      setRecords([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setRecords(await api.getSessionRequests(sessionId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load session');
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setSelected(null);
    setRecords(null);
    void load();
  }, [load]);

  const analysis = useMemo(() => (records ? analyzeSession(records) : null), [records]);
  const apiKey = records?.[0]?.apiKey;

  return (
    <>
      <PageHeader
        title="Session"
        subtitle={
          <span className="inline-flex items-center gap-1">
            {apiKey ? `${apiKey} · ` : ''}
            <span className="font-mono">{sessionId}</span>
            <CopyButton value={sessionId} label="Copy session id" size="sm" />
          </span>
        }
        actions={
          <>
            <Link
              to="/sessions"
              className="text-text-secondary hover:bg-bg-hover hover:text-text inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium no-underline"
            >
              <ArrowLeft size={14} />
              All sessions
            </Link>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<RefreshCw size={14} />}
              isLoading={loading}
              onClick={() => void load()}
            >
              Refresh
            </Button>
          </>
        }
      />
      <PageContainer>
        {error && <p className="text-danger text-sm">{error}</p>}
        {!error && !analysis && loading && (
          <p className="text-text-secondary text-sm">Loading session...</p>
        )}
        {!error && records && !analysis && (
          <EmptyState
            title="No requests in this session"
            description="The session id has no recorded requests, or they belong to another API key."
          />
        )}
        {analysis && (
          <div className="flex flex-col gap-4">
            <div className="border-border grid grid-cols-2 gap-x-6 gap-y-4 border-b pb-4 md:grid-cols-5 2xl:grid-cols-10">
              <Kpi label="Wall time" value={formatElapsed(analysis.stats.wallMs)} />
              <Kpi
                label="Model time"
                value={formatElapsed(analysis.stats.modelMs)}
                sub={`${percent(analysis.stats.modelMs, analysis.stats.wallMs)} of wall`}
              />
              <Kpi
                label="Tool time"
                estimated
                value={formatElapsed(analysis.stats.toolMs)}
                sub={`${percent(analysis.stats.toolMs, analysis.stats.wallMs)} of wall`}
              />
              <Kpi
                label="Idle"
                estimated
                value={formatElapsed(analysis.stats.idleMs)}
                sub={`${percent(analysis.stats.idleMs, analysis.stats.wallMs)} of wall`}
              />
              <Kpi label="Turns" value={analysis.stats.turns} />
              <Kpi label="Requests" value={analysis.stats.requests} />
              <Kpi label="Tool calls" value={analysis.stats.toolCalls} />
              <Kpi label="Agents" value={analysis.stats.agents} />
              <Kpi label="Tokens" value={formatTokens(analysis.stats.tokens)} />
              <Kpi label="Cost" value={formatCost(analysis.stats.cost)} />
            </div>

            <SessionTimeline analysis={analysis} selected={selected} onSelect={setSelected} />

            {selected && (
              <SessionInspector
                analysis={analysis}
                span={selected}
                onClear={() => setSelected(null)}
              />
            )}

            <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
              <SessionTranscript analysis={analysis} selected={selected} onSelect={setSelected} />
              <ToolTable aggregates={analysis.toolAggregates} />
            </div>
          </div>
        )}
      </PageContainer>
    </>
  );
};
