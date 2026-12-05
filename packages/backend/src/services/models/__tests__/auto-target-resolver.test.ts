import { describe, expect, it } from 'bun:test';
import type { ModelConfig, ProviderConfig } from '../../../config';
import { applyAutoTargets, resolveAutoTargetGroup } from '../auto-target-resolver';

const makeProvider = (models: ProviderConfig['models'], enabled?: boolean): ProviderConfig =>
  ({
    api_base_url: 'https://api.example.com/v1',
    api_key: 'sk-test',
    adapter: [{ name: 'openai', options: {}, enabled: true }],
    ...(enabled === undefined ? {} : { enabled }),
    models,
  }) as ProviderConfig;

const makeAlias = (overrides: Partial<ModelConfig> = {}): ModelConfig =>
  ({
    priority: 'selector',
    sticky_session: true,
    ...overrides,
  }) as ModelConfig;

describe('resolveAutoTargetGroup', () => {
  it('returns null when auto_targets is disabled or absent', () => {
    const providers = { p: makeProvider(['m']) };
    expect(resolveAutoTargetGroup(makeAlias(), providers)).toBeNull();
    expect(
      resolveAutoTargetGroup(
        makeAlias({ auto_targets: { enabled: false, selector: 'in_order', group_name: 'auto' } }),
        providers
      )
    ).toBeNull();
  });

  it('uses auto_targets.model', () => {
    const group = resolveAutoTargetGroup(
      makeAlias({ auto_targets: { enabled: true, model: 'm', selector: 'cost', group_name: 'g' } }),
      { a: makeProvider(['m']), b: makeProvider(['other']) }
    );
    expect(group).toEqual({ name: 'g', selector: 'cost', targets: [{ provider: 'a', model: 'm' }] });
  });

  it('infers the upstream model from existing target groups', () => {
    const group = resolveAutoTargetGroup(
      makeAlias({
        target_groups: [
          { name: 'manual', selector: 'random', targets: [{ provider: 'manual-p', model: 'm' }] },
        ],
        auto_targets: { enabled: true, selector: 'in_order', group_name: 'auto' },
      }),
      { a: makeProvider(['m']) }
    );
    expect(group?.targets).toEqual([{ provider: 'a', model: 'm' }]);
  });

  it('returns null when neither model nor target groups give an upstream id', () => {
    expect(
      resolveAutoTargetGroup(
        makeAlias({ auto_targets: { enabled: true, selector: 'in_order', group_name: 'auto' } }),
        { a: makeProvider(['m']) }
      )
    ).toBeNull();
  });

  it('honors the providers allowlist', () => {
    const group = resolveAutoTargetGroup(
      makeAlias({
        auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto', providers: ['b'] },
      }),
      { a: makeProvider(['m']), b: makeProvider(['m']) }
    );
    expect(group?.targets).toEqual([{ provider: 'b', model: 'm' }]);
  });

  it('honors the exclude_providers denylist', () => {
    const group = resolveAutoTargetGroup(
      makeAlias({
        auto_targets: {
          enabled: true,
          model: 'm',
          selector: 'in_order',
          group_name: 'auto',
          exclude_providers: ['a'],
        },
      }),
      { a: makeProvider(['m']), b: makeProvider(['m']) }
    );
    expect(group?.targets).toEqual([{ provider: 'b', model: 'm' }]);
  });

  it('matches both array and record provider model shapes', () => {
    const group = resolveAutoTargetGroup(
      makeAlias({ auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto' } }),
      {
        arr: makeProvider(['m']),
        rec: makeProvider({ m: { name: 'M' } as never }),
        miss: makeProvider({ other: { name: 'O' } as never }),
      }
    );
    expect(group?.targets).toEqual([
      { provider: 'arr', model: 'm' },
      { provider: 'rec', model: 'm' },
    ]);
  });

  it('skips disabled providers', () => {
    const group = resolveAutoTargetGroup(
      makeAlias({ auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto' } }),
      { off: makeProvider(['m'], false), on: makeProvider(['m']) }
    );
    expect(group?.targets).toEqual([{ provider: 'on', model: 'm' }]);
  });

  it('skips provider/model pairs already present in manual groups', () => {
    const group = resolveAutoTargetGroup(
      makeAlias({
        target_groups: [
          { name: 'manual', selector: 'random', targets: [{ provider: 'a', model: 'm' }] },
        ],
        auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto' },
      }),
      { a: makeProvider(['m']), b: makeProvider(['m']) }
    );
    expect(group?.targets).toEqual([{ provider: 'b', model: 'm' }]);
  });

  it('returns null when no provider exposes the model', () => {
    expect(
      resolveAutoTargetGroup(
        makeAlias({ auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto' } }),
        { a: makeProvider(['other']) }
      )
    ).toBeNull();
  });

  it('sorts targets by provider then model', () => {
    const group = resolveAutoTargetGroup(
      makeAlias({
        auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto' },
      }),
      { z: makeProvider(['m']), a: makeProvider(['m']) }
    );
    expect(group?.targets.map((t) => t.provider)).toEqual(['a', 'z']);
  });
});

describe('applyAutoTargets', () => {
  it('appends the derived group after manual groups', () => {
    const out = applyAutoTargets(
      {
        alias: makeAlias({
          target_groups: [
            { name: 'manual', selector: 'random', targets: [{ provider: 'x', model: 'm' }] },
          ],
          auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto' },
        }),
      },
      { p: makeProvider(['m']) }
    );
    expect(out.alias?.target_groups?.map((g) => g.name)).toEqual(['manual', 'auto']);
  });

  it('replaces an existing group with the same name', () => {
    const out = applyAutoTargets(
      {
        alias: makeAlias({
          target_groups: [{ name: 'auto', selector: 'random', targets: [] }],
          auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto' },
        }),
      },
      { p: makeProvider(['m']) }
    );
    expect(out.alias?.target_groups).toHaveLength(1);
    expect(out.alias?.target_groups?.[0]?.selector).toBe('in_order');
  });

  it('leaves aliases without a resolved group untouched and never mutates the input', () => {
    const alias = makeAlias({
      auto_targets: { enabled: true, model: 'm', selector: 'in_order', group_name: 'auto' },
    });
    const models = { alias, plain: makeAlias() };
    const providers = { p: makeProvider(['m']) };
    const before = JSON.stringify(models);

    const out = applyAutoTargets(models, providers);

    expect(JSON.stringify(models)).toBe(before);
    expect(out).not.toBe(models);
    expect(out.alias).not.toBe(alias);
    expect(out.plain).toBe(models.plain);
    expect(out.alias?.target_groups).toHaveLength(1);
    expect(out.plain?.target_groups).toBeUndefined();
  });
});
