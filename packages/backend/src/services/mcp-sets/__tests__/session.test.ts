import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { McpServerSetConfig } from '@plexus/shared';

import { McpSetSession } from '../session';
import {
  configureMcp,
  connectClient,
  type FakeUpstream,
  sessionFetch,
  startFakeUpstream,
  toolNames,
  waitFor,
} from './fixtures';

// `alpha` exposes only `search` (allowlist); `beta` uses prefix `b` and exposes everything.
const SET: McpServerSetConfig = {
  enabled: true,
  members: [
    { server: 'alpha', tools: ['search'] },
    { server: 'beta', prefix: 'b' },
  ],
};

let alpha: FakeUpstream;
let beta: FakeUpstream;
let session: McpSetSession | undefined;
let client: Client | undefined;

async function openSession(): Promise<Client> {
  session = await McpSetSession.open('home', SET, 'key-a', {});
  client = await connectClient(
    new StreamableHTTPClientTransport(new URL('http://session.local/mcp'), {
      fetch: sessionFetch(session),
    })
  );
  return client;
}

beforeEach(() => {
  alpha = startFakeUpstream(['search', 'admin_wipe']);
  beta = startFakeUpstream(['search', 'write']);
  configureMcp({ alpha: alpha.url, beta: beta.url }, { home: SET });
});

afterEach(async () => {
  await session?.close();
  await client?.close();
  session = undefined;
  client = undefined;
  alpha.stop();
  beta.stop();
});

describe('McpSetSession', () => {
  it('merges allowlisted tools from each member under their prefixes', async () => {
    const downstream = await openSession();

    expect(await toolNames(downstream)).toEqual(['alpha_search', 'b_search', 'b_write']);
  });

  it('routes an allowlisted call to its owner with the prefix stripped', async () => {
    const downstream = await openSession();

    const alphaResult = await downstream.callTool({
      name: 'alpha_search',
      arguments: { q: 'x' },
    });
    expect(alphaResult.content).toEqual([{ type: 'text', text: 'search:{"q":"x"}' }]);
    expect(alpha.hits.get('search')).toBe(1);
    expect(beta.hits.size).toBe(0);

    await downstream.callTool({ name: 'b_search', arguments: {} });
    expect(beta.hits.get('search')).toBe(1);
    expect(alpha.hits.get('search')).toBe(1);
  });

  it('rejects a hidden tool without invoking the upstream handler', async () => {
    const downstream = await openSession();

    await expect(downstream.callTool({ name: 'alpha_admin_wipe' })).rejects.toThrow(/Unknown tool/);
    expect(alpha.hits.get('admin_wipe') ?? 0).toBe(0);
  });

  it('skips a member that is down at initialize and adds its tools once it recovers', async () => {
    beta.setDown(true);
    const downstream = await openSession();

    expect(await toolNames(downstream)).toEqual(['alpha_search']);
    const alphaResult = await downstream.callTool({ name: 'alpha_search', arguments: {} });
    expect(alphaResult.content).toEqual([{ type: 'text', text: 'search:{}' }]);

    beta.setDown(false);

    expect(await toolNames(downstream)).toEqual(['alpha_search', 'b_search', 'b_write']);
    await downstream.callTool({ name: 'b_write', arguments: { v: 1 } });
    expect(beta.hits.get('write')).toBe(1);
  });

  it('refreshes the merged list after an upstream tools/list_changed', async () => {
    const downstream = await openSession();
    expect(await toolNames(downstream)).toEqual(['alpha_search', 'b_search', 'b_write']);

    const { promise: notified, resolve: onToolListChanged } = Promise.withResolvers<void>();
    downstream.setNotificationHandler(ToolListChangedNotificationSchema, () => onToolListChanged());
    await waitFor(() => beta.streamsOpened() > 0);

    await beta.addTool('extra');
    await beta.removeTool('write');

    await waitFor(async () => {
      const names = await toolNames(downstream);
      return names.join(',') === 'alpha_search,b_extra,b_search';
    });
    await notified;
    expect(await toolNames(downstream)).toEqual(['alpha_search', 'b_extra', 'b_search']);
  });
});
