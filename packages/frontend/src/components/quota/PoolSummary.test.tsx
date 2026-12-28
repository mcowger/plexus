import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { QuotaCheckerInfo } from '../../types/quota';
import { PoolSummary } from './PoolSummary';

const account = (checkerId: string, used: number, stale = false): QuotaCheckerInfo => ({
  checkerId,
  success: true,
  stale,
  meters: [
    {
      key: 'five_hour',
      label: '5-hour',
      kind: 'allowance',
      unit: 'percentage',
      utilizationPercent: used,
      status: used >= 100 ? 'exhausted' : 'ok',
      periodValue: 5,
      periodUnit: 'hour',
    },
  ],
});

function render(accounts: QuotaCheckerInfo[], expanded = false) {
  return renderToStaticMarkup(
    <PoolSummary
      pool={{
        id: 'p',
        name: 'Pool',
        expanded,
        members: accounts.map(({ checkerId }) => ({ checkerId, weight: 1 })),
      }}
      accounts={accounts}
      onEdit={() => {}}
      onToggle={() => {}}
    >
      {null}
    </PoolSummary>
  );
}

describe('PoolSummary', () => {
  test('shows the combined capacity left', () => {
    const html = render([account('a', 70), account('b', 10)]);
    expect(html).toContain('60% left');
    expect(html).toContain('width:60%');
  });

  test.each([
    [74.9, '25.1% left', 'bg-success'],
    [74.96, '25% left', 'bg-warning'],
    [89.9, '10.1% left', 'bg-warning'],
    [89.96, '10% left', 'bg-danger'],
  ])('colors the bar by the displayed value at %p%% used', (used, label, color) => {
    const html = render([account('a', used)]);
    expect(html).toContain(label);
    expect(html).toContain(color);
  });

  test('does not signal low capacity when readings are missing', () => {
    const html = render([account('a', 85), account('b', 0, true)]);
    expect(html).toContain('≥7.5% left');
    expect(html).not.toContain('bg-danger');
    expect(html).not.toContain('bg-warning');
  });

  test('shows the exhausted count and pace only when expanded', () => {
    const accounts = [account('a', 100), account('b', 100)];
    const collapsed = render(accounts);
    const expanded = render(accounts, true);
    expect(collapsed).not.toContain('2 of 2 exhausted');
    expect(collapsed).not.toContain('>No usable capacity until refill<');
    expect(expanded).toContain('2 of 2 exhausted');
    expect(expanded).toContain('>No usable capacity until refill<');
  });
});
