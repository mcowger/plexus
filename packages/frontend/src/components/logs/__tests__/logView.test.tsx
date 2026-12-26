import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  spyOn,
} from 'bun:test';

import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';

import { asFetch } from '../../../../../backend/test/test-utils';
import { useHappyDom } from '../../../../test/happydom';
import { api, type UsageRecord } from '../../../lib/api';
import { LOG_VIEW_STORAGE_KEY, type LogViewId, type LogViewPrefs } from '../viewPrefs';

useHappyDom();

// React DOM probes for DOM support at import time, so everything that pulls it
// in must load after happy-dom registers.
async function loadModules() {
  const [
    { createRoot },
    { MemoryRouter },
    { AuthProvider },
    { CurrencyProvider },
    prefs,
    widths,
    { DesktopLogRow },
    { MobileLogRow },
    { Logs },
  ] = await Promise.all([
    import('react-dom/client'),
    import('react-router-dom'),
    import('../../../contexts/AuthContext'),
    import('../../../lib/CurrencyContext'),
    import('../viewPrefs'),
    import('../columnWidths'),
    import('../DesktopLogRow'),
    import('../MobileLogRow'),
    import('../../../pages/Logs'),
  ]);
  return {
    createRoot,
    MemoryRouter,
    AuthProvider,
    CurrencyProvider,
    ...prefs,
    ...widths,
    DesktopLogRow,
    MobileLogRow,
    Logs,
  };
}
let modules: Awaited<ReturnType<typeof loadModules>>;
beforeAll(async () => {
  modules = await loadModules();
});

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

