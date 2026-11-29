import { bigint, boolean, integer, pgTable, serial, text, uniqueIndex } from 'drizzle-orm/pg-core';

import { mcpServers } from './mcp-servers';

export const mcpServerSets = pgTable('mcp_server_sets', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description'),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const mcpServerSetMembers = pgTable(
  'mcp_server_set_members',
  {
    id: serial('id').primaryKey(),
    setId: integer('set_id')
      .notNull()
      .references(() => mcpServerSets.id, { onDelete: 'cascade' }),
    serverId: integer('server_id')
      .notNull()
      .references(() => mcpServers.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    prefix: text('prefix'),
    toolAllowlist: text('tool_allowlist'), // JSON: string[]
  },
  (table) => ({
    setServerUnique: uniqueIndex('idx_mcp_server_set_members_set_server').on(
      table.setId,
      table.serverId
    ),
  })
);
