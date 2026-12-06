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
 * Explicit identity headers, for Plexus agent plugins that can set request headers.
 * `x-plexus-session-id` is the ROOT conversation id; `x-plexus-agent-id` is this agent's own id
 * and is absent for the root agent. Separate from the clients' native headers so Plexus never
 * changes what a client sends for prompt-cache routing (omp reuses `x-session-id` as its cache
 * key).
 */
export const PLEXUS_SESSION_HEADER = 'x-plexus-session-id';
export const PLEXUS_AGENT_HEADER = 'x-plexus-agent-id';

/**
 * Same identity as the headers above, carried in the request body as
 * `{ "x_plexus": { "session_id": "...", "agent_id": "..." } }`. For clients whose plugin API can
 * change the request body but not its headers (omp). Read and removed by `takeSessionIdentity`.
 */
export const PLEXUS_BODY_FIELD = 'x_plexus';

function explicitIdentity(sessionId: string, agentId: string | null): SessionIdentity {
  return { sessionId, agentSessionId: agentId && agentId !== sessionId ? agentId : null };
}

/**
 * Headers that carry the conversation id, in priority order. Only ids a client
 * sets for its whole conversation belong here; `x-client-request-id` is
 * per-request for most clients and is deliberately excluded.
 *
 * - `x-session-id`: omp, which sends the same id in `X-Claude-Code-Session-Id`. Sub-agents, the
 *   advisor and title generation each use their own id (omp 19.4.1), so each is its own session.
 *   Listed first so a parent id wins if omp ever sends one here.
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
 * - the session headers: a client may send a sub-agent's own id in one of them while another
 *   stays on a parent id. omp's source allows this (`x-session-id` falls back to a parent
 *   session id), but omp 19.4.1 was observed sending the same id in both, so its sub-agents
 *   are not linked to a parent and appear as separate sessions.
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
  // A Plexus agent plugin states the root session and the agent outright. That is authoritative:
  // the client's own headers below can carry per-agent or per-request ids that would split a
  // conversation (omp does this), so they are not consulted at all once the plugin has spoken.
  const explicitSession = readHeader(headers, PLEXUS_SESSION_HEADER);
  if (explicitSession) {
    return explicitIdentity(explicitSession, readHeader(headers, PLEXUS_AGENT_HEADER));
  }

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

/**
 * Removes the plugin's stamp from a parsed request body and returns the identity it carries.
 * Always strips, even when the stamp is unusable: the field is Plexus-internal and must never
 * reach a transformer, debug capture, or an upstream provider.
 */
function takePlexusStamp(body: unknown): SessionIdentity | null {
  if (!isRecord(body) || !(PLEXUS_BODY_FIELD in body)) return null;
  const stamp = body[PLEXUS_BODY_FIELD];
  delete body[PLEXUS_BODY_FIELD];
  if (!isRecord(stamp)) return null;
  const sessionId = cleanId(stamp.session_id);
  return sessionId ? explicitIdentity(sessionId, cleanId(stamp.agent_id)) : null;
}

/**
 * Like {@link resolveSessionIdentity}, but also honors the body stamp and removes it from `body`
 * in place. Call it first thing in a route that forwards a parsed body, before anything reads the
 * body. An explicit `x-plexus-session-id` header still outranks the stamp.
 */
export function takeSessionIdentity(headers: Headers, body: unknown): SessionIdentity {
  const stamp = takePlexusStamp(body);
  if (stamp && !readHeader(headers, PLEXUS_SESSION_HEADER)) return stamp;
  return resolveSessionIdentity(headers, body);
}
