import { describe, expect, it } from 'bun:test';

import { resolveSessionIdentity } from '../session-identity';

const ROOT = '3f1c9a52-7d0e-4b0a-9a55-0c1e5d2f8a11';
const OTHER = 'b7e2d3c4-1a5f-4c6b-8d9e-2f3a4b5c6d7e';

describe('resolveSessionIdentity', () => {
  it('reads the Claude Code session header and no agent for the main agent', () => {
    expect(resolveSessionIdentity({ 'x-claude-code-session-id': ROOT })).toEqual({
      sessionId: ROOT,
      agentSessionId: null,
    });
  });

  it('attributes Claude Code sub-agent requests to the agent id under the root session', () => {
    expect(
      resolveSessionIdentity({
        'x-claude-code-session-id': ROOT,
        'x-claude-code-agent-id': 'agent-explore-1',
      })
    ).toEqual({ sessionId: ROOT, agentSessionId: 'agent-explore-1' });
  });

  it('falls back to the JSON user_id in the body for Claude Code without the header', () => {
    const body = {
      metadata: { user_id: JSON.stringify({ device_id: 'd', account_uuid: '', session_id: ROOT }) },
    };
    expect(resolveSessionIdentity({}, body).sessionId).toBe(ROOT);
  });

  it('falls back to the legacy user_id string in the body', () => {
    const body = { metadata: { user_id: `user_abc123_account_def456_session_${ROOT}` } };
    expect(resolveSessionIdentity({}, body).sessionId).toBe(ROOT);
  });

  it('prefers the header over the body', () => {
    const body = { metadata: { user_id: JSON.stringify({ session_id: OTHER }) } };
    expect(resolveSessionIdentity({ 'x-claude-code-session-id': ROOT }, body).sessionId).toBe(ROOT);
  });

  it('reads the Codex hyphenated session-id and treats a different thread-id as the agent', () => {
    expect(resolveSessionIdentity({ 'session-id': ROOT, 'thread-id': ROOT })).toEqual({
      sessionId: ROOT,
      agentSessionId: null,
    });
    expect(resolveSessionIdentity({ 'session-id': ROOT, 'thread-id': OTHER })).toEqual({
      sessionId: ROOT,
      agentSessionId: OTHER,
    });
  });

  it('reads the legacy underscore Codex header', () => {
    expect(resolveSessionIdentity({ session_id: ROOT }).sessionId).toBe(ROOT);
  });

  it('groups omp sub-agents under the parent: x-session-id is the root, its own id is the agent', () => {
    expect(
      resolveSessionIdentity({ 'x-session-id': ROOT, 'x-claude-code-session-id': OTHER })
    ).toEqual({ sessionId: ROOT, agentSessionId: OTHER });
  });

  it('reads OpenCode session headers', () => {
    expect(resolveSessionIdentity({ 'x-opencode-session': ROOT }).sessionId).toBe(ROOT);
    expect(resolveSessionIdentity({ 'x-session-affinity': ROOT }).sessionId).toBe(ROOT);
  });

  it('never treats the per-request x-client-request-id as a session', () => {
    expect(resolveSessionIdentity({ 'x-client-request-id': OTHER })).toEqual({
      sessionId: null,
      agentSessionId: null,
    });
  });

  it('takes the first value of a repeated header and trims it', () => {
    expect(resolveSessionIdentity({ 'x-session-id': [`  ${ROOT} `, OTHER] }).sessionId).toBe(ROOT);
  });

  it('ignores empty and oversized ids', () => {
    expect(resolveSessionIdentity({ 'x-session-id': '   ' }).sessionId).toBeNull();
    expect(resolveSessionIdentity({ 'x-session-id': 'x'.repeat(256) }).sessionId).toBeNull();
  });

  it('reports no agent when no session is identified', () => {
    expect(resolveSessionIdentity({ 'x-claude-code-agent-id': 'agent-1' })).toEqual({
      sessionId: null,
      agentSessionId: null,
    });
  });

  it('survives malformed bodies', () => {
    expect(resolveSessionIdentity({}, { metadata: { user_id: '{not json' } }).sessionId).toBeNull();
    expect(resolveSessionIdentity({}, { metadata: 'nope' }).sessionId).toBeNull();
    expect(resolveSessionIdentity({}, null).sessionId).toBeNull();
  });
});
