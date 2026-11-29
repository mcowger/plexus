import type { McpServerSetConfig } from '@plexus/shared';

import { getConfig } from '../../config';

export function getMcpSetConfig(name: string): McpServerSetConfig | null {
  const set = getConfig().mcpServerSets?.[name];
  if (!set?.enabled) return null;
  return set;
}
