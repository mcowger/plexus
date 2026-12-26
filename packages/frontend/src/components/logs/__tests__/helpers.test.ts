import { describe, expect, it } from 'bun:test';

import { parseToolNames } from '../../../lib/sessions';
import {
  formatReasoningEffort,
  getAttemptIndicatorLabel,
  getDisplayApiTypeForIcon,
  getEffectiveTokensPerSec,
  getServiceTierDisplay,
  hasUpstreamRewrite,
  isDecisionsApiType,
} from '../helpers';

describe('formatReasoningEffort', () => {
  it('capitalizes known effort values', () => {
    expect(formatReasoningEffort('auto')).toBe('Auto');
    expect(formatReasoningEffort('off')).toBe('Off');
    expect(formatReasoningEffort('minimal')).toBe('Minimal');
    expect(formatReasoningEffort('low')).toBe('Low');
    expect(formatReasoningEffort('medium')).toBe('Medium');
    expect(formatReasoningEffort('high')).toBe('High');
    expect(formatReasoningEffort('xhigh')).toBe('Xhigh');
    expect(formatReasoningEffort('max')).toBe('Max');
  });

  it('returns null for missing, null, or empty effort', () => {
    expect(formatReasoningEffort(null)).toBeNull();
    expect(formatReasoningEffort(undefined)).toBeNull();
    expect(formatReasoningEffort('')).toBeNull();
  });
});

describe('isDecisionsApiType', () => {
  it('recognizes the decisions ingress type', () => {
    expect(isDecisionsApiType('decisions')).toBe(true);
  });

  it('recognizes decisions target protocols', () => {
    expect(isDecisionsApiType('systemone')).toBe(true);
    expect(isDecisionsApiType('openrouter-decisions')).toBe(true);
    expect(isDecisionsApiType('typesafe-decisions')).toBe(true);
  });

  it('ignores subtypes and casing', () => {
    expect(isDecisionsApiType('Decisions:V2')).toBe(true);
  });

  it('returns false for other and missing api types', () => {
    expect(isDecisionsApiType('embeddings')).toBe(false);
    expect(isDecisionsApiType('messages')).toBe(false);
    expect(isDecisionsApiType(undefined)).toBe(false);
    expect(isDecisionsApiType(null)).toBe(false);
  });
});

describe('getDisplayApiTypeForIcon', () => {
  it('maps raw apiType to gemini for agy passthrough logs', () => {
    expect(getDisplayApiTypeForIcon({ provider: 'antigravity', apiKey: '[Passthru]' }, 'raw')).toBe(
      'gemini'
    );
    expect(getDisplayApiTypeForIcon({ finalAttemptProvider: 'antigravity' }, 'raw')).toBe('gemini');
    expect(getDisplayApiTypeForIcon({ apiKey: '[Passthru]' }, 'raw')).toBe('gemini');
  });

  it('keeps raw apiType for non-agy raw passthrough logs', () => {
    expect(getDisplayApiTypeForIcon({ provider: 'openai', apiKey: 'my-key' }, 'raw')).toBe('raw');
  });

  it('returns non-raw apiTypes unchanged', () => {
    expect(getDisplayApiTypeForIcon({ provider: 'antigravity' }, 'messages')).toBe('messages');
    expect(getDisplayApiTypeForIcon({ provider: 'antigravity' }, null)).toBeNull();
    expect(getDisplayApiTypeForIcon({ provider: 'antigravity' }, undefined)).toBeUndefined();
  });
});

describe('getEffectiveTokensPerSec', () => {
  it('prefers persisted positive tokensPerSec when present', () => {
    expect(
      getEffectiveTokensPerSec({
        tokensPerSec: 123.4,
        tokensOutput: 100,
        tokensReasoning: 0,
        durationMs: 2000,
        ttftMs: 500,
        isStreamed: true,
      })
    ).toBe(123.4);
  });

  it('derives effective TPS excluding TTFT for streamed logs without persisted tokensPerSec', () => {
    const tps = getEffectiveTokensPerSec({
      tokensPerSec: undefined,
      tokensOutput: 98,
      tokensReasoning: 662,
      durationMs: 9800,
      ttftMs: 5500,
      isStreamed: true,
    });
    expect(tps).toBeCloseTo((760 / 4300) * 1000, 5);
  });

  it('derives TPS over full duration for non-streamed logs', () => {
    const tps = getEffectiveTokensPerSec({
      tokensOutput: 50,
      tokensReasoning: 50,
      durationMs: 2000,
      ttftMs: 2000,
      isStreamed: false,
    });
    expect(tps).toBeCloseTo(50, 5);
  });

  it('returns null when output tokens or generation time are non-positive', () => {
    expect(
      getEffectiveTokensPerSec({
        tokensOutput: 0,
        tokensReasoning: 0,
        durationMs: 2000,
        ttftMs: 500,
        isStreamed: true,
      })
    ).toBeNull();
    expect(
      getEffectiveTokensPerSec({
        tokensOutput: 10,
        durationMs: 1000,
        ttftMs: 1000,
        isStreamed: true,
      })
    ).toBeNull();
  });
});

describe('getAttemptIndicatorLabel', () => {
  it('omits the indicator for one attempt even when the model is rewritten upstream', () => {
    expect(getAttemptIndicatorLabel(1)).toBeNull();
  });

  it('labels actual retries by their attempt count', () => {
    expect(getAttemptIndicatorLabel(3)).toBe('3x');
  });

  it('omits the indicator when the attempt count is missing', () => {
    expect(getAttemptIndicatorLabel()).toBeNull();
  });
});

