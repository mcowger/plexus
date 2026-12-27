import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { act } from 'react';
import type { Root } from 'react-dom/client';

import { useHappyDom } from '../../../test/happydom';
import type { SubscriptionPool } from '../../components/quota/pool-types';
import type * as SidebarModule from '../SidebarContext';
import type { SidebarContextType } from '../SidebarContext';

useHappyDom();

// React DOM probes for DOM support at import time, so it must load after happy-dom registers.
let createRoot: typeof import('react-dom/client').createRoot;
let sidebarModule: typeof SidebarModule;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  sidebarModule = await import('../SidebarContext');
});

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const KEY = 'plexus_sidebar_pools';
const pool = (id: string): SubscriptionPool => ({
  id,
  name: id,
  expanded: false,
  members: [{ checkerId: `${id}-account`, weight: 1 }],
});

let root: Root;
let context: SidebarContextType;

async function mount() {
  const { SidebarProvider, useSidebar } = sidebarModule;
  const Probe = () => {
    context = useSidebar();
    return null;
  };
  root = createRoot(document.createElement('div'));
  await act(async () =>
    root.render(
      <SidebarProvider>
        <Probe />
      </SidebarProvider>
    )
  );
}

afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.clear();
});

describe('sidebar pool preferences', () => {
  it('drops malformed stored pools', async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([null, { id: 'no-members' }, { ...pool('bad'), members: [null] }, pool('ok')])
    );
    await mount();
    expect(context.pools).toEqual([pool('ok')]);
  });

  it('treats a non-array preference as empty', async () => {
    localStorage.setItem(KEY, '{"id":"x"}');
    await mount();
    expect(context.pools).toEqual([]);
  });

  it("keeps another tab's pools when saving, and picks up its changes", async () => {
    await mount();
    // Written by another tab, with no storage event delivered yet.
    localStorage.setItem(KEY, JSON.stringify([pool('theirs')]));
    await act(async () => context.savePools((current) => [...current, pool('mine')]));
    expect(context.pools).toEqual([pool('theirs'), pool('mine')]);

    localStorage.setItem(KEY, JSON.stringify([pool('mine')]));
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
    });
    expect(context.pools).toEqual([pool('mine')]);
  });
});
