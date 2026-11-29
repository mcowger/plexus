import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type {
  McpServerSetMember,
  McpServerToolsResponse,
  McpSetTool,
  McpSetToolsPreview,
} from '@plexus/shared';

import { getConfig } from '../../config';
import { connectMcpUpstream, exposeMember, listUpstreamTools } from './upstream';

interface MemberPreview {
  tools: McpSetTool[];
  error?: string;
  stale?: { server: string; tools: string[] };
}

async function previewMember(member: McpServerSetMember): Promise<MemberPreview> {
  let client: Client | undefined;
  try {
    client = await connectMcpUpstream(member.server);
    const upstreamTools = await listUpstreamTools(client);
    const upstreamNames = new Set(upstreamTools.map((tool) => tool.name));
    const missing = (member.tools ?? []).filter((name) => !upstreamNames.has(name));
    const tools = exposeMember(member, upstreamTools, true).map(({ exportedName, item }) => ({
      name: exportedName,
      server: member.server,
      upstream_name: item.name,
      title: item.title,
      description: item.description,
    }));
    return {
      tools,
      stale: missing.length > 0 ? { server: member.server, tools: missing } : undefined,
    };
  } catch (error) {
    return { tools: [], error: (error as Error).message };
  } finally {
    await client?.close().catch(() => undefined);
  }
}

export async function previewMcpSetTools(name: string): Promise<McpSetToolsPreview> {
  // Admins preview a set before enabling it, so the enabled flag is not applied here.
  const set = getConfig().mcpServerSets?.[name];
  if (!set) throw new Error(`MCP set '${name}' not found`);

  const members = await Promise.all(set.members.map(previewMember));
  const preview: McpSetToolsPreview = { tools: [], errors: [], stale_allowlist: [] };
  set.members.forEach((member, index) => {
    const result = members[index]!;
    preview.tools.push(...result.tools);
    if (result.error !== undefined)
      preview.errors.push({ server: member.server, error: result.error });
    if (result.stale) preview.stale_allowlist.push(result.stale);
  });
  return preview;
}

export async function listMcpServerTools(
  serverName: string
): Promise<McpServerToolsResponse['tools']> {
  const client = await connectMcpUpstream(serverName);
  try {
    const tools = await listUpstreamTools(client);
    return tools.map(({ name, title, description }) => ({ name, title, description }));
  } finally {
    await client.close().catch(() => undefined);
  }
}