afterAll(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const log: UsageRecord = {
  requestId: 'req-1',
  sessionId: 'session/1',
  date: '2026-01-02T03:04:05.000Z',
  apiKey: 'key-one',
  incomingModelAlias: 'alias-one',
  provider: 'provider-one',
  selectedModelName: 'model-one',
  responseStatus: 'success',
  tokensInput: 1,
  tokensOutput: 100,
  costInput: 0.000123,
  costOutput: 0,
  costCached: 0,
  costCacheWrite: 0,
  costTotal: 0.000123,
  startTime: 0,
  durationMs: 1000,
  isStreamed: true,
} as UsageRecord;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Exchange rates and the like are requested on mount; keep them off the network.
  spyOn(globalThis, 'fetch').mockImplementation(asFetch(async () => new Response('{}')));
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = modules.createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const render = (node: ReactNode) =>
  act(async () => {
    root.render(
      <modules.MemoryRouter>
        <modules.AuthProvider>
          <modules.CurrencyProvider>{node}</modules.CurrencyProvider>
        </modules.AuthProvider>
      </modules.MemoryRouter>
    );
  });

const click = (element: Element | undefined | null) => {
  if (!element) throw new Error('element not found');
  return act(async () => (element as HTMLElement).click());
};

const noop = () => {};
const rowProps = { log, isNewest: false, onError: noop, onDebug: noop };

describe('useLogViewPrefs', () => {
  let view: LogViewPrefs;

  function Harness() {
    view = modules.useLogViewPrefs();
    return null;
  }

  const remount = async () => {
    await act(async () => root.unmount());
    root = modules.createRoot(container);
    await render(<Harness />);
  };

  it('restores toggles in both directions and clears them on reset', async () => {
    await render(<Harness />);
    await act(async () => view.setVisible('cost', false));
    await act(async () => view.setVisible('ids.session', true));
    await act(async () => view.setCostDecimals(3));
    await remount();

    expect(view.hidden.has('cost')).toBe(true);
    expect(view.hidden.has('ids.session')).toBe(false);
    expect(view.costDecimals).toBe(3);
    expect(view.isDefault).toBe(false);

    await act(async () => view.reset());
    await remount();

    expect(view.hidden).toEqual(modules.DEFAULT_HIDDEN_LOG_ITEMS);
    expect(view.costDecimals).toBeNull();
    expect(view.isDefault).toBe(true);
  });
});

describe('log rows', () => {
  const desktop = (hidden: LogViewId[]) =>
    render(
      <table>
        <tbody>
          <modules.DesktopLogRow
            {...rowProps}
            onRetryDetails={noop}
            onDelete={noop}
            hidden={new Set(hidden)}
            costDecimals={2}
          />
        </tbody>
      </table>
    );

  it('omits hidden desktop columns and values', async () => {
    await desktop([]);
    expect(container.textContent).toContain('key-one');
    expect(container.textContent).toContain('$0.01');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/session?id=session%2F1');

    await desktop(['key', 'cost', 'ids.session']);
    expect(container.textContent).not.toContain('key-one');
    expect(container.textContent).not.toContain('$0.01');
    expect(container.textContent).toContain('alias-one');
  });

  it('starts the mobile summary line without a separator', async () => {
    await render(
      <modules.MobileLogRow
        {...rowProps}
        hidden={new Set<LogViewId>(['date', 'perf.duration', 'cost'])}
        costDecimals={null}
      />
    );

    const summary = container.querySelectorAll('button > span')[1];
    expect(summary?.textContent?.startsWith('Provider: provider-one')).toBe(true);
  });
});

describe('useLockedColumnWidths', () => {
  let natural = 0;

  function Harness({ loading = false, resetKey = 'a', version = 0 }) {
    const ref = modules.useLockedColumnWidths({ loading, resetKey, content: [version] });
    return (
      <div>
        <table
          ref={(table) => {
            const th = table?.querySelector('th');
            if (th) th.getBoundingClientRect = () => ({ width: natural }) as DOMRect;
            ref(table);
          }}
        >
          <colgroup>
            <col />
          </colgroup>
          <thead>
            <tr>
              <th>Column</th>
            </tr>
          </thead>
        </table>
      </div>
    );
  }

  const width = () => container.querySelector('col')?.style.width;
  const fontsDescriptor = () => Object.getOwnPropertyDescriptor(document, 'fonts');
  let previousFonts: PropertyDescriptor | undefined;

  beforeEach(() => {
    previousFonts = fontsDescriptor();
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: new Promise(() => {}) },
    });
  });

  afterEach(() => {
    if (previousFonts) Object.defineProperty(document, 'fonts', previousFonts);
    else Reflect.deleteProperty(document, 'fonts');
  });

  it('only grows with new content, and starts over after a reload or view change', async () => {
    const step = async (measured: number, props: Parameters<typeof Harness>[0]) => {
      natural = measured;
      await act(async () => root.render(<Harness {...props} />));
      return width();
    };

    expect(await step(100, { version: 1 })).toBe('100px');
    expect(await step(80, { version: 2 })).toBe('100px');
    expect(await step(120, { version: 3 })).toBe('120px');
    expect(await step(60, { version: 3, resetKey: 'b' })).toBe('60px');
    await step(40, { version: 3, resetKey: 'b', loading: true });
    expect(await step(40, { version: 3, resetKey: 'b' })).toBe('40px');
  });
});

describe('Logs page', () => {
  let previousFonts: PropertyDescriptor | undefined;

  let getLogs: Mock<typeof api.getLogs>;

  beforeEach(() => {
    previousFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: new Promise(() => {}) },
    });
    getLogs = spyOn(api, 'getLogs').mockResolvedValue({ data: [log], total: 1 });
  });

  afterEach(() => {
    if (previousFonts) Object.defineProperty(document, 'fonts', previousFonts);
    else Reflect.deleteProperty(document, 'fonts');
  });

  const button = (label: string) =>
    [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === label);
  const checkbox = (label: string) =>
    [...document.querySelectorAll('label')]
      .find((el) => el.textContent?.trim() === label)
      ?.querySelector('input');

  it('returns to newest first when the sorted column is hidden', async () => {
    await render(<modules.Logs />);
    await click(button('Cost'));
    expect(getLogs.mock.calls.at(-1)?.slice(3)).toEqual(['costTotal', 'asc']);

    await click(button('View'));
    await click(checkbox('Cost'));

    expect(getLogs.mock.calls.at(-1)?.slice(1)).toEqual([0, {}, 'date', 'desc']);
    expect(localStorage.getItem(LOG_VIEW_STORAGE_KEY)).toBe('["cost"]');
  });
});
