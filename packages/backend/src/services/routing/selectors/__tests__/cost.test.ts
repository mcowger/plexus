import { describe, expect, it, mock } from 'bun:test';

import { EnrichedModelTarget } from '../base';
import { CostSelector } from '../cost';

describe('CostSelector', () => {
  const selector = new CostSelector();

  it('should return null for empty targets', () => {
    expect(selector.select([])).toBeNull();
  });

  it('should return the single target if only one exists', () => {
    const targets: EnrichedModelTarget[] = [
      {
        provider: 'p1',
        model: 'm1',
        route: {
          modelConfig: {
            pricing: {
              source: 'simple',
              input: 1.0,
              output: 2.0,
            },
          },
        },
      },
    ];
    expect(selector.select(targets)).toEqual(targets[0] || null);
  });

  it('should select the cheapest target with simple pricing', () => {
    const targets: EnrichedModelTarget[] = [
      {
        provider: 'p1',
        model: 'm1',
        route: {
          modelConfig: {
            pricing: {
              source: 'simple',
              input: 5.0,
              output: 10.0,
            },
          },
        },
      },
      {
        provider: 'p2',
        model: 'm2',
        route: {
          modelConfig: {
            pricing: {
              source: 'simple',
              input: 1.0,
              output: 2.0,
            },
          },
        },
      },
      {
        provider: 'p3',
        model: 'm3',
        route: {
          modelConfig: {
            pricing: {
              source: 'simple',
              input: 3.0,
              output: 6.0,
            },
          },
        },
      },
    ];
    const selected = selector.select(targets);
    expect(selected).toBe(targets[1] ?? null); // p2/m2 is cheapest
  });

  it('should handle targets with no pricing information', () => {
    const targets: EnrichedModelTarget[] = [
      {
        provider: 'p1',
        model: 'm1',
        route: {
          modelConfig: {
            pricing: {
              source: 'simple',
              input: 5.0,
              output: 10.0,
            },
          },
        },
      },
      {
        provider: 'p2',
        model: 'm2',
      },
    ];
    const selected = selector.select(targets);
    expect(selected).toBe(targets[1] ?? null); // p2/m2 has no pricing (cost 0)
  });

  it('should handle default pricing', () => {
    const targets: EnrichedModelTarget[] = [
      {
        provider: 'p1',
        model: 'm1',
        route: {
          modelConfig: {
            pricing: {
              source: 'default',
              input: 2.0,
              output: 4.0,
            },
          },
        },
      },
      {
        provider: 'p2',
        model: 'm2',
        route: {
          modelConfig: {
            pricing: {
              source: 'simple',
              input: 1.0,
              output: 2.0,
            },
          },
        },
      },
    ];
    const selected = selector.select(targets);
    expect(selected).toBe(targets[1] ?? null); // p2/m2 is cheaper
  });

  describe('tiered pricing', () => {
    const target = (provider: string, pricing: object): EnrichedModelTarget => ({
      provider,
      model: 'm',
      route: { modelConfig: { pricing } },
    });
    const tiered = target('tiered', {
      source: 'defined',
      range: [
        { lower_bound: 0, upper_bound: 100_000, input_per_m: 1, output_per_m: 1 },
        { lower_bound: 100_001, upper_bound: Infinity, input_per_m: 10, output_per_m: 10 },
      ],
    });
    const flat = target('flat', { source: 'simple', input: 5, output: 5 });

    it.each([
      [100_000, 'tiered'],
      [100_001, 'flat'],
    ])('picks the cheapest target for a %i-token prompt', (promptTokens, provider) => {
      expect(selector.select([tiered, flat], () => promptTokens)?.provider).toBe(provider);
    });

    it('does not treat a prompt above a bounded last tier as free', () => {
      const bounded = target('bounded', {
        source: 'defined',
        range: [{ lower_bound: 0, upper_bound: 200_000, input_per_m: 10, output_per_m: 10 }],
      });
      expect(selector.select([bounded, flat], () => 250_000)?.provider).toBe('flat');
    });

    it('uses the simulated prompt length when no estimate is available', () => {
      expect(selector.select([tiered, flat])?.provider).toBe('tiered');
      expect(selector.select([tiered, flat], () => 0)?.provider).toBe('tiered');
    });

    it('does not estimate the prompt for flat pricing', () => {
      const estimate = mock(() => 100_001);
      selector.select([flat], estimate);
      expect(estimate).not.toHaveBeenCalled();
    });
  });
});
