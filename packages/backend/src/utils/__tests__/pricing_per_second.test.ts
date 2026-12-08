import { describe, expect, test } from 'bun:test';

import type { UsageRecord } from '../../types/usage';
import { calculateCosts } from '../calculate-costs';

const amount = 0.1;

function costOf(
  pricing: Parameters<typeof calculateCosts>[1],
  units: Parameters<typeof calculateCosts>[4],
  discount?: number
): Partial<UsageRecord> {
  const record: Partial<UsageRecord> = {};
  calculateCosts(record, pricing, discount, undefined, units);
  return record;
}

describe('calculateCosts - per_second pricing', () => {
  test('charges seconds times the flat amount when no rate table is given', () => {
    const record = costOf({ source: 'per_second', amount }, { seconds: 5 });

    expect(record.costTotal).toBeCloseTo(0.5, 8);
    expect(record.costInput).toBeCloseTo(0.5, 8);
  });

  test('picks the rate matching resolution case-insensitively', () => {
    const record = costOf(
      {
        source: 'per_second',
        amount,
        rates: [
          { resolution: '720p', amount: 0.05 },
          { resolution: '1080P', amount: 0.2 },
        ],
      },
      { seconds: 4, resolution: '1080p' }
    );

    expect(record.costTotal).toBeCloseTo(0.8, 8);
  });

  test('the most specific matching rate wins regardless of order', () => {
    const record = costOf(
      {
        source: 'per_second',
        amount,
        rates: [{ amount: 0.3 }, { resolution: '720p', amount: 0.9 }],
      },
      { seconds: 2, resolution: '720p' }
    );

    expect(record.costTotal).toBeCloseTo(1.8, 8);
  });

  test('equally specific matching rates fall back to the first listed', () => {
    const record = costOf(
      {
        source: 'per_second',
        amount,
        rates: [
          { resolution: '720p', amount: 0.4 },
          { resolution: '720p', amount: 0.9 },
        ],
      },
      { seconds: 2, resolution: '720p' }
    );

    expect(record.costTotal).toBeCloseTo(0.8, 8);
  });

  test('audio-specific rates only apply when the audio flag matches', () => {
    const pricing = {
      source: 'per_second' as const,
      amount,
      rates: [
        { resolution: '1080p', audio: true, amount: 0.5 },
        { resolution: '1080p', audio: false, amount: 0.3 },
      ],
    };

    expect(
      costOf(pricing, { seconds: 10, resolution: '1080p', hasAudio: true }).costTotal
    ).toBeCloseTo(5, 8);
    expect(costOf(pricing, { seconds: 10, resolution: '1080p' }).costTotal).toBeCloseTo(3, 8);
  });

  test('falls back to the flat amount when no rate matches', () => {
    const record = costOf(
      {
        source: 'per_second',
        amount,
        rates: [{ resolution: '4k', amount: 1 }],
      },
      { seconds: 3, resolution: '720p' }
    );

    expect(record.costTotal).toBeCloseTo(0.3, 8);
  });

  test('applies the provider discount to the per-second charge', () => {
    const record = costOf({ source: 'per_second', amount }, { seconds: 10 }, 0.25);

    expect(record.costTotal).toBeCloseTo(0.75, 8);
  });

  test('charges nothing when no units are reported, but still tags the cost source', () => {
    const record = costOf({ source: 'per_second', amount }, undefined);

    expect(record.costTotal).toBe(0);
    expect(record.costSource).toBe('per_second');
  });

  test('records seconds and the chosen rate in cost metadata', () => {
    const record = costOf(
      {
        source: 'per_second',
        amount,
        rates: [{ resolution: '720p', amount: 0.05 }],
      },
      { seconds: 6, resolution: '720p' }
    );

    expect(record.costSource).toBe('per_second');
    expect(JSON.parse(record.costMetadata ?? '{}')).toMatchObject({
      seconds: 6,
      rate: 0.05,
      resolution: '720p',
      has_audio: false,
    });
  });
});
