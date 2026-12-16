import { describe, expect, it } from 'bun:test';

import { prepareOAuthNativeRequest } from '../oauth-native-request';

/** Tool names a masked response hands back to the client. */

const AUTH = { mode: 'oauth', token: 'sk-ant-oat01-test' } as const;

// The names Kilo declares.
const KILO_TOOLS = [
  'bash',
  'read',
  'glob',
  'grep',
  'edit',
  'write',
  'task',
  'webfetch',
  'todowrite',
  'question',
  'skill',
  'context7_query-docs',
];

function prepare(toolNames: string[]) {
  return prepareOAuthNativeRequest(
    'anthropic',
    'claude-sonnet-5-5',
    AUTH,
    {
      model: 'claude-sonnet-5-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hello' }],
      tools: toolNames.map((name) => ({
        name,
        description: name,
        input_schema: { type: 'object', properties: {} },
      })),
    },
    true
  );
}

const startFrame = (block: object) =>
  `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: block })}`;
const toolUse = (name: string) => ({ type: 'tool_use', id: 't1', name, input: {} });

describe('masked response tool names', () => {
  it('restores every name that was sent', () => {
    const { body, reverseResponseFrame } = prepare(KILO_TOOLS);
    const wireNames = body.tools
      .map((tool: any) => tool.name)
      .filter((name: string) => name !== 'Agent' && name !== 'NotebookEdit');

    expect(wireNames).toHaveLength(KILO_TOOLS.length);
    expect(
      wireNames.map((name: string) => reverseResponseFrame(startFrame(toolUse(name))))
    ).toEqual(KILO_TOOLS.map((name) => startFrame(toolUse(name))));
  });

  it('restores a name the model changed, in a stream or a full body', () => {
    const { reverseResponseFrame } = prepare(KILO_TOOLS);

    for (const [called, declared] of [
      ['Read', 'read'],
      ['mcp__client__read', 'read'],
      ['mcp__client__Read', 'read'],
      ['TodoWrite', 'todowrite'],
      ['mcp__client__Context7_Query-Docs', 'context7_query-docs'],
    ] as const) {
      expect(reverseResponseFrame(startFrame(toolUse(called)))).toBe(startFrame(toolUse(declared)));

      const full = (name: string) =>
        JSON.stringify({
          type: 'message',
          content: [{ type: 'text', text: `I will call ${called}` }, toolUse(name)],
        });
      expect(reverseResponseFrame(full(called))).toBe(full(declared));
    }
  });

  it('keeps numbers exactly as the model wrote them when it repairs a name', () => {
    const { reverseResponseFrame } = prepare(KILO_TOOLS);
    const block = (name: string) =>
      `{"type":"tool_use","id":"t1","name":"${name}","input":{"record_id":9007199254740993,"ratio":1.0,"list":[-0,1e400]}}`;
    const full = (name: string) => `{"type":"message","content":[${block(name)}]}`;
    const stream = (name: string) =>
      `data: {"type":"content_block_start","index":0,"content_block":${block(name)}}`;

    expect(reverseResponseFrame(full('Read'))).toBe(full('read'));
    expect(reverseResponseFrame(stream('Read'))).toBe(stream('read'));
  });

  it('works when no declared tool had to be renamed', () => {
    const { reverseResponseFrame } = prepare(['mcp__files__read']);

    expect(reverseResponseFrame(startFrame(toolUse('mcp__files__Read')))).toBe(
      startFrame(toolUse('mcp__files__read'))
    );
  });

  it('passes through a name that matches nothing, or more than one tool', () => {
    const unknown = startFrame(toolUse('LaunchRocket'));
    expect(prepare(KILO_TOOLS).reverseResponseFrame(unknown)).toBe(unknown);

    const ambiguous = startFrame(toolUse('mcp__files__READ'));
    expect(prepare(['mcp__files__read', 'mcp__files__Read']).reverseResponseFrame(ambiguous)).toBe(
      ambiguous
    );
  });

  it('does not touch text, tool arguments or other block types', () => {
    const { reverseResponseFrame } = prepare(KILO_TOOLS);

    for (const frame of [
      'event: content_block_start',
      '',
      'data: [DONE]',
      'data: {"type":"tool_use" truncated',
      startFrame({ type: 'text', text: 'say "tool_use" and Read' }),
      startFrame({ type: 'server_tool_use', id: 's1', name: 'READ', input: {} }),
      `data: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"type":"tool_use","label":"READ"' },
      })}`,
    ]) {
      expect(reverseResponseFrame(frame)).toBe(frame);
    }
  });

  it('keeps the original bytes of a frame that needs no repair', () => {
    const frame =
      'data: {"type": "content_block_start", "content_block": {"type": "tool_use", "name": "LaunchRocket"}}\r';

    expect(prepare(KILO_TOOLS).reverseResponseFrame(frame)).toBe(frame);
  });
});
