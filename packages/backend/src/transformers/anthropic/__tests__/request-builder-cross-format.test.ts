import { describe, expect, it } from 'bun:test';

import { OpenAITransformer } from '../../openai';
import { parseResponsesRequest } from '../../responses/request-parser';
import { buildAnthropicRequest } from '../request-builder';

/** Chat/Responses requests rebuilt for a Messages target. */

async function fromChat(body: Record<string, unknown>): Promise<any> {
  const input = { model: 'claude-sonnet-5', ...body };
  const unified = await new OpenAITransformer().parseRequest(input);
  return buildAnthropicRequest({ ...unified, incomingApiType: 'chat', originalBody: input });
}

const text = (value: string) => ({ type: 'text', text: value });
const reminder = (value: string) => text(`<system-reminder>\n${value}\n</system-reminder>`);
const toolCall = (id: string, args: unknown) => ({
  id,
  type: 'function',
  function: { name: 'Read', arguments: args },
});

describe('leading system and developer messages', () => {
  it('keeps every one as its own system block, in order', async () => {
    const built = await fromChat({
      messages: [
        { role: 'system', content: 'first' },
        { role: 'developer', content: 'second' },
        { role: 'system', content: [text('third'), text('fourth')] },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(built.system).toEqual([text('first'), text('second'), text('third'), text('fourth')]);
    expect(built.messages).toEqual([{ role: 'user', content: [text('hi')] }]);
  });

  it('leaves a single string prompt as a string', async () => {
    const built = await fromChat({
      messages: [
        { role: 'system', content: 'only' },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(built.system).toBe('only');
  });

  it('omits system when there is none', async () => {
    const built = await fromChat({ messages: [{ role: 'user', content: 'hi' }] });

    expect(built.system).toBeUndefined();
  });

  it('omits system when the only prompt is whitespace, which Anthropic rejects', async () => {
    const built = await fromChat({
      messages: [
        { role: 'system', content: ' ' },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(built.system).toBeUndefined();
  });

  it('skips blank prompts, which Anthropic rejects as empty text blocks', async () => {
    const built = await fromChat({
      messages: [
        { role: 'system', content: '' },
        { role: 'system', content: [text(' '), text('')] },
        { role: 'system', content: 'real' },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(built.system).toEqual([text('real')]);
  });

  it('still drops a Claude Code billing header block', async () => {
    const built = await fromChat({
      messages: [
        { role: 'system', content: [text('x-anthropic-billing-header: cc_version=1'), text('a')] },
        { role: 'system', content: 'b' },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(built.system).toEqual([text('a'), text('b')]);
  });

  it('keeps Responses instructions alongside developer input items', async () => {
    const input = {
      model: 'claude-sonnet-5',
      instructions: 'top level',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'dev' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'later' }] },
      ],
    };
    const built = await buildAnthropicRequest(await parseResponsesRequest(input));

    expect(built.system).toEqual([text('top level'), text('dev')]);
    expect(built.messages).toEqual([{ role: 'user', content: [text('hi'), reminder('later')] }]);
  });
});

describe('system messages after the conversation has started', () => {
  it('become a user reminder in place and leave the system prompt alone', async () => {
    const built = await fromChat({
      messages: [
        { role: 'system', content: 'prompt' },
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'two' },
        { role: 'system', content: [text('be brief'), text('be kind')] },
        { role: 'user', content: 'three' },
      ],
    });

    expect(built.system).toBe('prompt');
    expect(built.messages).toEqual([
      { role: 'user', content: [text('one')] },
      { role: 'assistant', content: [text('two')] },
      { role: 'user', content: [reminder('be brief\n\nbe kind'), text('three')] },
    ]);
  });

  it('emit nothing when blank', async () => {
    const built = await fromChat({
      messages: [
        { role: 'user', content: 'one' },
        { role: 'system', content: '  ' },
      ],
    });

    expect(built.messages).toEqual([{ role: 'user', content: [text('one')] }]);
  });

  it('never precede the tool results of the same turn', async () => {
    const built = await fromChat({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [toolCall('a', '{"p":1}'), toolCall('b', '{}')],
        },
        { role: 'system', content: 'note' },
        { role: 'tool', tool_call_id: 'a', content: 'A' },
        { role: 'tool', tool_call_id: 'b', content: 'B' },
      ],
    });

    expect(built.messages.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: 'A' },
        { type: 'tool_result', tool_use_id: 'b', content: 'B' },
        reminder('note'),
      ],
    });
  });
});

describe('tool_choice', () => {
  const responsesInput = (extra: Record<string, unknown>) => ({
    model: 'claude-sonnet-5',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    tools: [{ type: 'function', name: 'Read', parameters: { type: 'object', properties: {} } }],
    ...extra,
  });

  it('sends none when a Responses client did not ask for one', async () => {
    // The Responses parser normalizes an absent `tool_choice` to 'auto',
    // which is Anthropic's default — sending it back out adds a field the
    // client never sent.
    const built = await buildAnthropicRequest(await parseResponsesRequest(responsesInput({})));

    expect(built).not.toHaveProperty('tool_choice');
  });

  it('still forwards a forced choice', async () => {
    const built = await buildAnthropicRequest(
      await parseResponsesRequest(responsesInput({ tool_choice: 'required' }))
    );

    expect(built.tool_choice).toEqual({ type: 'any' });
  });
});

describe('tool results', () => {
  const resultFor = async (content: unknown) => {
    const built = await fromChat({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: null, tool_calls: [toolCall('a', '{}')] },
        { role: 'tool', tool_call_id: 'a', content },
      ],
    });
    return built.messages.at(-1).content[0];
  };

  it('keeps a string result as a string', async () => {
    expect(await resultFor('plain')).toEqual({
      type: 'tool_result',
      tool_use_id: 'a',
      content: 'plain',
    });
  });

  it('maps text and image parts to content blocks', async () => {
    const result = await resultFor([
      text('seen'),
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);

    expect(result.content).toEqual([
      text('seen'),
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ]);
  });

  it('keeps a part it cannot map as JSON text instead of losing it', async () => {
    const part = { type: 'file', file: { file_id: 'f1' } };

    expect((await resultFor([part])).content).toEqual([text(JSON.stringify(part))]);
  });

  it('sends an empty string when no part has content', async () => {
    expect((await resultFor([])).content).toBe('');
    expect((await resultFor([text('')])).content).toBe('');
  });
});

describe('tool call arguments', () => {
  const inputFor = async (args: unknown) => {
    const built = await fromChat({
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: null, tool_calls: [toolCall('a', args)] },
        { role: 'tool', tool_call_id: 'a', content: 'ok' },
      ],
    });
    return built.messages[1].content[0].input;
  };

  it('parses a JSON object', async () => {
    expect(await inputFor('{"path":"a.ts"}')).toEqual({ path: 'a.ts' });
  });

  for (const [label, args] of [
    ['empty', ''],
    ['missing', undefined],
    ['truncated', '{"path": "a'],
    ['an array', '[1]'],
    ['a scalar', '"x"'],
    ['null', 'null'],
  ] as const) {
    it(`falls back to an empty object when they are ${label}`, async () => {
      expect(await inputFor(args)).toEqual({});
    });
  }
});