describe('getServiceTierDisplay', () => {
  it('returns null when no tier metadata is present', () => {
    expect(getServiceTierDisplay({})).toBeNull();
    expect(getServiceTierDisplay({ serviceTier: null, requestedServiceTier: null })).toBeNull();
  });

  it('hides a provider-reported actual tier when the request did not ask for one', () => {
    expect(getServiceTierDisplay({ serviceTier: 'default' })).toBeNull();
    expect(getServiceTierDisplay({ serviceTier: 'priority', serviceTierRaw: 'fast' })).toBeNull();
  });

  it.each([
    'scale',
    'reserved',
    'performance',
    'deferred',
    'unknown',
    'constructor',
    '__proto__',
    'toString',
    'hasOwnProperty',
  ])('does not map the unlisted %s tier to an icon', (tier) => {
    expect(getServiceTierDisplay({ requestedServiceTier: tier })).toBeNull();
  });

  it('falls back to a mapped actual icon when the requested tier is unmapped', () => {
    const tier = getServiceTierDisplay({
      requestedServiceTier: 'scale',
      serviceTier: 'priority',
    });
    expect(tier?.tier).toBe('priority');
    expect(tier?.actualTier).toBeUndefined();
    expect(tier?.label).toBe('Requested service tier: Scale; actual service tier: Priority');
  });

  it('keeps the requested icon and reports an unmapped actual tier accessibly', () => {
    const tier = getServiceTierDisplay({
      requestedServiceTier: 'priority',
      serviceTier: 'scale',
    });
    expect(tier?.tier).toBe('priority');
    expect(tier?.actualTier).toBeUndefined();
    expect(tier?.label).toBe('Requested service tier: Priority; actual service tier: Scale');
    expect(tier?.tooltip).toContain('Actual tier: Scale');
  });

  it.each([
    ['flex', 'flex'],
    ['priority', 'priority'],
    ['ultrafast', 'ultrafast'],
    ['default', 'default'],
    ['auto', 'auto'],
  ] as const)('maps the requested %s tier to %s', (requested, expected) => {
    const tier = getServiceTierDisplay({ requestedServiceTier: requested });
    expect(tier?.tier).toBe(expected);
    expect(tier?.actualTier).toBeUndefined();
  });

  it('shows requested and actual icons when the supported tiers differ', () => {
    const tier = getServiceTierDisplay({
      serviceTier: 'priority',
      requestedServiceTier: 'flex',
      serviceTierRaw: 'fast',
      requestedServiceTierRaw: 'standard',
    });
    expect(tier?.tier).toBe('flex');
    expect(tier?.actualTier).toBe('priority');
    expect(tier?.label).toBe('Requested service tier: Flex; actual service tier: Priority');
    expect(tier?.tooltip).toContain('Actual tier: Priority');
    expect(tier?.tooltip).toContain('Native value: fast');
    expect(tier?.tooltip).toContain('Requested tier: Flex');
    expect(tier?.tooltip).toContain('Requested native value: standard');
  });

  it('labels a matching actual tier as the service tier', () => {
    const tier = getServiceTierDisplay({
      requestedServiceTier: 'priority',
      serviceTier: 'priority',
    });
    expect(tier?.tier).toBe('priority');
    expect(tier?.actualTier).toBeUndefined();
    expect(tier?.label).toBe('Service tier: Priority');
    expect(tier?.tooltip).toContain('Requested tier: Priority (matched)');
  });

  it('says requested-only in the label when the actual tier was not reported', () => {
    const tier = getServiceTierDisplay({
      requestedServiceTier: 'priority',
      requestedServiceTierRaw: 'fast',
    });
    expect(tier?.tier).toBe('priority');
    expect(tier?.actualTier).toBeUndefined();
    expect(tier?.label).toBe('Requested service tier: Priority');
    expect(tier?.tooltip).toContain('Requested tier: Priority');
    expect(tier?.tooltip).toContain('Requested native value: fast');
    expect(tier?.tooltip).toContain('Actual tier not reported');
  });
});

describe('hasUpstreamRewrite', () => {
  it('compares the upstream model to the final route model', () => {
    expect(
      hasUpstreamRewrite({
        finalAttemptModel: 'route-model',
        selectedModelName: 'selected-model',
        upstreamModel: 'upstream-model',
      })
    ).toBe(true);
  });

  it('falls back to the selected model when no final route model is available', () => {
    expect(
      hasUpstreamRewrite({
        selectedModelName: 'route-model',
        upstreamModel: 'upstream-model',
      })
    ).toBe(true);
  });

  it('returns false when the upstream model is missing or unchanged', () => {
    expect(hasUpstreamRewrite({ finalAttemptModel: 'route-model' })).toBe(false);
    expect(
      hasUpstreamRewrite({
        finalAttemptModel: 'route-model',
        upstreamModel: 'route-model',
      })
    ).toBe(false);
  });
});

describe('parseToolNames', () => {
  it('keeps only string names and tolerates bad stored values', () => {
    expect(parseToolNames('["read",1,null,"bash"]')).toEqual(['read', 'bash']);
    for (const stored of [null, undefined, '', '{oops', '{"a":1}']) {
      expect(parseToolNames(stored)).toEqual([]);
    }
  });
});
