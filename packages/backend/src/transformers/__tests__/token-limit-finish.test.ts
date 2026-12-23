import { describe, expect, test } from 'bun:test';

import { AnthropicTransformer } from '../anthropic';
import { OpenAITransformer } from '../openai';
import { ResponsesTransformer } from '../responses';
import { formatResponsesResponse } from '../responses/response-formatter';
import { formatResponsesStream } from '../responses/stream-formatter';
import { createResponsesToolState } from '../responses/tool-mapper';

const chatReply = (finish_reason: string, message: object = { content: 'Trunc' }) => ({
  id: 'c1',
  model: 'm',
  created: 1,
  choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});
const messagesReply = (
  stop_reason: string,
  content: object[] = [{ type: 'text', text: 'Trunc' }]
) => ({
  id: 'm1',
  type: 'message',
  role: 'assistant',
  model: 'm',
  content,
  stop_reason,
  usage: { input_tokens: 10, output_tokens: 5 },
});
const chatToolCalls = {
  content: null,
  tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{"a":' } }],
};
const toolUse = [{ type: 'tool_use', id: 't1', name: 'f', input: {} }];

const chat = new OpenAITransformer();
const messages = new AnthropicTransformer();

const chatChunk = (delta: object, finish_reason: string | null = null) => ({
  id: 'c1',
  model: 'm',
  created: 1,
  choices: [{ index: 0, delta, finish_reason }],
});
const chatStream = (finish: string) => [chatChunk({ content: 'Trunc' }), chatChunk({}, finish)];
const messagesStream = (stop_reason: string) => [
  { type: 'message_start', message: { id: 'm1', model: 'm', usage: { input_tokens: 10 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Trunc' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
];

async function translate(upstream: any, client: any, events: any[]): Promise<any[]> {
  const body = events
    .map((e) => `${e.type ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`)
    .join('');
  const source = new Response(body).body as ReadableStream;
  const out = await new Response(client.formatStream(upstream.transformStream(source))).text();
  return out
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)));
}

describe('a reply cut off at the output token limit, without streaming', () => {
  test.each([
    { reply: 'text', body: chatReply('length') },
    { reply: 'a tool call', body: chatReply('length', chatToolCalls) },
  ])('Messages clients get max_tokens for $reply from a Chat provider', async ({ body }) => {
    const out = await messages.formatResponse(await chat.transformResponse(body));
    expect(out.stop_reason).toBe('max_tokens');
  });

  test.each([
    { reply: 'text', body: messagesReply('max_tokens') },
    { reply: 'a tool call', body: messagesReply('max_tokens', toolUse) },
  ])('Chat clients get length for $reply from a Messages provider', async ({ body }) => {
    const out = await chat.formatResponse(await messages.transformResponse(body));
    expect(out.choices[0].finish_reason).toBe('length');
  });

  test.each([
    { provider: 'Chat', unify: () => chat.transformResponse(chatReply('length')) },
    { provider: 'Messages', unify: () => messages.transformResponse(messagesReply('max_tokens')) },
  ])('Responses clients get an incomplete response from a $provider provider', async (c) => {
    const out = await new ResponsesTransformer().formatResponse(await c.unify());
    expect(out).toMatchObject({
      status: 'incomplete',
      completed_at: null,
      incomplete_details: { reason: 'max_output_tokens' },
    });
    expect(out.output.at(-1).status).toBe('incomplete');
  });
});

describe('a reply cut off at the output token limit, streamed', () => {
  test('Chat clients get length from a Messages provider', async () => {
    const chunks = await translate(messages, chat, messagesStream('max_tokens'));
    expect(chunks.map((c) => c.choices[0]?.finish_reason).filter(Boolean)).toEqual(['length']);
  });

  test.each([
    { provider: 'Chat', upstream: chat, events: chatStream('length') },
    { provider: 'Messages', upstream: messages, events: messagesStream('max_tokens') },
  ])('Responses clients get response.incomplete from a $provider provider', async (c) => {
    const events = await translate(c.upstream, new ResponsesTransformer(), c.events);
    expect(events.at(-1)).toMatchObject({
      type: 'response.incomplete',
      response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    });
    expect(events.at(-1).response.output[0]).toMatchObject({
      status: 'incomplete',
      content: [{ text: 'Trunc' }],
    });
    expect(events.some((e) => e.type === 'response.completed')).toBe(false);
  });
});

describe('only the item being written at the token limit is incomplete for Responses clients', () => {
  const call = (index: number, name: string, args: string) => ({
    index,
    id: `call_${name}`,
    type: 'function',
    function: { name, arguments: args },
  });
  const reasoning = { reasoning_content: 'Thinking' };
  const text = { content: 'Calling tools' };
  const first = call(0, 'f', '{"a":1}');
  const cut = call(1, 'g', '{"b":');
  const patch = call(0, 'apply_patch', '{"input":"*** Beg');
  const state = createResponsesToolState();
  state.customToolNames.add('apply_patch');

  const cases = [
    {
      reply: 'reasoning only',
      deltas: [reasoning],
      statuses: { reasoning: 'incomplete' },
    },
    {
      reply: 'text after reasoning',
      deltas: [reasoning, text],
      statuses: { reasoning: 'completed', message: 'incomplete' },
    },
    {
      reply: 'the second of two tool calls',
      deltas: [reasoning, text, { tool_calls: [first] }, { tool_calls: [cut] }],
      statuses: { reasoning: 'completed', message: 'completed', f: 'completed', g: 'incomplete' },
    },
    {
      reply: 'a custom tool call',
      deltas: [text, { tool_calls: [patch] }],
      statuses: { message: 'completed', apply_patch: 'incomplete' },
    },
  ];
  const statusesOf = (output: any[]) =>
    Object.fromEntries(output.map((item) => [item.name ?? item.type, item.status]));

  test.each(cases)('without streaming: $reply', async ({ deltas, statuses }) => {
    const message = Object.assign({}, ...deltas, {
      tool_calls: deltas.flatMap((delta: any) => delta.tool_calls ?? []),
    });
    const unified = await chat.transformResponse(chatReply('length', message));
    const out = await formatResponsesResponse(unified, state);
    expect(statusesOf(out.output)).toMatchObject(statuses);
  });

  test.each(cases)('streamed: $reply', async ({ deltas, statuses }) => {
    const client = { formatStream: (s: ReadableStream) => formatResponsesStream(s, state) };
    const chunks = [...deltas.map((delta) => chatChunk(delta)), chatChunk({}, 'length')];
    const events = await translate(chat, client, chunks);
    const done = events.filter((e) => e.type === 'response.output_item.done').map((e) => e.item);
    expect(statusesOf(done)).toEqual(statuses);
    expect(statusesOf(events.at(-1).response.output)).toEqual(statuses);
  });
});

test('Chat clients get stop when a Messages provider stops at a stop sequence', async () => {
  const chunks = await translate(messages, chat, messagesStream('stop_sequence'));
  expect(chunks.map((c) => c.choices[0]?.finish_reason).filter(Boolean)).toEqual(['stop']);
});

describe('replies that finish normally are unchanged', () => {
  test('without streaming', async () => {
    const fromChat = await chat.transformResponse(chatReply('stop'));
    const toolReply = await chat.transformResponse(chatReply('tool_calls', chatToolCalls));
    const fromMessages = await messages.transformResponse(messagesReply('end_turn'));
    const responses = await new ResponsesTransformer().formatResponse(fromChat);

    expect((await messages.formatResponse(fromChat)).stop_reason).toBe('end_turn');
    expect((await messages.formatResponse(toolReply)).stop_reason).toBe('tool_use');
    expect((await chat.formatResponse(fromMessages)).choices[0].finish_reason).toBe('stop');
    expect(responses.status).toBe('completed');
    expect(responses).not.toHaveProperty('incomplete_details');
  });

  test.each([
    { provider: 'Chat', upstream: chat, events: chatStream('stop') },
    { provider: 'Messages', upstream: messages, events: messagesStream('end_turn') },
  ])('streamed to Responses clients from a $provider provider', async (c) => {
    const events = await translate(c.upstream, new ResponsesTransformer(), c.events);
    expect(events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: { status: 'completed' },
    });
  });
});
