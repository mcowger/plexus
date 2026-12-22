import { describe, expect, test } from 'bun:test';

import { extractUsageFromReconstructed } from '../../services/inspectors/usage-logging';
import type { UsageRecord } from '../../types/usage';
import { calculateCosts } from '../calculate-costs';

const LOWER = { input_per_m: 1, output_per_m: 2, cached_per_m: 0.1, cache_write_per_m: 1.25 };
const UPPER = { input_per_m: 10, output_per_m: 20, cached_per_m: 1, cache_write_per_m: 12.5 };
const pricing = {
  source: 'defined',
  range: [
    { lower_bound: 0, upper_bound: 100_000, ...LOWER },
    { lower_bound: 100_001, upper_bound: Infinity, ...UPPER },
  ],
};

function bill(
  tokensInput: number,
  tokensCached: number,
  tokensCacheWrite: number,
  tokensOutput = 500
) {
  const record: Partial<UsageRecord> = {
    tokensInput,
    tokensCached,
    tokensCacheWrite,
    tokensOutput,
  };
  calculateCosts(record, pricing);
  return record;
}

describe('tiered pricing by total prompt length', () => {
  test('bills every token type at the upper-tier rate', () => {
    const record = bill(10_000, 95_000, 0);
    expect(record.costInput).toBe(0.1);
    expect(record.costCached).toBe(0.095);
    expect(record.costOutput).toBe(0.01);
    expect(record.costTotal).toBe(0.205);
  });

  test.each([
    ['uncached, at the bound', 100_000, 0, 0, LOWER],
    ['uncached, over the bound', 100_001, 0, 0, UPPER],
    ['reads, at the bound', 10_000, 90_000, 0, LOWER],
    ['reads, over the bound', 10_000, 90_001, 0, UPPER],
    ['writes, at the bound', 10_000, 0, 90_000, LOWER],
    ['writes, over the bound', 10_000, 0, 90_001, UPPER],
    ['mixed, at the bound', 10_000, 50_000, 40_000, LOWER],
    ['mixed, over the bound', 10_000, 50_000, 40_001, UPPER],
  ])('%s', (_name, input, cached, written, rates) => {
    const expected =
      (input * rates.input_per_m +
        cached * rates.cached_per_m +
        written * rates.cache_write_per_m +
        500 * rates.output_per_m) /
      1_000_000;
    expect(bill(input, cached, written).costTotal).toBeCloseTo(expected, 8);
  });

  test('bills prompts above a bounded last tier at that tier', () => {
    const record: Partial<UsageRecord> = { tokensInput: 10_000, tokensCached: 250_000 };
    calculateCosts(record, {
      source: 'defined',
      range: [
        { lower_bound: 100_001, upper_bound: 200_000, ...UPPER },
        { lower_bound: 0, upper_bound: 100_000, ...LOWER },
      ],
    });
    expect(record.costSource).toBe('defined');
    expect(record.costTotal).toBe(0.35);
  });

  test('ignores output tokens', () => {
    expect(bill(100_000, 0, 0, 50_000).costInput).toBe(0.1);
  });
});

describe('Anthropic Messages usage', () => {
  test.each([
    [10_000, LOWER],
    [10_001, UPPER],
  ])('counts cache reads and writes on top of %i input tokens', (input, rates) => {
    const usage = extractUsageFromReconstructed(
      {
        usage: {
          input_tokens: input,
          cache_read_input_tokens: 60_000,
          cache_creation_input_tokens: 30_000,
        },
      },
      'messages'
    )!;
    const record = bill(usage.inputTokens, usage.cachedTokens, usage.cacheWriteTokens, 0);
    expect(record.costTotal).toBeCloseTo(
      (input * rates.input_per_m + 60_000 * rates.cached_per_m + 30_000 * rates.cache_write_per_m) /
        1_000_000,
      8
    );
  });
});
