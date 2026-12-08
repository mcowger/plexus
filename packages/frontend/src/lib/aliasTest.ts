import type { Alias } from './api';

const ALIAS_TEST_API_TYPES: Record<NonNullable<Alias['type']>, string[] | null> = {
  text: ['chat'],
  embeddings: ['embeddings'],
  image: ['images'],
  decisions: ['decisions'],
  speech: ['speech'],
  // The probe endpoint cannot test transcriptions: it needs an audio file upload.
  transcriptions: null,
};

/** API types to probe for an alias type, or null when the alias cannot be tested inline. */
export const getAliasTestApiTypes = (type: Alias['type']): string[] | null =>
  ALIAS_TEST_API_TYPES[type ?? 'text'];
