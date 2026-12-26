import { describe, expect, it } from 'bun:test';

import { formatLogCost } from '../helpers';
import {
  DEFAULT_HIDDEN_LOG_ITEMS,
  parseCostDecimals,
  parseHiddenLogItems,
  showsIdColumn,
  showsLogItem,
} from '../viewPrefs';

describe('parseHiddenLogItems', () => {
  it('falls back to the defaults when nothing valid is stored', () => {
    for (const stored of [null, '', '{oops', '{"cost":true}', 'null']) {
      expect(parseHiddenLogItems(stored)).toEqual(DEFAULT_HIDDEN_LOG_ITEMS);
    }
  });

  it('toggles values away from their default, ignoring unknown and locked IDs', () => {
    const hidden = parseHiddenLogItems('["cost","ids.session","model","status","gone",7]');
    expect(hidden.has('cost')).toBe(true);
    expect(hidden.has('ids.session')).toBe(false);
    expect(hidden.size).toBe(DEFAULT_HIDDEN_LOG_ITEMS.size);
  });

  it('adds the identifier column only once one of its values is shown', () => {
    expect(showsIdColumn(parseHiddenLogItems(null))).toBe(false);
    expect(showsIdColumn(parseHiddenLogItems('["ids.sourceIp"]'))).toBe(true);
    expect(showsIdColumn(parseHiddenLogItems('["ids.sourceIp","ids"]'))).toBe(false);
  });
});

describe('showsLogItem', () => {
  it('hides every value of a hidden column', () => {
    const hidden = parseHiddenLogItems('["perf","tokens.input"]');
    expect(showsLogItem(hidden, 'perf.duration')).toBe(false);
    expect(showsLogItem(hidden, 'tokens.input')).toBe(false);
    expect(showsLogItem(hidden, 'tokens.output')).toBe(true);
  });
});

describe('cost rounding', () => {
  const usd = { currency: 'USD', rate: 1, symbol: '$', decimals: 6 };

  it('always rounds up, including tiny costs', () => {
    expect(formatLogCost(0.000185, usd, 4)).toBe('$0.0002');
    expect(formatLogCost(0.0000001, usd, 2)).toBe('$0.01');
    expect(formatLogCost(1.231, usd, 2)).toBe('$1.24');
  });

  it('leaves exact values and zero alone despite float noise', () => {
    expect(formatLogCost(1.1, usd, 2)).toBe('$1.10');
    expect(formatLogCost(0.0003, usd, 4)).toBe('$0.0003');
    expect(formatLogCost(0, usd, 2)).toBe('$0.00');
  });

  it('rounds after currency conversion', () => {
    expect(formatLogCost(1, { ...usd, rate: 0.901 }, 2)).toBe('$0.91');
  });

  it('keeps the exact value when rounding is off or the stored value is invalid', () => {
    expect(formatLogCost(0.000185, usd, parseCostDecimals('9'))).toBe('$0.000185');
    expect(parseCostDecimals('3')).toBe(3);
  });
});
