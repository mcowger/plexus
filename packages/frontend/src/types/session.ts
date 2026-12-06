/** One row of GET /v0/management/sessions: aggregates over requests sharing a client session id. */
export interface SessionSummary {
  sessionId: string;
  apiKey: string | null;
  requests: number;
  /** Distinct sub-agent ids seen in the session, not counting the root agent. */
  agents: number;
  startTime: number;
  endTime: number;
  costTotal: number;
  tokens: number;
  toolCalls: number;
}
