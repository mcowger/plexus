import { integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

import { mcpServers } from './mcp-servers';

export const mcpServerSets = sqliteTable('mcp_server_sets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  description: text('description'),
  enabled: integer('enabled').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const mcpServerSetMembers = sqliteTable(
  'mcp_server_set_members',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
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
