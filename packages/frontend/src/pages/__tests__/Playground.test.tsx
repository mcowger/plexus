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

import { act } from 'react';
import type { Root } from 'react-dom/client';

import { asFetch } from '../../../../backend/test/test-utils';
import { useHappyDom } from '../../../test/happydom';

useHappyDom();

// React DOM probes for DOM support at import time, so it must load after happy-dom registers.
let createRoot: typeof import('react-dom/client').createRoot;
let Playground: typeof import('../Playground').Playground;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Playground } = await import('../Playground'));
});

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

// Sorted model ids: the playground defaults to the first, an image model.
const ALL_MODELS = [
  { id: 'a-image', type: 'image' },
  { id: 'b-chat' },
  { id: 'c-video', type: 'video' },
];
let modelsData = ALL_MODELS;

let container: HTMLDivElement;
let root: Root;
let fetchSpy: Mock<typeof fetch>;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const flush = () => act(async () => {});

const modelSelect = () => container.querySelector('#playground-model') as HTMLSelectElement | null;
const optionValues = () =>
  Array.from(modelSelect()?.options ?? [])
    .map((option) => option.value)
    .filter((value) => value !== '');

const modeButton = (label: string) =>
  Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === label
  ) as HTMLButtonElement | undefined;

async function renderPlayground() {
  await act(async () => {
    root.render(<Playground />);
  });
  for (let attempt = 0; attempt < 20; attempt++) {
    await flush();
    if (optionValues().length > 0) return;
  }
  throw new Error('Playground model selector never populated');
}

async function clickMode(label: string) {
  const button = modeButton(label);
  if (!button) throw new Error(`Mode button ${label} not found`);
  await act(async () => {
    button.click();
  });
  await flush();
}

beforeEach(() => {
  modelsData = ALL_MODELS;
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    asFetch(async (input) => {
      const url = String(input);
      if (url.includes('/v1/models')) return jsonResponse({ data: modelsData });
      if (url.includes('/v0/management/keys')) {
        return jsonResponse({ 'test-key': { secret: 'sk-secret' } });
      }
      return jsonResponse({}, 404);
    })
  );
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  fetchSpy.mockRestore();
});

describe('Playground', () => {
  it('shows only the current mode models and re-selects on mode change', async () => {
    await renderPlayground();

    // Default model is a-image, so mode follows it to image on load.
    expect(optionValues()).toEqual(['a-image']);
    expect(modelSelect()?.value).toBe('a-image');
    expect(modeButton('Image')?.getAttribute('aria-pressed')).toBe('true');

    await clickMode('Video');
    expect(optionValues()).toEqual(['c-video']);
    expect(modelSelect()?.value).toBe('c-video');
    expect(modeButton('Video')?.getAttribute('aria-pressed')).toBe('true');
    expect(modeButton('Image')?.getAttribute('aria-pressed')).toBe('false');

    await clickMode('Image');
    expect(optionValues()).toEqual(['a-image']);
    expect(modelSelect()?.value).toBe('a-image');
    expect(modeButton('Image')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('restores a persisted video model in video mode', async () => {
    window.localStorage.setItem(
      'plexus_playground_preferences',
      JSON.stringify({ selectedModel: 'c-video' })
    );

    await renderPlayground();

    expect(optionValues()).toEqual(['c-video']);
    expect(modelSelect()?.value).toBe('c-video');
    expect(modeButton('Video')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('disables a mode with no models of its type', async () => {
    modelsData = ALL_MODELS.filter((model) => model.id !== 'c-video');

    await renderPlayground();

    expect(modeButton('Video')?.disabled).toBe(true);
    expect(modeButton('Image')?.disabled).toBe(false);
    expect(modeButton('Chat')?.disabled).toBe(false);
  });
});
