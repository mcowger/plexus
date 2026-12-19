import { describe, expect, it } from 'bun:test';

import { countCacheBreakpoints } from '../../../services/models/cache-control-injection';
import { OpenAITransformer } from '../../openai';
import { buildAnthropicRequest } from '../request-builder';
import { parseAnthropicRequest } from '../request-parser';

/** `cache_control` sent by chat clients, at message level or on a part. */

const MARK = { type: 'ephemeral' };

async function fromChat(messages: unknown[]): Promise<any> {
  const input = { model: 'claude-sonnet-5', messages };
  const unified = await new OpenAITransformer().parseRequest(input);
  return buildAnthropicRequest({ ...unified, incomingApiType: 'chat', originalBody: input });
}

const text = (value: string, marked = false) => ({
  type: 'text',
  text: value,
  ...(marked ? { cache_control: MARK } : {}),
});
const call = (id: string, extra: object = {}) => ({
  id,
  type: 'function',
  function: { name: 'Read', arguments: '{}' },
  ...extra,
});

describe('message-level cache_control', () => {
  it('marks the system block each prompt became', async () => {
    const built = await fromChat([
      { role: 'system', content: 'a', cache_control: MARK },
      { role: 'system', content: [text('b'), text('c')], cache_control: MARK },
      { role: 'user', content: 'hi' },
    ]);

    expect(built.system).toEqual([text('a', true), text('b'), text('c', true)]);
  });

  it('turns a lone string prompt into a block so it can carry the marker', async () => {
    const built = await fromChat([
      { role: 'system', content: 'only', cache_control: MARK },
      { role: 'user', content: 'hi' },
    ]);

    expect(built.system).toEqual([text('only', true)]);
  });

  it('marks the last block of user, assistant and tool messages', async () => {
    const built = await fromChat([
      { role: 'user', content: 'hi', cache_control: MARK },
      { role: 'assistant', content: 'ok', tool_calls: [call('a')], cache_control: MARK },
      { role: 'tool', tool_call_id: 'a', content: 'done', cache_control: MARK },
    ]);

    expect(built.messages[0].content).toEqual([text('hi', true)]);
    expect(built.messages[1].content[0]).not.toHaveProperty('cache_control');
    expect(built.messages[1].content[1]).toMatchObject({ type: 'tool_use', cache_control: MARK });
    expect(built.messages[2].content[0]).toMatchObject({
      type: 'tool_result',
      cache_control: MARK,
    });
  });

  it('skips blocks that cannot carry one', async () => {
    const built = await fromChat([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '', reasoning_content: 'hmm', cache_control: MARK },
      { role: 'user', content: [text('real'), text(' ')], cache_control: MARK },
    ]);

    expect(built.messages[1].content[0]).not.toHaveProperty('cache_control');
    expect(built.messages[2].content).toEqual([text('real', true), text(' ')]);
  });

  it('follows a later system message into its reminder', async () => {
    const built = await fromChat([
      { role: 'user', content: 'hi' },
      { role: 'system', content: [text('note', true)] },
      { role: 'system', content: 'other', cache_control: MARK },
    ]);

    expect(built.messages[0].content).toEqual([
      text('hi'),
      text('<system-reminder>\nnote\n</system-reminder>', true),
      text('<system-reminder>\nother\n</system-reminder>', true),
    ]);
  });

  it('does not replace a marker already on the block', async () => {
    const own = { type: 'ephemeral', ttl: '1h' };
    const built = await fromChat([
      {
        role: 'user',
        content: [{ type: 'text', text: 'hi', cache_control: own }],
        cache_control: MARK,
      },
    ]);

    expect(built.messages[0].content[0].cache_control).toEqual(own);
  });
});

it('keeps a marker on a tool result content part', async () => {
  const built = await fromChat([
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [call('a')] },
    {
      role: 'tool',
      tool_call_id: 'a',
      content: [{ type: 'text', text: 'done', cache_control: MARK }],
    },
  ]);

  expect(built.messages.at(-1).content[0].content).toEqual([text('done', true)]);
});

it('keeps a marker set on a tool call', async () => {
  const built = await fromChat([
    { role: 'user', content: 'hi' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [call('a', { cache_control: MARK }), call('b')],
    },
  ]);

  expect(built.messages[1].content.map((block: any) => block.cache_control)).toEqual([
    MARK,
    undefined,
  ]);
});

it('keeps a Messages client marker on a tool call when the request is rebuilt', async () => {
  const messages = [
    {
      role: 'assistant',
      content: [
        text('a', true),
        { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'x' }, cache_control: MARK },
        { type: 'tool_use', id: 't2', name: 'Read', input: {} },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'one', cache_control: MARK },
        { type: 'tool_result', tool_use_id: 't2', content: 'two' },
      ],
    },
  ];
  const body = { model: 'claude-sonnet-5', max_tokens: 10, messages };
  const built = await buildAnthropicRequest({
    ...(await parseAnthropicRequest(body)),
    incomingApiType: 'messages',
    originalBody: body,
  });

  expect(built.messages).toEqual(messages);
});

it('keeps a Messages client request-level marker when the request is rebuilt', async () => {
  const body = {
    model: 'claude-sonnet-5',
    max_tokens: 10,
    cache_control: { type: 'ephemeral', ttl: '1h' },
    messages: [{ role: 'user', content: 'hi' }],
  };
  const built = await buildAnthropicRequest({
    ...(await parseAnthropicRequest(body)),
    incomingApiType: 'messages',
    originalBody: body,
  });

  expect(built.cache_control).toEqual(body.cache_control);
});

describe('the four-breakpoint limit', () => {
  it('keeps the last four in render order', async () => {
    const built = await fromChat([
      { role: 'system', content: 'a', cache_control: MARK },
      { role: 'system', content: 'b', cache_control: MARK },
      { role: 'user', content: 'c', cache_control: MARK },
      { role: 'assistant', content: 'd', cache_control: MARK },
      { role: 'user', content: 'e', cache_control: MARK },
      { role: 'assistant', content: 'f', cache_control: MARK },
    ]);

    expect(countCacheBreakpoints(built)).toBe(4);
    expect(built.system).toEqual([text('a'), text('b')]);
  });

  it('counts a marker nested in a tool result part against the four', async () => {
    const built = await fromChat([
      { role: 'system', content: 'a', cache_control: MARK },
      { role: 'system', content: 'b', cache_control: MARK },
      { role: 'user', content: 'go', cache_control: MARK },
      { role: 'assistant', content: 'ok', tool_calls: [call('a')], cache_control: MARK },
      {
        role: 'tool',
        tool_call_id: 'a',
        content: [{ type: 'text', text: 'done', cache_control: MARK }],
      },
    ]);

    expect(countCacheBreakpoints(built)).toBe(4);
    expect(built.messages.at(-1).content[0].content[0].cache_control).toEqual(MARK);
  });

  it('does not trim a Messages client, which owns its own markers', async () => {
    const body = {
      model: 'claude-sonnet-5',
      max_tokens: 10,
      system: [text('a', true), text('b', true), text('c', true)],
      messages: [{ role: 'user', content: [text('d', true), text('e', true)] }],
    };
    const built = await buildAnthropicRequest({
      ...(await parseAnthropicRequest(body)),
      incomingApiType: 'messages',
      originalBody: body,
    });

    expect(countCacheBreakpoints(built)).toBe(5);
  });
});
