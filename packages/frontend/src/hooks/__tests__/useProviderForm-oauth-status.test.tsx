import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { act } from 'react';
import type { Root } from 'react-dom/client';

import { useHappyDom } from '../../../test/happydom';
import { api, type Provider } from '../../lib/api';

useHappyDom();

// React DOM probes for DOM support at import time, so everything that pulls it
// in must load after happy-dom registers.
async function loadModules() {
  const [{ createRoot }, { MemoryRouter }, { ToastProvider }, { CurrencyProvider }, form] =
    await Promise.all([
      import('react-dom/client'),
      import('react-router-dom'),
      import('../../contexts/ToastContext'),
      import('../../lib/CurrencyContext'),
      import('../useProviderForm'),
    ]);
  return { createRoot, MemoryRouter, ToastProvider, CurrencyProvider, ...form };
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('useProviderForm OAuth credential status', () => {
  let container: HTMLDivElement;
  let root: Root;
  let form: ReturnType<typeof modules.useProviderForm>;

  function Harness() {
    form = modules.useProviderForm();
    return null;
  }

  beforeEach(async () => {
    // Every other request the form makes on mount.
    spyOn(globalThis, 'fetch').mockImplementation((async () =>
      Response.json({ data: [] })) as unknown as typeof fetch);
    spyOn(api, 'getProviders').mockResolvedValue([]);
    spyOn(api, 'getOAuthProviders').mockResolvedValue([
      { id: 'xai', name: 'xAI', usesCallbackServer: false },
    ]);
    container = document.createElement('div');
    document.body.appendChild(container);
    const { createRoot, MemoryRouter, ToastProvider, CurrencyProvider } = modules;
    root = createRoot(container);
    await act(async () =>
      root.render(
        <MemoryRouter>
          <ToastProvider>
            <CurrencyProvider>
              <Harness />
            </CurrencyProvider>
          </ToastProvider>
        </MemoryRouter>
      )
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const openOAuthProvider = async () => {
    await act(async () => {
      form.handleEdit({
        id: 'my-xai',
        name: 'My xAI',
        apiKey: 'oauth',
        apiBaseUrl: 'oauth://',
        oauthProvider: 'xai',
      } as unknown as Provider);
    });
    // Each act() renders once at its end, so a check that restarts itself needs several.
    for (let i = 0; i < 10; i++) await act(async () => sleep(5));
  };

  it('checks once on open when the check succeeds, then waits for the next poll', async () => {
    const status = spyOn(api, 'getOAuthCredentialStatus').mockImplementation(async () => {
      await sleep(1);
      return { ready: true };
    });
    await openOAuthProvider();
    expect(status).toHaveBeenCalledTimes(1);
    expect(form.oauthCredentialReady).toBe(true);
  });

  it('checks once on open when the check fails', async () => {
    const status = spyOn(api, 'getOAuthCredentialStatus').mockImplementation(async () => {
      await sleep(1);
      throw new Error('offline');
    });
    await openOAuthProvider();
    expect(status).toHaveBeenCalledTimes(1);
    expect(form.oauthCredentialChecking).toBe(false);
  });
});
