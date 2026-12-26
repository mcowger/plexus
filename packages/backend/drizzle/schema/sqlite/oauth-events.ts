import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const oauthEvents = sqliteTable(
  'oauth_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    provider: text('provider').notNull(),
    accountId: text('account_id').notNull(),
    event: text('event').notNull(),
    createdAt: integer('created_at').notNull(), // Epoch milliseconds
    expiresAt: integer('expires_at'), // Epoch milliseconds
    retryAt: integer('retry_at'), // Epoch milliseconds
    reason: text('reason'), // Short machine code, never free-form error text
  },
  (table) => ({
    providerAccountIdx: index('idx_oauth_events_provider_account').on(
      table.provider,
      table.accountId,
      table.id
    ),
  })
);
