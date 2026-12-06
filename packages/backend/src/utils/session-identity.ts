import { isRecord } from './is-record';

type Headers = Record<string, string | string[] | undefined>;

export interface SessionIdentity {
  /** Root conversation id, shared by every request (including sub-agents) in the conversation. */
  sessionId: string | null;
  /** Sub-agent id when the request came from an agent other than the root session. */
  agentSessionId: string | null;
}

const MAX_ID_LENGTH = 255;

/**
 * Headers that carry the conversation id, in priority order. Only ids a client
 * sets for its whole conversation belong here; `x-client-request-id` is
 * per-request for most clients and is deliberately excluded.
 *
 * - `x-session-id`: omp. It carries the PARENT session for sub-agents, so it
 *   must outrank omp's own `X-Claude-Code-Session-Id`.
 * - `session-id` / `session_id`: Codex CLI (hyphenated since the rename).
 * - `x-claude-code-session-id`: Claude Code (v2.1.86+).
 * - `x-opencode-session`, `x-session-affinity`: OpenCode.
 * - `x-multi-turn-session-id`, `x-client-session-id`: other multi-turn clients (Copilot CLI).
 */
const SESSION_HEADERS = [
  'x-session-id',
  'session-id',
  'session_id',
  'x-claude-code-session-id',
  'x-opencode-session',
  'x-session-affinity',
  'x-multi-turn-session-id',
  'x-client-session-id',
] as const;

/**
 * Headers that identify the sub-agent making a request, in priority order. The
 * first value that differs from the root session id wins.
 *
 * - `x-claude-code-agent-id`: Claude Code sub-agents (absent on the main agent).
 * - `thread-id`: Codex CLI thread.
 * - the session headers: omp sends a sub-agent's own id in
 *   `X-Claude-Code-Session-Id` while `x-session-id` stays on the parent.
 */
const AGENT_HEADERS = [
  'x-claude-code-agent-id',
  'thread-id',
  'x-claude-code-session-id',
  'session-id',
  'session_id',
] as const;

function readHeader(headers: Headers, name: string): string | null {
  const raw = headers[name];
  return cleanId(Array.isArray(raw) ? raw[0] : raw);
}

function cleanId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_ID_LENGTH ? trimmed : null;
}

/**
 * Claude Code before v2.1.86 sends no session header; the id lives in
 * `metadata.user_id`, either a JSON object with `session_id` or the legacy
 * `user_<hash>_account_<id>_session_<uuid>` string.
 */
function claudeCodeSessionFromBody(body: unknown): string | null {
  if (!isRecord(body) || !isRecord(body.metadata)) return null;
  const userId = body.metadata.user_id;
  if (typeof userId !== 'string') return null;
  if (userId.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(userId);
      return isRecord(parsed) ? cleanId(parsed.session_id) : null;
    } catch {
      return null;
    }
  }
  return cleanId(/_session_(.+)$/.exec(userId)?.[1]);
}

export function resolveSessionIdentity(headers: Headers, body?: unknown): SessionIdentity {
  let sessionId: string | null = null;
  for (const name of SESSION_HEADERS) {
    sessionId = readHeader(headers, name);
    if (sessionId) break;
  }
  sessionId ??= claudeCodeSessionFromBody(body);
  if (!sessionId) return { sessionId: null, agentSessionId: null };

  let agentSessionId: string | null = null;
  for (const name of AGENT_HEADERS) {
    const candidate = readHeader(headers, name);
    if (candidate && candidate !== sessionId) {
      agentSessionId = candidate;
      break;
    }
  }
  return { sessionId, agentSessionId };
}
