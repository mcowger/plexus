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

import { asFetch } from '../../../../../backend/test/test-utils';
import { useHappyDom } from '../../../../test/happydom';
import type { KeyConfig } from '../../../lib/api';
import { PlaygroundImage } from '../PlaygroundImage';

useHappyDom();

// React DOM probes for DOM support at import time, so it must load after happy-dom registers.
let createRoot: typeof import('react-dom/client').createRoot;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
});

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const key = { key: 'test-key', secret: 'sk-secret' } as KeyConfig;

let container: HTMLDivElement;
let root: Root;
let fetchSpy: Mock<typeof fetch>;
let routingIds: string[];

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const flush = () => act(async () => {});

async function generate(promptText: string) {
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(textarea),
      'value'
    )!.set!;
    setValue.call(textarea, promptText);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const button = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Generate'
  ) as HTMLButtonElement;
  await act(async () => {
    button.click();
  });
  await flush();
}

beforeEach(() => {
  routingIds = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  fetchSpy = spyOn(globalThis, 'fetch');
  act(() => {
    root.render(
      <PlaygroundImage
        selectedKey={key}
        selectedModel="img-alias"
        onRoutingPending={(id) => routingIds.push(id)}
      />
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('PlaygroundImage', () => {
  it('sends only the set fields and renders the returned image', async () => {
    fetchSpy.mockImplementation(
      asFetch(async () => jsonResponse({ data: [{ b64_json: 'QUJD', media_type: 'image/jpeg' }] }))
    );

    await generate('a red fox');

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/v1/images/generations');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-secret');
    expect(headers['x-client-request-id']).toBe(routingIds[0]);
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'img-alias',
      prompt: 'a red fox',
      response_format: 'b64_json',
    });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,QUJD');
  });

  it('downloads URL results with the format from the URL', async () => {
    fetchSpy.mockImplementation(
      asFetch(async () =>
        jsonResponse({ data: [{ url: 'https://cdn.example.com/img/photo.JPG' }] })
      )
    );

    await generate('a red fox');

    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'https://cdn.example.com/img/photo.JPG'
    );
    expect(container.querySelector('a[download]')?.getAttribute('download')).toBe(
      'plexus-image-1.jpg'
    );
  });

  it('shows the gateway error message and no image on failure', async () => {
    fetchSpy.mockImplementation(
      asFetch(async () => jsonResponse({ error: { message: 'Model blocked by key policy' } }, 403))
    );

    await generate('a red fox');

    expect(container.textContent).toContain('Model blocked by key policy');
    expect(container.querySelector('img')).toBeNull();
  });
});
