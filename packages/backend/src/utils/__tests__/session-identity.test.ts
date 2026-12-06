import { describe, expect, it } from 'bun:test';

import { resolveSessionIdentity, takeSessionIdentity } from '../session-identity';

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

  it('treats an omp request with the same id in both headers as the root agent', () => {
    expect(
      resolveSessionIdentity({ 'x-session-id': ROOT, 'x-claude-code-session-id': ROOT })
    ).toEqual({ sessionId: ROOT, agentSessionId: null });
  });

  it('treats a differing X-Claude-Code-Session-Id as the agent when x-session-id names a parent', () => {
    expect(
      resolveSessionIdentity({ 'x-session-id': ROOT, 'x-claude-code-session-id': OTHER })
    ).toEqual({ sessionId: ROOT, agentSessionId: OTHER });
  });

  describe('explicit Plexus plugin headers', () => {
    const SCOUT = 'c3a1f0d2-9e4b-4a77-8b21-5d6e7f809a0b';

    it('uses x-plexus-session-id as the root and x-plexus-agent-id as the agent', () => {
      expect(
        resolveSessionIdentity({ 'x-plexus-session-id': ROOT, 'x-plexus-agent-id': SCOUT })
      ).toEqual({ sessionId: ROOT, agentSessionId: SCOUT });
    });

    it('reports no agent for the root agent, which sends no agent id', () => {
      expect(resolveSessionIdentity({ 'x-plexus-session-id': ROOT })).toEqual({
        sessionId: ROOT,
        agentSessionId: null,
      });
    });

    it('does not report the root session as its own agent', () => {
      expect(
        resolveSessionIdentity({ 'x-plexus-session-id': ROOT, 'x-plexus-agent-id': ROOT })
      ).toEqual({ sessionId: ROOT, agentSessionId: null });
    });

    it('overrides the per-agent ids omp puts in its own headers, so sub-agents join the root session', () => {
      expect(
        resolveSessionIdentity({
          'x-plexus-session-id': ROOT,
          'x-plexus-agent-id': SCOUT,
          'x-session-id': SCOUT,
          'x-claude-code-session-id': SCOUT,
        })
      ).toEqual({ sessionId: ROOT, agentSessionId: SCOUT });
    });

    it('ignores differing client headers when the plugin names no agent', () => {
      // omp's auxiliary requests carry a task name in the legacy headers; the plugin said "root".
      expect(
        resolveSessionIdentity({
          'x-plexus-session-id': ROOT,
          'x-session-id': 'RegulatoryKrill',
          'x-claude-code-session-id': 'RegulatoryKrill',
        })
      ).toEqual({ sessionId: ROOT, agentSessionId: null });
    });

    it('ignores an agent id sent without a session id and falls back to the client headers', () => {
      expect(
        resolveSessionIdentity({ 'x-plexus-agent-id': SCOUT, 'x-claude-code-session-id': ROOT })
      ).toEqual({ sessionId: ROOT, agentSessionId: null });
    });

    it('ignores blank explicit values', () => {
      expect(
        resolveSessionIdentity({ 'x-plexus-session-id': '  ', 'x-session-id': ROOT }).sessionId
      ).toBe(ROOT);
    });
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

describe('takeSessionIdentity', () => {
  const SCOUT = 'c3a1f0d2-9e4b-4a77-8b21-5d6e7f809a0b';

  it('reads the body stamp and removes it, leaving every other field intact', () => {
    const body: Record<string, unknown> = {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      x_plexus: { session_id: ROOT, agent_id: SCOUT },
    };

    expect(takeSessionIdentity({}, body)).toEqual({ sessionId: ROOT, agentSessionId: SCOUT });
    expect(body).toEqual({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  });

  it('reports no agent for the root agent', () => {
    expect(takeSessionIdentity({}, { x_plexus: { session_id: ROOT } })).toEqual({
      sessionId: ROOT,
      agentSessionId: null,
    });
  });

  it('lets the stamp override the per-agent ids omp puts in its own headers', () => {
    expect(
      takeSessionIdentity(
        { 'x-session-id': SCOUT, 'x-claude-code-session-id': SCOUT },
        { x_plexus: { session_id: ROOT, agent_id: SCOUT } }
      )
    ).toEqual({ sessionId: ROOT, agentSessionId: SCOUT });
  });

  it('lets an explicit x-plexus-session-id header outrank the stamp, but still removes the stamp', () => {
    const body: Record<string, unknown> = { x_plexus: { session_id: OTHER } };
    expect(takeSessionIdentity({ 'x-plexus-session-id': ROOT }, body)).toEqual({
      sessionId: ROOT,
      agentSessionId: null,
    });
    expect(body).toEqual({});
  });

  it.each([
    ['a non-object stamp', 'nope'],
    ['a stamp without a session id', { agent_id: SCOUT }],
    ['a blank session id', { session_id: '  ' }],
    ['an oversized session id', { session_id: 'x'.repeat(256) }],
  ])('removes %s and falls back to the client headers', (_label, stamp) => {
    const body: Record<string, unknown> = { model: 'm', x_plexus: stamp };
    expect(takeSessionIdentity({ 'x-claude-code-session-id': ROOT }, body)).toEqual({
      sessionId: ROOT,
      agentSessionId: null,
    });
    expect(body).toEqual({ model: 'm' });
  });

  it('does not report the root session as its own agent', () => {
    expect(
      takeSessionIdentity({}, { x_plexus: { session_id: ROOT, agent_id: ROOT } }).agentSessionId
    ).toBeNull();
  });

  it('tolerates bodies that cannot carry a stamp', () => {
    expect(takeSessionIdentity({ 'x-session-id': ROOT }, null).sessionId).toBe(ROOT);
    expect(takeSessionIdentity({ 'x-session-id': ROOT }, 'raw text').sessionId).toBe(ROOT);
    expect(takeSessionIdentity({}, [1, 2]).sessionId).toBeNull();
  });

  it('still resolves Claude Code from the body when there is no stamp', () => {
    const body = { metadata: { user_id: JSON.stringify({ session_id: ROOT }) } };
    expect(takeSessionIdentity({}, body).sessionId).toBe(ROOT);
  });
});
