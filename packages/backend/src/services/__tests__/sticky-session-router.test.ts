import { beforeEach, describe, expect, test } from 'bun:test';

import { registerSpy } from '../../../test/test-utils';
import { setConfigForTesting } from '../../config';
import { Router } from '../routing/router';
import { StickySessionManager } from '../routing/sticky-session-manager';
import { CooldownManager } from '../runtime/cooldown-manager';

function configWithThreeTargets(): any {
  return {
    providers: {
      p1: {
        type: 'openai',
        api_base_url: 'http://localhost',
        enabled: true,
        models: { m1: { pricing: { source: 'simple', input: 1, output: 1 } } },
      },
      p2: {
        type: 'openai',
        api_base_url: 'http://localhost',
        enabled: true,
        models: { m2: { pricing: { source: 'simple', input: 1, output: 1 } } },
      },
      p3: {
        type: 'openai',
        api_base_url: 'http://localhost',
        enabled: true,
        models: { m3: { pricing: { source: 'simple', input: 1, output: 1 } } },
      },
    },
    models: {
      'sticky-alias': {
        selector: 'in_order',
        sticky_session: true,
        targets: [
          { provider: 'p1', model: 'm1' },
          { provider: 'p2', model: 'm2' },
          { provider: 'p3', model: 'm3' },
        ],
      },
    },
    keys: {},
  };
}

