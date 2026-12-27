import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const meterSnapshots = sqliteTable(
  'meter_snapshots',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    checkerId: text('checker_id').notNull(),
    checkerType: text('checker_type').notNull(),
    provider: text('provider').notNull(),
    meterKey: text('meter_key').notNull(),
    kind: text('kind').notNull(), // 'balance' | 'allowance'
    unit: text('unit').notNull(),
    label: text('label').notNull(),
    group: text('group'),
    scope: text('scope'),
    exhaustionThreshold: real('exhaustion_threshold'),
    modelScope: text('model_scope'),
    limit: real('limit'),
    used: real('used'),
    remaining: real('remaining'),
    utilizationState: text('utilization_state').notNull(), // 'reported' | 'unknown' | 'not_applicable'
    utilizationPercent: real('utilization_percent'),
    status: text('status').notNull(),
    periodValue: integer('period_value'),
    periodUnit: text('period_unit'),
    periodCycle: text('period_cycle'),
    resetsAt: integer('resets_at', { mode: 'timestamp_ms' }),
    success: integer('success', { mode: 'boolean' }).notNull().default(true),
    errorMessage: text('error_message'),
    checkedAt: integer('checked_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => ({
    checkerMeterCheckedIdx: index('idx_meter_checker_meter_checked').on(
      table.checkerId,
      table.meterKey,
      table.checkedAt
    ),
    providerCheckedIdx: index('idx_meter_provider_checked').on(table.provider, table.checkedAt),
    checkedAtIdx: index('idx_meter_checked_at').on(table.checkedAt),
  })
);
