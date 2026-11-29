import {
  getMcpSetMemberPrefix,
  McpServerSetConfigSchema,
  mcpSetPrefixesConflict,
} from '@plexus/shared';
import type { McpServerSetConfig, McpServerToolsResponse } from '@plexus/shared';

const SET_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]{1,62}$/;
const RESERVED_SET_NAMES = ['plexus'];

export interface McpSetDraftMember {
  server: string;
  /** Empty string uses the default prefix. */
  prefix: string;
  /** Upstream tool allowlist. Undefined exposes every tool. */
  tools?: string[];
}

export interface McpSetDraft {
  description: string;
  enabled: boolean;
  members: McpSetDraftMember[];
}

export type McpSetToolsState =
  | { status: 'loading' }
  | { status: 'loaded'; tools: McpServerToolsResponse['tools'] }
  | { status: 'error'; error: string };

export function draftFromConfig(config: McpServerSetConfig | null): McpSetDraft {
  return {
    description: config?.description ?? '',
    enabled: config?.enabled ?? true,
    members: (config?.members ?? []).map((member) => ({
      server: member.server,
      prefix: member.prefix ?? '',
      tools: member.tools,
    })),
  };
}

export function validateSetName(
  name: string,
  serverNames: string[],
  setNames: string[]
): string | null {
  if (!SET_NAME_PATTERN.test(name)) {
    return 'Use 2-63 lowercase letters, numbers, hyphens, or underscores, starting with a letter or number';
  }
  if (RESERVED_SET_NAMES.includes(name)) return `'${name}' is reserved`;
  if (serverNames.includes(name)) return `'${name}' is already used by an MCP server`;
  if (setNames.includes(name)) return `A server set named '${name}' already exists`;
  return null;
}

/** Prefix collisions between members, which the server also rejects. */
export function prefixConflicts(members: McpSetDraftMember[]): string[] {
  const prefixes = members.map((member) =>
    getMcpSetMemberPrefix({ server: member.server, prefix: member.prefix.trim() || undefined })
  );
  const errors: string[] = [];
  prefixes.forEach((prefix, i) => {
    for (let j = i + 1; j < prefixes.length; j++) {
      if (mcpSetPrefixesConflict(prefix, prefixes[j])) {
        errors.push(`${members[i].server} and ${members[j].server} export the same prefix`);
      }
    }
  });
  return errors;
}

/** Validates the draft with the shared schema and returns the PUT body, or readable errors. */
export function buildSetConfig(
  draft: McpSetDraft
): { config: McpServerSetConfig } | { errors: string[] } {
  if (draft.members.length === 0) return { errors: ['Add at least one server to the set'] };

  const emptyAllowlists = draft.members.filter((member) => member.tools?.length === 0);
  if (emptyAllowlists.length > 0) {
    return {
      errors: emptyAllowlists.map(
        (member) => `${member.server}: select at least one tool, or choose All tools`
      ),
    };
  }

  const conflicts = prefixConflicts(draft.members);
  if (conflicts.length > 0) return { errors: conflicts };

  const parsed = McpServerSetConfigSchema.safeParse({
    enabled: draft.enabled,
    description: draft.description.trim() || undefined,
    members: draft.members.map((member) => ({
      server: member.server,
      prefix: member.prefix.trim() || undefined,
      tools: member.tools,
    })),
  });
  if (!parsed.success) {
    return {
      errors: parsed.error.issues.map((issue) => {
        const [root, index] = issue.path;
        if (root === 'members' && typeof index === 'number') {
          return `${draft.members[index]?.server ?? 'member'}: ${issue.message}`;
        }
        return issue.message;
      }),
    };
  }
  return { config: parsed.data };
}

/** Names a member exports: the allowlist, the fetched tools, or a wildcard when unknown. */
export function exportedToolNames(
  member: McpSetDraftMember,
  state: McpSetToolsState | undefined
): string[] {
  const prefix = getMcpSetMemberPrefix({
    server: member.server,
    prefix: member.prefix.trim() || undefined,
  });
  if (member.tools) return member.tools.map((tool) => `${prefix}_${tool}`);
  if (state?.status === 'loaded') return state.tools.map((tool) => `${prefix}_${tool.name}`);
  return [`${prefix}_*`];
}

export function parseToolNames(text: string): string[] {
  return text
    .split(',')
    .map((tool) => tool.trim())
    .filter(Boolean);
}
