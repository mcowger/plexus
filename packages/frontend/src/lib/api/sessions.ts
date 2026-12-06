import type { SessionSummary } from '../../types/session';
import type { BackendResponse, UsageRecord } from '../../types/usage';
import { API_BASE, fetchWithAuth } from './core';

/** Upper bound for one session's requests; a single agent session rarely exceeds a few thousand. */
const MAX_SESSION_REQUESTS = 5000;

export interface SessionListParams {
  limit?: number;
  offset?: number;
  /** Only sessions whose last request is at or after this ISO timestamp. */
  startDate?: string;
  apiKey?: string;
}

export const getSessions = async (params: SessionListParams = {}): Promise<SessionSummary[]> => {
  const search = new URLSearchParams();
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  if (params.offset !== undefined) search.set('offset', String(params.offset));
  if (params.startDate) search.set('startDate', params.startDate);
  if (params.apiKey) search.set('apiKey', params.apiKey);

  const res = await fetchWithAuth(`${API_BASE}/v0/management/sessions?${search}`);
  if (!res.ok) throw new Error('Failed to fetch sessions');
  const body = (await res.json()) as BackendResponse<SessionSummary[]>;
  return body.data;
};

export const getSessionRequests = async (sessionId: string): Promise<UsageRecord[]> => {
  const search = new URLSearchParams({
    sessionId,
    sortBy: 'date',
    sortDir: 'asc',
    limit: String(MAX_SESSION_REQUESTS),
  });
  const res = await fetchWithAuth(`${API_BASE}/v0/management/usage?${search}`);
  if (!res.ok) throw new Error('Failed to fetch session requests');
  const body = (await res.json()) as BackendResponse<UsageRecord[]>;
  return body.data;
};
