import { describe, expect, it } from 'bun:test';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServerSetMember } from '@plexus/shared';

import { exposeMember, listUpstreamTools } from '../upstream';

const tools = [{ name: 'read' }, { name: 'write' }, { name: 'delete' }];

describe('exposeMember', () => {
  it('prefixes every item with the member prefix when no allowlist is set', () => {
    const member: McpServerSetMember = { server: 'home-assistant' };

    const exposed = exposeMember(member, tools, true);

    expect(exposed.map((entry) => entry.exportedName)).toEqual([
      'home_assistant_read',
      'home_assistant_write',
      'home_assistant_delete',
    ]);
  });

  it('keeps only allowlisted upstream names and exports them under the prefix', () => {
    const member: McpServerSetMember = { server: 'files', prefix: 'fs', tools: ['read', 'delete'] };

    const exposed = exposeMember(member, tools, true);

    expect(exposed.map((entry) => entry.exportedName)).toEqual(['fs_read', 'fs_delete']);
    expect(exposed.map((entry) => entry.item.name)).toEqual(['read', 'delete']);
  });

  it('ignores the allowlist when applyAllowlist is false', () => {
    const member: McpServerSetMember = { server: 'files', prefix: 'fs', tools: ['read'] };

    const exposed = exposeMember(member, tools, false);

    expect(exposed).toHaveLength(3);
  });
});

describe('listUpstreamTools', () => {
  it('collects every page by following nextCursor', async () => {
    const cursors: (string | undefined)[] = [];
    const pages: Record<string, { tools: { name: string }[]; nextCursor?: string }> = {
      start: { tools: [{ name: 'a' }], nextCursor: 'p2' },
      p2: { tools: [{ name: 'b' }], nextCursor: 'p3' },
      p3: { tools: [{ name: 'c' }] },
    };
    const client = {
      listTools: async ({ cursor }: { cursor?: string }) => {
        cursors.push(cursor);
        return pages[cursor ?? 'start'];
      },
    } as unknown as Client;

    const listed = await listUpstreamTools(client);

    expect(listed.map((tool) => tool.name)).toEqual(['a', 'b', 'c']);
    expect(cursors).toEqual([undefined, 'p2', 'p3']);
  });
});
