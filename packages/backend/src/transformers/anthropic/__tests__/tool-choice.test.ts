import { describe, expect, it } from 'bun:test';

import type { UnifiedChatRequest } from '../../../types/unified';
import { buildAnthropicRequest } from '../request-builder';
import { parseAnthropicRequest } from '../request-parser';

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

  it('is absent for no choice, plain auto (the Anthropic default), or a shape Anthropic cannot express', async () => {
    expect((await build({})).tool_choice).toBeUndefined();
    expect((await build({ tool_choice: 'auto' })).tool_choice).toBeUndefined();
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
