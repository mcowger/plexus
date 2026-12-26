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

  async function openPresets() {
    await act(async () => {
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    return document.querySelector<HTMLInputElement>('input[aria-label="Search presets"]')!;
  }

  async function search(input: HTMLInputElement, query: string) {
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query);
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: query.at(-1), bubbles: true }));
    });
  }

  const presetOptions = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];

  async function mountPresets(common: boolean) {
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
      { ...preset('openai', 'OpenAI'), common },
      preset('zai', 'Z.ai'),
      preset('llmbuzz', 'llm.buzz'),
      preset('cloudgpu', 'CloudGPU'),
      preset('cheapaimodel', 'cheapaimodel'),
      { ...preset('claude-api', 'Anthropic'), common },
    ]);

    // Base UI detects DOM support when its portal module loads.
    const { ProviderPresetPicker } = await import('../ProviderPresetPicker');
    await mount((props) => <ProviderPresetPicker {...props} onSelectionChange={() => {}} />);
    return openPresets();
  }

  it('searches names and IDs without matching Custom when no presets are common', async () => {
    const input = await mountPresets(false);
    await search(input, 'cu');
    expect(document.body.textContent).toContain('No presets found.');
    await search(input, 'CLAUDE-API');
    expect(presetOptions().map((option) => option.textContent)).toEqual(['Anthropic']);
  });

  it('applies Anthropic on Enter for "an" and restores the draft on Custom', async () => {
    const input = await mountPresets(true);
    await search(input, 'an');
    expect(presetOptions().map((option) => option.textContent)).toEqual(['Anthropic']);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(latest).toMatchObject({ id: 'claude-api', name: 'Anthropic' });
    await openPresets();
    await act(async () =>
      presetOptions()
        .find((option) => option.textContent === 'Custom (blank)')!
        .click()
    );
    expect(latest).toMatchObject({ id: '', name: '' });
  });

  it('lists common presets first and sorts each group A-Z after Custom', async () => {
    await mountPresets(true);
    const options = presetOptions();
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
