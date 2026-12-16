import { describe, expect, it } from 'bun:test';

import type { UnifiedChatRequest } from '../../../types/unified';
import { buildAnthropicRequest } from '../request-builder';
import { parseAnthropicRequest } from '../request-parser';
import { downgradeUnsupportedToolChoice } from '../tool-choice';

const TOOLS: UnifiedChatRequest['tools'] = [
  {
    type: 'function',
    function: { name: 'Read', parameters: { type: 'object', properties: {} } },
  },
];

const build = (request: Partial<UnifiedChatRequest>) =>
  buildAnthropicRequest({
    model: 'claude-sonnet-5',
    messages: [{ role: 'user', content: 'hi' }],
    tools: TOOLS,
    incomingApiType: 'chat',
    ...request,
  });

describe('tool_choice mapping', () => {
  for (const [from, to] of [
    ['auto', { type: 'auto' }],
    ['none', { type: 'none' }],
    ['required', { type: 'any' }],
    [
      { type: 'function', function: { name: 'Read' } },
      { type: 'tool', name: 'Read' },
    ],
  ] as const) {
    it(`maps ${JSON.stringify(from)}`, async () => {
      expect((await build({ tool_choice: from as any })).tool_choice).toEqual(to);
    });
  }

  it('is absent when the caller sent none, or a shape Anthropic cannot express', async () => {
    expect((await build({})).tool_choice).toBeUndefined();
    expect(
      (await build({ tool_choice: { type: 'allowed_tools' } as any })).tool_choice
    ).toBeUndefined();
  });

  it('is absent when there are no tools', async () => {
    const request = { tool_choice: 'required', parallel_tool_calls: false };

    expect((await build({ ...request, tools: undefined })).tool_choice).toBeUndefined();
    expect((await build({ ...request, tools: [] })).tool_choice).toBeUndefined();
  });

  it('turns off parallel calls, defaulting the choice to auto', async () => {
    expect((await build({ parallel_tool_calls: false })).tool_choice).toEqual({
      type: 'auto',
      disable_parallel_tool_use: true,
    });
    expect(
      (await build({ parallel_tool_calls: false, tool_choice: 'required' })).tool_choice
    ).toEqual({ type: 'any', disable_parallel_tool_use: true });
    expect((await build({ parallel_tool_calls: true })).tool_choice).toBeUndefined();
  });

  it('reads parallel_tool_calls from a chat body, which the chat parser does not model', async () => {
    const built = await build({ originalBody: { parallel_tool_calls: false } });

    expect(built.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
  });

  it('does not attach the parallel flag to none, which has no such field', async () => {
    const built = await build({ tool_choice: 'none', parallel_tool_calls: false });

    expect(built.tool_choice).toEqual({ type: 'none' });
  });

  it('leaves a Messages client choice verbatim', async () => {
    const body = {
      model: 'claude-sonnet-5',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: 'Read', disable_parallel_tool_use: true },
    };
    const built = await buildAnthropicRequest({
      ...(await parseAnthropicRequest(body)),
      incomingApiType: 'messages',
      originalBody: body,
    });

    expect(built.tool_choice).toEqual(body.tool_choice);
  });
});

describe('downgradeUnsupportedToolChoice', () => {
  const forced = (extra: object = {}): Record<string, any> => ({
    tool_choice: { type: 'tool', name: 'Read' },
    ...extra,
  });

  for (const model of [
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-fable-5-1',
    'claude-fable-5-2',
    'claude-mythos-5-1',
    'claude-mythos-5-2',
    'anthropic/claude-opus-5.5',
    'claude-sonnet-5-5-20260901',
  ]) {
    it(`downgrades a forced tool on ${model}`, () => {
      expect(downgradeUnsupportedToolChoice(forced(), model).tool_choice).toEqual({ type: 'auto' });
      expect(
        downgradeUnsupportedToolChoice({ tool_choice: { type: 'any' } }, model).tool_choice
      ).toEqual({ type: 'auto' });
    });
  }

  for (const model of [
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-sonnet-5-20260514',
    'claude-fable-5',
    'claude-fable-5-20260301',
    'claude-haiku-5-5',
    'kimi-k3',
  ]) {
    it(`keeps a forced tool on ${model}`, () => {
      expect(downgradeUnsupportedToolChoice(forced(), model)).toEqual(forced());
    });
  }

  it('downgrades on any model while manual extended thinking is enabled', () => {
    const thinking = { type: 'enabled', budget_tokens: 2048 };

    expect(
      downgradeUnsupportedToolChoice(forced({ thinking }), 'claude-haiku-4-5').tool_choice
    ).toEqual({ type: 'auto' });
    expect(
      downgradeUnsupportedToolChoice(forced({ thinking: { type: 'adaptive' } }), 'claude-opus-5')
        .tool_choice
    ).toEqual({ type: 'tool', name: 'Read' });
  });

  it('keeps the parallel flag and leaves auto and none alone', () => {
    const model = 'claude-opus-5-5';

    expect(
      downgradeUnsupportedToolChoice(
        { tool_choice: { type: 'any', disable_parallel_tool_use: true } },
        model
      ).tool_choice
    ).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(
      downgradeUnsupportedToolChoice({ tool_choice: { type: 'none' } }, model).tool_choice
    ).toEqual({ type: 'none' });
    expect(downgradeUnsupportedToolChoice({}, model)).toEqual({});
  });
});
