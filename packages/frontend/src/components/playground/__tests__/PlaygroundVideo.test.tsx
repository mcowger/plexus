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
import type * as ReactDomClient from 'react-dom/client';
import type { Root } from 'react-dom/client';

import { asFetch } from '../../../../../backend/test/test-utils';
import { useHappyDom } from '../../../../test/happydom';
import type { KeyConfig } from '../../../lib/api';
import { PlaygroundVideo } from '../PlaygroundVideo';

useHappyDom();

// React DOM probes for DOM support at import time, so it must load after happy-dom registers.
let createRoot: typeof ReactDomClient.createRoot;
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

/** Lets the component's poll loop (1 ms interval) run until `done` holds. */
async function until(done: () => boolean) {
  for (let attempt = 0; attempt < 100 && !done(); attempt++) {
    await act(async () => {
      await Bun.sleep(2);
    });
  }
  expect(done()).toBe(true);
}

function buttonNamed(name: string) {
  return Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === name
  ) as HTMLButtonElement | undefined;
}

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
  await act(async () => {
    buttonNamed('Generate')!.click();
  });
}

beforeEach(() => {
  routingIds = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  fetchSpy = spyOn(globalThis, 'fetch');
  spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:plexus-video');
  spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  act(() => {
    root.render(
      <PlaygroundVideo
        selectedKey={key}
        selectedModel="video-alias"
        onRoutingPending={(id) => routingIds.push(id)}
        pollIntervalMs={1}
      />
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('PlaygroundVideo', () => {
  it('submits the job, polls until it completes and plays the downloaded content', async () => {
    let polls = 0;
    fetchSpy.mockImplementation(
      asFetch(async (url: string, init?: RequestInit) => {
        if (url === '/v1/videos' && init?.method === 'POST') {
          return jsonResponse({ id: 'video_1', status: 'queued' }, 202);
        }
        if (url === '/v1/videos/video_1') {
          polls += 1;
          return jsonResponse(
            polls < 2
              ? { id: 'video_1', status: 'in_progress' }
              : { id: 'video_1', status: 'completed', price_usd: 0.6 }
          );
        }
        if (url === '/v1/videos/video_1/content?index=0') {
          return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'video/mp4' }));
        }
        return jsonResponse({ error: { message: `unexpected ${url}` } }, 500);
      })
    );

    await generate('a paper boat');
    await until(() => container.querySelector('video') !== null);

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/v1/videos');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-secret');
    expect(headers['x-client-request-id']).toBe(routingIds[0]);
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'video-alias',
      prompt: 'a paper boat',
    });

    const contentCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/content?index=0'));
    expect((contentCall?.[1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer sk-secret'
    );
    expect(container.querySelector('video')?.getAttribute('src')).toBe('blob:plexus-video');
    expect(container.textContent).toContain('$0.6000');
  });

  it('sends the chosen duration, aspect ratio, resolution and audio flag', async () => {
    fetchSpy.mockImplementation(
      asFetch(async () => jsonResponse({ id: 'video_2', status: 'failed' }, 202))
    );
    const choose = async (id: string, value: string) => {
      const select = container.querySelector(`#${id}`) as HTMLSelectElement;
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    await choose('playground-video-duration', '5');
    await choose('playground-video-aspect', '16:9');
    await choose('playground-video-resolution', '1080p');
    await choose('playground-video-audio', 'off');

    await generate('a fox');
    await until(() => fetchSpy.mock.calls.length > 0);

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'video-alias',
      prompt: 'a fox',
      duration: 5,
      aspect_ratio: '16:9',
      resolution: '1080p',
      generate_audio: false,
    });
  });

  it('shows a failed job with its error and no player', async () => {
    fetchSpy.mockImplementation(
      asFetch(async (_url: string, init?: RequestInit) =>
        init?.method === 'POST'
          ? jsonResponse({ id: 'video_3', status: 'queued' }, 202)
          : jsonResponse({
              id: 'video_3',
              status: 'failed',
              error: { message: 'Content policy violation' },
            })
      )
    );

    await generate('a fox');
    await until(() => container.textContent?.includes('Content policy violation') ?? false);

    expect(container.querySelector('video')).toBeNull();
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/content'))).toBe(false);
  });

  it('offers only catalog-supported options for the selected model', async () => {
    act(() => root.unmount());
    root = createRoot(container);
    act(() => {
      root.render(
        <PlaygroundVideo
          selectedKey={key}
          selectedModel="video-alias"
          onRoutingPending={(id) => routingIds.push(id)}
          pollIntervalMs={1}
          videoCapabilities={{
            supported_durations: [4, 8],
            supported_resolutions: ['720p'],
            generate_audio: null,
            seed: true,
          }}
        />
      );
    });

    const duration = container.querySelector('#playground-video-duration') as HTMLSelectElement;
    expect(Array.from(duration.options).map((o) => o.value)).toEqual(['', '4', '8']);
    const resolution = container.querySelector('#playground-video-resolution') as HTMLSelectElement;
    expect(Array.from(resolution.options).map((o) => o.value)).toEqual(['', '720p']);
    // Audio is undeclared in the catalog, so the control is not offered.
    expect(container.querySelector('#playground-video-audio')).toBeNull();
    expect(container.querySelector('#playground-video-seed')).not.toBeNull();

    fetchSpy.mockImplementation(
      asFetch(async () => jsonResponse({ id: 'video_9', status: 'failed' }, 202))
    );
    await act(async () => {
      duration.value = '8';
      duration.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const seedInput = container.querySelector('#playground-video-seed') as HTMLInputElement;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(seedInput),
        'value'
      )!.set!;
      setValue.call(seedInput, '7');
      seedInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await generate('a fox');
    await until(() => fetchSpy.mock.calls.length > 0);

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'video-alias',
      prompt: 'a fox',
      duration: 8,
      seed: 7,
    });
  });

  it('keeps polling after a cancel is rejected and re-enables Cancel with a warning', async () => {
    let polls = 0;
    fetchSpy.mockImplementation(
      asFetch(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_4', status: 'queued' }, 202);
        if (init?.method === 'DELETE') {
          return jsonResponse(
            { error: { message: 'Video video_4 cannot be cancelled on openrouter-videos' } },
            409
          );
        }
        polls += 1;
        return jsonResponse({ id: 'video_4', status: 'in_progress' });
      })
    );

    await generate('a fox');
    await until(() => buttonNamed('Cancel') !== undefined);
    await act(async () => {
      buttonNamed('Cancel')!.click();
    });
    await until(() => container.textContent?.includes('keeps running upstream') ?? false);
    const pollsAtWarning = polls;
    await until(() => polls > pollsAtWarning);

    const deleteCall = fetchSpy.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(String(deleteCall?.[0])).toBe('/v1/videos/video_4');
    expect(buttonNamed('Cancel')?.disabled).toBe(false);
    expect(container.textContent).not.toContain('Cancel requested');
  });

  it('cancels upstream, keeps polling until the job is terminal and shows Cancel requested meanwhile', async () => {
    let released = false;
    let pollsAfterDelete = 0;
    let cancelling = false;
    fetchSpy.mockImplementation(
      asFetch(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_6', status: 'queued' }, 202);
        if (init?.method === 'DELETE') {
          cancelling = true;
          return jsonResponse({ id: 'video_6', status: 'in_progress' }, 202);
        }
        if (cancelling) pollsAfterDelete += 1;
        return jsonResponse(
          cancelling && released
            ? { id: 'video_6', status: 'cancelled' }
            : { id: 'video_6', status: 'in_progress' }
        );
      })
    );

    await generate('a fox');
    await until(() => buttonNamed('Cancel') !== undefined);
    await act(async () => {
      buttonNamed('Cancel')!.click();
    });
    await until(() => container.textContent?.includes('Cancel requested') ?? false);
    await until(() => pollsAfterDelete >= 2);
    expect(buttonNamed('Cancel')?.disabled).toBe(true);

    released = true;
    await until(() => container.textContent?.includes('Cancelled') ?? false);

    expect(buttonNamed('Cancel')).toBeUndefined();
    expect(buttonNamed('Generate')?.disabled).toBe(false);
  });

  it('stops polling and releases the controls when DELETE already reports a terminal status', async () => {
    let deleted = false;
    let pollsAfterDelete = 0;
    fetchSpy.mockImplementation(
      asFetch(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_13', status: 'queued' }, 202);
        if (init?.method === 'DELETE') {
          deleted = true;
          return jsonResponse({ id: 'video_13', status: 'cancelled' });
        }
        if (deleted) pollsAfterDelete += 1;
        return jsonResponse({ id: 'video_13', status: 'in_progress' });
      })
    );

    await generate('a fox');
    await until(() => buttonNamed('Cancel') !== undefined);
    await act(async () => {
      buttonNamed('Cancel')!.click();
    });
    await until(() => buttonNamed('Generate')?.disabled === false);
    // Let any stray poll (1 ms interval in tests) fire before asserting none did.
    await act(async () => {
      await Bun.sleep(30);
    });

    expect(container.textContent).toContain('Cancelled');
    expect(buttonNamed('Cancel')).toBeUndefined();
    expect(pollsAfterDelete).toBe(0);
  });

  it('retries a transient poll failure with backoff and then completes', async () => {
    let polls = 0;
    fetchSpy.mockImplementation(
      asFetch(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_7', status: 'queued' }, 202);
        if (url === '/v1/videos/video_7') {
          polls += 1;
          if (polls === 1) return jsonResponse({ error: { message: 'upstream blip' } }, 503);
          return jsonResponse({ id: 'video_7', status: 'failed', error: { message: 'boom' } });
        }
        return jsonResponse({ error: { message: `unexpected ${url}` } }, 500);
      })
    );

    await generate('a fox');
    await until(() => container.textContent?.includes('boom') ?? false);

    expect(polls).toBe(2);
    expect(container.textContent).not.toContain('Lost track of job');
    expect(container.textContent).not.toContain('upstream blip');
  });

  it('marks the card Lost track of job after repeated poll failures and stops polling', async () => {
    let polls = 0;
    fetchSpy.mockImplementation(
      asFetch(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_8', status: 'queued' }, 202);
        polls += 1;
        return jsonResponse({ error: { message: 'gateway unavailable' } }, 503);
      })
    );

    await generate('a fox');
    await until(() => container.textContent?.includes('Lost track of job') ?? false);

    expect(polls).toBe(5);
    expect(container.textContent).toContain('gateway unavailable');
    expect(buttonNamed('Cancel')).toBeUndefined();
    expect(buttonNamed('Generate')?.disabled).toBe(false);
  });

  it('cancels the active job with a keepalive DELETE when the component unmounts', async () => {
    fetchSpy.mockImplementation(
      asFetch(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_5', status: 'queued' }, 202);
        if (init?.method === 'DELETE') return jsonResponse({ id: 'video_5', status: 'cancelled' });
        return jsonResponse({ id: 'video_5', status: 'in_progress' });
      })
    );

    await generate('a fox');
    await until(() => buttonNamed('Cancel') !== undefined);
    act(() => root.unmount());

    const deleteCall = fetchSpy.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(String(deleteCall?.[0])).toBe('/v1/videos/video_5');
    expect((deleteCall?.[1] as RequestInit).keepalive).toBe(true);
    expect((deleteCall?.[1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer sk-secret'
    );
  });

  it('shows the gateway error when the create request is rejected', async () => {
    fetchSpy.mockImplementation(
      asFetch(async () =>
        jsonResponse({ error: { message: 'duration is required by Wokey video targets' } }, 400)
      )
    );

    await generate('a fox');
    await until(() => container.textContent?.includes('duration is required') ?? false);

    expect(container.querySelector('video')).toBeNull();
  });

  it('shows the reason when the create response is already failed', async () => {
    fetchSpy.mockImplementation(
      asFetch(async () =>
        jsonResponse(
          { id: 'video_9', status: 'failed', error: { message: 'Content policy violation' } },
          202
        )
      )
    );

    await generate('a fox');
    await until(() => container.textContent?.includes('Content policy violation') ?? false);

    expect(fetchSpy.mock.calls.filter(([u]) => String(u) === '/v1/videos/video_9')).toHaveLength(0);
    expect(buttonNamed('Generate')?.disabled).toBe(false);
  });

  it('lets a lost job be cancelled from its card', async () => {
    let lost = true;
    let cancelled = false;
    fetchSpy.mockImplementation(
      asFetch(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_10', status: 'queued' }, 202);
        if (init?.method === 'DELETE') {
          cancelled = true;
          return jsonResponse({ id: 'video_10', status: 'cancelled' });
        }
        if (lost) return jsonResponse({ error: { message: 'gateway unavailable' } }, 503);
        return jsonResponse({ id: 'video_10', status: 'in_progress' });
      })
    );

    await generate('a fox');
    await until(() => buttonNamed('Cancel job') !== undefined);
    lost = false;
    await act(async () => {
      buttonNamed('Cancel job')!.click();
    });
    await until(() => cancelled);
    await until(() => container.textContent?.includes('Cancelled') ?? false);

    const deleteCall = fetchSpy.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(String(deleteCall?.[0])).toBe('/v1/videos/video_10');
    expect(buttonNamed('Cancel job')).toBeUndefined();
  });

  it('does not delete a lost job that already completed; it shows the video instead', async () => {
    let lost = true;
    fetchSpy.mockImplementation(
      asFetch(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_14', status: 'queued' }, 202);
        if (init?.method === 'DELETE') return jsonResponse({ id: 'video_14', deleted: true });
        if (lost) return jsonResponse({ error: { message: 'gateway unavailable' } }, 503);
        if (String(url).endsWith('/content?index=0')) {
          return new Response(new Blob([new Uint8Array([1])], { type: 'video/mp4' }));
        }
        return jsonResponse({ id: 'video_14', status: 'completed', price_usd: 0.4 });
      })
    );

    await generate('a fox');
    await until(() => buttonNamed('Cancel job') !== undefined);
    lost = false;
    await act(async () => {
      buttonNamed('Cancel job')!.click();
    });
    await until(() => container.querySelector('video') !== null);

    expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    expect(container.textContent).toContain('$0.4000');
    expect(container.textContent).not.toContain('Lost track of job');
  });

  it('lets a lost job resume tracking and finish', async () => {
    let lost = true;
    fetchSpy.mockImplementation(
      asFetch(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return jsonResponse({ id: 'video_11', status: 'queued' }, 202);
        if (lost) return jsonResponse({ error: { message: 'gateway unavailable' } }, 503);
        if (String(url).endsWith('/content?index=0')) {
          return new Response(new Blob([new Uint8Array([1])], { type: 'video/mp4' }));
        }
        return jsonResponse({ id: 'video_11', status: 'completed', price_usd: 0.2 });
      })
    );

    await generate('a fox');
    await until(() => buttonNamed('Resume tracking') !== undefined);
    lost = false;
    await act(async () => {
      buttonNamed('Resume tracking')!.click();
    });
    await until(() => container.querySelector('video') !== null);

    expect(container.textContent).not.toContain('Lost track of job');
  });

  it('cancels a job whose create response arrives after Cancel was pressed', async () => {
    const created = Promise.withResolvers<Response>();
    const deleted = Promise.withResolvers<void>();
    fetchSpy.mockImplementation(
      asFetch((_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return created.promise;
        if (init?.method === 'DELETE') {
          deleted.resolve();
          return Promise.resolve(jsonResponse({ id: 'video_12', status: 'cancelled' }));
        }
        return Promise.resolve(jsonResponse({ id: 'video_12', status: 'cancelled' }));
      })
    );

    await generate('a fox');
    await until(() => buttonNamed('Cancel') !== undefined);
    await act(async () => {
      buttonNamed('Cancel')!.click();
    });
    expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);

    await act(async () => {
      created.resolve(jsonResponse({ id: 'video_12', status: 'queued' }, 202));
      await deleted.promise;
    });
    await until(() => container.textContent?.includes('Cancelled') ?? false);

    const deleteCall = fetchSpy.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(String(deleteCall?.[0])).toBe('/v1/videos/video_12');
  });
});