describe('Router sticky_session integration', () => {
  beforeEach(() => {
    StickySessionManager.getInstance().clear();
    // Default: all targets healthy, in submitted order.
    registerSpy(CooldownManager.getInstance(), 'filterHealthyTargets').mockImplementation(
      async (targets: any[]) => targets
    );
  });

  test('hoists the sticky target to position 0 when present and healthy', async () => {
    setConfigForTesting(configWithThreeTargets() as any);

    StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:abc', 'p3', 'm3');

    const result = await Router.resolveCandidates('sticky-alias', 'chat', 'm:abc');

    expect(result).toHaveLength(3);
    expect(result[0]?.provider).toBe('p3');
    expect(result[0]?.model).toBe('m3');
    // The other two targets are still in the candidate list for failover.
    const remaining = result.slice(1).map((r) => `${r.provider}/${r.model}`);
    expect(remaining).toContain('p1/m1');
    expect(remaining).toContain('p2/m2');
  });

  test.each([
    ['target_group', ['p1', 'p3', 'p2']],
    [true, ['p3', 'p1', 'p2']],
    [false, ['p1', 'p2', 'p3']],
  ] satisfies [boolean | string, string[]][])(
    'respects sticky_session=%s when the primary recovers',
    async (mode, recovered) => {
      const cfg = configWithThreeTargets();
      const alias = cfg.models['sticky-alias'];
      const [primary, ...fallback] = alias.targets;
      cfg.models['sticky-alias'] = {
        sticky_session: mode,
        target_groups: [
          { name: 'primary', selector: 'in_order', targets: [primary] },
          { name: 'fallback', selector: 'in_order', targets: fallback },
        ],
      };
      StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:abc', 'p3', 'm3');

      cfg.providers.p1.enabled = false;
      setConfigForTesting(cfg);
      const down = await Router.resolveCandidates('sticky-alias', 'chat', 'm:abc');
      expect(down.map((r) => r.provider)).toEqual(mode ? ['p3', 'p2'] : ['p2', 'p3']);
      cfg.providers.p1.enabled = true;
      setConfigForTesting(cfg);
      const up = await Router.resolveCandidates('sticky-alias', 'chat', 'm:abc');
      expect(up.map((r) => r.provider)).toEqual(recovered);
    }
  );

  test('does not hoist when sticky_session flag is disabled on the alias', async () => {
    const cfg = configWithThreeTargets();
    cfg.models['sticky-alias'].sticky_session = false;
    setConfigForTesting(cfg as any);

    StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:abc', 'p3', 'm3');

    const result = await Router.resolveCandidates('sticky-alias', 'chat', 'm:abc');

    // Selector is 'in_order', so default ordering puts p1 first.
    expect(result[0]?.provider).toBe('p1');
  });

  test('does not hoist when no session key is provided (single-turn request)', async () => {
    setConfigForTesting(configWithThreeTargets() as any);

    StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:abc', 'p3', 'm3');

    const result = await Router.resolveCandidates('sticky-alias', 'chat', null);

    expect(result[0]?.provider).toBe('p1');
  });

  test('falls back to normal ordering when sticky pick is on cooldown', async () => {
    setConfigForTesting(configWithThreeTargets() as any);

    // p3 is unhealthy — gets filtered out.
    registerSpy(CooldownManager.getInstance(), 'filterHealthyTargets').mockImplementation(
      async (targets: any[]) => targets.filter((t: any) => t.provider !== 'p3')
    );

    StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:abc', 'p3', 'm3');

    const result = await Router.resolveCandidates('sticky-alias', 'chat', 'm:abc');

    expect(result).toHaveLength(2);
    // p3 isn't a candidate, so normal selector order wins (p1 first).
    expect(result[0]?.provider).toBe('p1');
  });

  test('filters incompatible API subtype targets before sticky-session hoisting', async () => {
    const cfg = configWithThreeTargets();
    cfg.providers.p1.models.m1.access_via = ['responses'];
    cfg.providers.p2.models.m2.access_via = [{ type: 'responses', subtype: 'lite' }];
    cfg.providers.p3.models.m3.access_via = ['chat'];
    setConfigForTesting(cfg as any);

    // Sticky entry points at p1, but p1 only supports base Responses. A
    // Responses Lite request must not be pinned there before selection.
    StickySessionManager.getInstance().set('sticky-alias', 'responses:lite', 'm:abc', 'p1', 'm1');

    const result = await Router.resolveCandidates('sticky-alias', 'responses:lite', 'm:abc');

    expect(result.map((r) => `${r.provider}/${r.model}`)).toEqual(['p2/m2']);
  });

  test('falls back to normal ordering when sticky pick no longer exists in alias targets', async () => {
    setConfigForTesting(configWithThreeTargets() as any);

    // Stored target points at a provider that is no longer in the alias config.
    StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:abc', 'removed', 'gone');

    const result = await Router.resolveCandidates('sticky-alias', 'chat', 'm:abc');

    expect(result).toHaveLength(3);
    expect(result[0]?.provider).toBe('p1');
  });

  test('alias isolation: sticky entry for one alias does not affect another', async () => {
    const cfg = configWithThreeTargets();
    cfg.models['other-alias'] = {
      selector: 'in_order',
      sticky_session: true,
      targets: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
      ],
    } as any;
    setConfigForTesting(cfg as any);

    StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:abc', 'p3', 'm3');

    const result = await Router.resolveCandidates('other-alias', 'chat', 'm:abc');

    // Same session key, different alias → no hoist.
    expect(result[0]?.provider).toBe('p1');
  });

  test('different session keys on the same alias route independently (no cross-session leak)', async () => {
    setConfigForTesting(configWithThreeTargets() as any);

    StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:session-A', 'p3', 'm3');

    // Lookup with a DIFFERENT session key on the same alias — must not hoist p3.
    const result = await Router.resolveCandidates('sticky-alias', 'chat', 'm:session-B');

    expect(result[0]?.provider).toBe('p1');
    // The session-A entry is untouched and still hoists when looked up.
    const resultA = await Router.resolveCandidates('sticky-alias', 'chat', 'm:session-A');
    expect(resultA[0]?.provider).toBe('p3');
  });

  test('same alias and session route independently by API type', async () => {
    setConfigForTesting(configWithThreeTargets() as any);

    StickySessionManager.getInstance().set('sticky-alias', 'responses', 'm:abc', 'p3', 'm3');

    const chatResult = await Router.resolveCandidates('sticky-alias', 'chat', 'm:abc');
    expect(chatResult[0]?.provider).toBe('p1');

    const responsesResult = await Router.resolveCandidates('sticky-alias', 'responses', 'm:abc');
    expect(responsesResult[0]?.provider).toBe('p3');
  });

  test('uses canonical alias name for sticky lookup when called via additional_alias', async () => {
    const cfg = configWithThreeTargets();
    cfg.models['sticky-alias'].additional_aliases = ['nickname'] as any;
    setConfigForTesting(cfg as any);

    // Sticky entry was stored under the canonical name.
    StickySessionManager.getInstance().set('sticky-alias', 'chat', 'm:abc', 'p3', 'm3');

    const result = await Router.resolveCandidates('nickname', 'chat', 'm:abc');

    expect(result[0]?.provider).toBe('p3');
  });
});
