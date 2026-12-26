import { bigint, index, pgTable, serial, text } from 'drizzle-orm/pg-core';

export const oauthEvents = pgTable(
  'oauth_events',
  {
    id: serial('id').primaryKey(),
    provider: text('provider').notNull(),
    accountId: text('account_id').notNull(),
    event: text('event').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(), // Epoch milliseconds
    expiresAt: bigint('expires_at', { mode: 'number' }), // Epoch milliseconds
    retryAt: bigint('retry_at', { mode: 'number' }), // Epoch milliseconds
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
