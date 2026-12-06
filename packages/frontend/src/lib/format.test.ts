import { describe, expect, it } from 'bun:test';

import {
  formatClockOffset,
  formatCost,
  formatCostIn,
  formatElapsed,
  getEstimatedBytesPerToken,
  resolveProgressBytesPerToken,
} from './format';

describe('getEstimatedBytesPerToken', () => {
  it('returns ~140 B/token for Anthropic messages streaming', () => {
    expect(getEstimatedBytesPerToken({ incomingApiType: 'messages', isStreamed: true })).toBe(140);
    expect(
      getEstimatedBytesPerToken({ outgoingApiType: 'anthropic-messages', isStreamed: true })
    ).toBe(140);
    expect(getEstimatedBytesPerToken({ incomingApiType: 'oauth', isStreamed: true })).toBe(140);
  });

  it('returns ~215 B/token for OpenAI chat streaming', () => {
    expect(getEstimatedBytesPerToken({ incomingApiType: 'chat', isStreamed: true })).toBe(215);
    expect(
      getEstimatedBytesPerToken({ outgoingApiType: 'openai-completions', isStreamed: true })
    ).toBe(215);
    expect(
      getEstimatedBytesPerToken({ incomingApiType: 'openai-responses', isStreamed: true })
    ).toBe(200);
    expect(getEstimatedBytesPerToken({ incomingApiType: 'responses', isStreamed: true })).toBe(200);
    expect(getEstimatedBytesPerToken({ incomingApiType: 'antigravity', isStreamed: true })).toBe(
      215
    );
  });

  it('returns ~140 B/token for Gemini streaming', () => {
    expect(getEstimatedBytesPerToken({ incomingApiType: 'gemini', isStreamed: true })).toBe(140);
    expect(
      getEstimatedBytesPerToken({ outgoingApiType: 'google-generative-ai', isStreamed: true })
    ).toBe(140);
  });

  it('returns ~140 B/token default for generic streaming', () => {
    expect(getEstimatedBytesPerToken({ incomingApiType: 'raw', isStreamed: true })).toBe(140);
  });

  it('returns ~4.5 B/token for non-streamed responses', () => {
    expect(getEstimatedBytesPerToken({ incomingApiType: 'chat', isStreamed: false })).toBe(4.5);
  });
});

describe('resolveProgressBytesPerToken', () => {
  it('returns calibrated backend bytesPerToken when valid and marked calibrated', () => {
    expect(
      resolveProgressBytesPerToken(
        { isStreamed: true, bytesPerToken: 182.4, bytesPerTokenSource: 'calibrated' },
        { incomingApiType: 'messages' }
      )
    ).toEqual({ bytesPerToken: 182.4, isCalibrated: true });
  });

  it('returns backend bytesPerToken with isCalibrated false when source is default or omitted', () => {
    expect(
      resolveProgressBytesPerToken(
        { isStreamed: true, bytesPerToken: 200, bytesPerTokenSource: 'default' },
        { incomingApiType: 'openai-responses' }
      )
    ).toEqual({ bytesPerToken: 200, isCalibrated: false });

    expect(
      resolveProgressBytesPerToken(
        { isStreamed: true, bytesPerToken: 200 },
        { incomingApiType: 'openai-responses' }
      )
    ).toEqual({ bytesPerToken: 200, isCalibrated: false });
  });

  it('falls back to getEstimatedBytesPerToken when bytesPerToken is missing, non-positive, or non-finite', () => {
    for (const invalid of [undefined, null, 0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        resolveProgressBytesPerToken(
          { isStreamed: true, bytesPerToken: invalid, bytesPerTokenSource: 'calibrated' },
          { incomingApiType: 'chat' }
        )
      ).toEqual({ bytesPerToken: 215, isCalibrated: false });
    }

    expect(
      resolveProgressBytesPerToken(
        { isStreamed: false, bytesPerToken: null, bytesPerTokenSource: 'calibrated' },
        { incomingApiType: 'chat' }
      )
    ).toEqual({ bytesPerToken: 4.5, isCalibrated: false });
  });
});

describe('formatCostIn', () => {
  it('matches formatCost for USD at a rate of one', () => {
    for (const cost of [0, 0.00005, 0.0012, 0.01, 1234.5678]) {
      expect(formatCostIn(cost, { currency: 'USD', rate: 1 })).toBe(formatCost(cost));
    }
  });

  it('scales the USD value by the supplied rate', () => {
    expect(formatCostIn(2, { currency: 'USD', rate: 0.9 })).toBe('$1.8000');
  });

  it('uses the small-value threshold marker after conversion', () => {
    expect(formatCostIn(0.00005, { currency: 'USD', rate: 0.9 })).toBe('$<0.0001');
  });

  it('formats exactly zero as zero with the currency symbol', () => {
    expect(formatCostIn(0, { currency: 'USD', rate: 0.9 })).toBe('$0.0000');
  });

  it('applies a non-USD symbol in the locale currency position', () => {
    expect(formatCostIn(1.5, { currency: 'EUR', rate: 1, symbol: '€' })).toBe('€1.5000');
    expect(formatCostIn(1.5, { currency: 'EUR', rate: 1, symbol: 'EUR ' })).toBe('EUR 1.5000');
  });
});

describe('formatElapsed', () => {
  it('scales units from ms to minutes', () => {
    expect(formatElapsed(340)).toBe('340ms');
    expect(formatElapsed(2300)).toBe('2.3s');
    expect(formatElapsed(45_400)).toBe('45s');
    expect(formatElapsed(250_000)).toBe('4m 10s');
  });

  it('carries rounded-up seconds into the minute', () => {
    expect(formatElapsed(119_600)).toBe('2m 00s');
    expect(formatElapsed(59_600)).toBe('1m 00s');
  });
});

describe('formatClockOffset', () => {
  it('pads to mm:ss.s and lets minutes exceed 59', () => {
    expect(formatClockOffset(0)).toBe('00:00.0');
    expect(formatClockOffset(75_300)).toBe('01:15.3');
    expect(formatClockOffset(3_725_000)).toBe('62:05.0');
  });
});
