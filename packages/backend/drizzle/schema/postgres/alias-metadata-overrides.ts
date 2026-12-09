import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  unique,
} from 'drizzle-orm/pg-core';

import { modelAliases } from './model-aliases';

export const aliasMetadataOverrides = pgTable(
  'alias_metadata_overrides',
  {
    id: serial('id').primaryKey(),
    aliasId: integer('alias_id')
      .notNull()
      .references(() => modelAliases.id, { onDelete: 'cascade' }),
    name: text('name'),
    shortName: text('short_name'),
    description: text('description'),
    contextLength: integer('context_length'),
    pricingPrompt: text('pricing_prompt'),
    pricingCompletion: text('pricing_completion'),
    pricingInputCacheRead: text('pricing_input_cache_read'),
    pricingInputCacheWrite: text('pricing_input_cache_write'),
    pricingTiers: jsonb('pricing_tiers').$type<
      Array<{
        input_tokens_above: number;
        prompt?: string;
        completion?: string;
        input_cache_read?: string;
        input_cache_write?: string;
      }>
    >(),
    architectureInputModalities: jsonb('architecture_input_modalities').$type<string[]>(),
    architectureOutputModalities: jsonb('architecture_output_modalities').$type<string[]>(),
    architectureTokenizer: text('architecture_tokenizer'),
    supportedParameters: jsonb('supported_parameters').$type<string[]>(),
    topProviderContextLength: integer('top_provider_context_length'),
    topProviderMaxCompletionTokens: integer('top_provider_max_completion_tokens'),
    imageSupportedParameters: jsonb('image_supported_parameters').$type<
      Record<
        string,
        | { type: 'enum'; values: string[] }
        | { type: 'range'; min: number; max: number }
        | { type: 'boolean' }
      >
    >(),
    imageSupportsStreaming: boolean('image_supports_streaming'),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (table) => ({
    aliasUnique: unique('uq_alias_metadata_overrides').on(table.aliasId),
  })
);
