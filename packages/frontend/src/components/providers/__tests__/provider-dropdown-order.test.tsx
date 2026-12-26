import { afterAll, afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';

import type { ProviderPreset } from '@plexus/shared';
import { act, type ReactNode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useHappyDom } from '../../../../test/happydom';
import { api, type Provider } from '../../../lib/api';
import { ProviderQuotaEditor } from '../ProviderQuotaEditor';

useHappyDom();

// React 19 refuses to flush act() updates without this flag in a non-RTL setup.
const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

afterAll(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

type EditorProps = {
  editingProvider: Provider;
  setEditingProvider: React.Dispatch<React.SetStateAction<Provider>>;
};

describe('provider form dropdown order', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: Provider;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    jest.restoreAllMocks();
  });

  /** Stateful parent: the editors own no provider state. */
  function Harness({ children }: { children: (props: EditorProps) => ReactNode }) {
    const [provider, setProvider] = useState({ id: '', name: '', apiKey: '' } as Provider);
    latest = provider;
    return children({ editingProvider: provider, setEditingProvider: setProvider });
  }

  async function mount(children: (props: EditorProps) => ReactNode): Promise<HTMLSelectElement> {
    await act(async () => root.render(<Harness>{children}</Harness>));
    return container.querySelector('select')!;
  }

  async function choose(select: HTMLSelectElement, value: string) {
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  const labels = (select: HTMLSelectElement) =>
    [...select.options].map((option) => option.textContent);

  it('lists common presets first and sorts each group A-Z after Custom', async () => {
    const preset = (id: string, name: string): ProviderPreset => ({
      id,
      name,
      suggestedProviderId: id,
      suggestedName: name,
      apiBaseUrl: { chat: `https://${id}.example.test/v1` },
      experimentalApis: [],
      templateVars: [],
      autoCompat: false,
    });
    spyOn(api, 'getProviderPresets').mockResolvedValue([
      { ...preset('openai', 'OpenAI'), common: true },
      preset('zai', 'Z.ai'),
      preset('llmbuzz', 'llm.buzz'),
      preset('cloudgpu', 'CloudGPU'),
      preset('cheapaimodel', 'cheapaimodel'),
      { ...preset('anthropic', 'Anthropic'), common: true },
    ]);

    // Base UI detects DOM support when its portal module loads.
    const { ProviderPresetPicker } = await import('../ProviderPresetPicker');
    await mount((props) => <ProviderPresetPicker {...props} onSelectionChange={() => {}} />);
    await act(async () => {
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.map((option) => option.textContent)).toEqual([
      'Custom (blank)',
      'Anthropic',
      'OpenAI',
      'cheapaimodel',
      'CloudGPU',
      'llm.buzz',
      'Z.ai',
    ]);

    await act(async () => options.find((option) => option.textContent === 'CloudGPU')!.click());
    expect(latest).toMatchObject({
      id: 'cloudgpu',
      apiBaseUrl: { chat: 'https://cloudgpu.example.test/v1' },
    });
  });

  it('lists custom quota checkers A-Z, then built-in ones A-Z, after <none>', async () => {
    const select = await mount((props) => (
      <ProviderQuotaEditor
        {...props}
        selectedQuotaCheckerType={props.editingProvider.quotaChecker?.type ?? ''}
        selectableQuotaCheckerTypes={['naga', 'zai', 'apertis', 'my-second', 'Alpha']}
        customCheckerIds={['my-second', 'Alpha']}
        isOAuthMode={false}
        oauthCheckerType={null}
        quotaValidationError={null}
      />
    ));

    expect(labels(select)).toEqual([
      '<none>',
      'Custom: Alpha',
      'Custom: my-second',
      'apertis',
      'naga',
      'zai',
    ]);

    await choose(select, 'apertis');
    expect(latest.quotaChecker).toMatchObject({ type: 'apertis', enabled: true });
  });
});
