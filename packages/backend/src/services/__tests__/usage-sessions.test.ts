import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeDatabase, getDatabase, getSchema, initializeDatabase } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { UsageStorageService } from '../observability/usage-storage';
import { QuotaScheduler } from '../quota/quota-scheduler';

const BASE = Date.UTC(2026, 11, 6, 3, 0, 0);

function row(requestId: string, overrides: Record<string, unknown>): any {
  const startTime = (overrides.startTime as number | undefined) ?? BASE;
  return {
    requestId,
    date: new Date(startTime).toISOString(),
    incomingApiType: 'messages',
    startTime,
    durationMs: 1000,
    isStreamed: true,
    responseStatus: 'success',
    createdAt: startTime,
    ...overrides,
  };
}

describe('usage sessions', () => {
  let storage: UsageStorageService;

  beforeEach(async () => {
    await closeDatabase();
    process.env.DATABASE_URL = process.env.PLEXUS_TEST_DB_URL ?? process.env.DATABASE_URL;
    initializeDatabase(process.env.DATABASE_URL);
    await runMigrations();
    await (getDatabase() as any).delete((getSchema() as any).requestUsage);
    storage = new UsageStorageService();

    await storage.saveRequest(
      row('a1', {
        sessionId: 'sess-a',
        apiKey: 'key-1',
        startTime: BASE,
        durationMs: 2000,
        costTotal: 0.5,
        tokensInput: 10,
        tokensOutput: 20,
        tokensCached: 100,
        tokensCacheWrite: 5,
        toolCallsCount: 2,
        toolNames: JSON.stringify(['Read', 'Bash']),
      })
    );
    await storage.saveRequest(
      row('a2', {
        sessionId: 'sess-a',
        agentSessionId: 'agent-x',
        apiKey: 'key-1',
        startTime: BASE + 10_000,
        durationMs: 3000,
        costTotal: 0.25,
        tokensInput: 1,
        tokensOutput: 2,
        toolCallsCount: 1,
      })
    );
    await storage.saveRequest(
      row('a3', {
        sessionId: 'sess-a',
        agentSessionId: 'agent-x',
        apiKey: 'key-1',
        startTime: BASE + 20_000,
        durationMs: 500,
      })
    );
    await storage.saveRequest(
      row('b1', { sessionId: 'sess-b', apiKey: 'key-2', startTime: BASE + 60_000 })
    );
    await storage.saveRequest(row('none', { sessionId: null, apiKey: 'key-1' }));
  });

  afterEach(async () => {
    await QuotaScheduler.getInstance().stop();
    await closeDatabase();
  });

  it('aggregates one summary per session, newest activity first, skipping requests without a session', async () => {
    const sessions = await storage.getSessions({}, { limit: 10, offset: 0 });

    expect(sessions.map((s) => s.sessionId)).toEqual(['sess-b', 'sess-a']);
    const a = sessions[1]!;
    expect(a).toMatchObject({
      apiKey: 'key-1',
      requests: 3,
      agents: 1,
      startTime: BASE,
      endTime: BASE + 20_500,
      toolCalls: 3,
      tokens: 138,
    });
    expect(a.costTotal).toBeCloseTo(0.75, 6);
  });

  it('scopes to an exact api key and to a last-activity window without trimming aggregates', async () => {
    expect(
      (
        await storage.getSessions(
          { apiKey: 'key-1', apiKeyMatch: 'exact' },
          { limit: 10, offset: 0 }
        )
      ).map((s) => s.sessionId)
    ).toEqual(['sess-a']);

    const recent = await storage.getSessions(
      { activeAfter: BASE + 30_000 },
      { limit: 10, offset: 0 }
    );
    expect(recent.map((s) => s.sessionId)).toEqual(['sess-b']);

    // sess-a's last request starts at BASE+20s; the window must keep all 3 of its requests.
    const straddling = await storage.getSessions(
      { activeAfter: BASE + 15_000, activeBefore: BASE + 25_000 },
      { limit: 10, offset: 0 }
    );
    expect(straddling).toHaveLength(1);
    expect(straddling[0]).toMatchObject({ sessionId: 'sess-a', requests: 3 });
  });

  it('pages sessions', async () => {
    const page = await storage.getSessions({}, { limit: 1, offset: 1 });
    expect(page.map((s) => s.sessionId)).toEqual(['sess-a']);
  });

  it("returns a session's requests in order with agent and tool names", async () => {
    const { data } = await storage.getUsage(
      { sessionId: 'sess-a' },
      { limit: 100, offset: 0, sortBy: 'date', sortDir: 'asc' }
    );

    expect(data.map((r) => r.requestId)).toEqual(['a1', 'a2', 'a3']);
    expect(data.map((r) => r.agentSessionId)).toEqual([null, 'agent-x', 'agent-x']);
    expect(JSON.parse(data[0]!.toolNames!)).toEqual(['Read', 'Bash']);
  });

  it('persists the session on in-flight rows before the request completes', async () => {
    await storage.emitStarted({
      requestId: 'inflight',
      sessionId: 'sess-live',
      agentSessionId: 'agent-y',
      startTime: BASE + 120_000,
      date: new Date(BASE + 120_000).toISOString(),
      incomingApiType: 'messages',
    });

    const { data } = await storage.getUsage({ sessionId: 'sess-live' }, { limit: 10, offset: 0 });
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ agentSessionId: 'agent-y', responseStatus: 'pending' });
  });
});
