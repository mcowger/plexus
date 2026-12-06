import { describe, expect, it } from 'bun:test';

import { extractToolNames } from '../tool-names';

describe('extractToolNames', () => {
  it('reads Anthropic tool_use blocks in order, ignoring text blocks', () => {
    expect(
      extractToolNames(
        {
          content: [
            { type: 'text', text: 'on it' },
            { type: 'tool_use', id: 't1', name: 'Read' },
            { type: 'tool_use', id: 't2', name: 'Bash' },
            { type: 'tool_use', id: 't3', name: 'Read' },
          ],
        },
        'messages'
      )
    ).toEqual(['Read', 'Bash', 'Read']);
  });

  it('reads Responses function_call and custom_tool_call output items', () => {
    expect(
      extractToolNames(
        {
          output: [
            { type: 'reasoning' },
            { type: 'function_call', name: 'shell' },
            { type: 'custom_tool_call', name: 'apply_patch' },
            { type: 'message' },
          ],
        },
        'responses'
      )
    ).toEqual(['shell', 'apply_patch']);
  });

  it('reads OpenAI chat tool_calls from both full messages and reconstructed deltas', () => {
    const call = (name: string) => ({ type: 'function', function: { name, arguments: '{}' } });
    expect(
      extractToolNames({ choices: [{ message: { tool_calls: [call('a'), call('b')] } }] }, 'chat')
    ).toEqual(['a', 'b']);
    expect(extractToolNames({ choices: [{ delta: { tool_calls: [call('c')] } }] }, 'chat')).toEqual(
      ['c']
    );
  });

  it('reads legacy function_call on a chat message', () => {
    expect(
      extractToolNames({ choices: [{ message: { function_call: { name: 'legacy' } } }] }, 'chat')
    ).toEqual(['legacy']);
  });

  it('reads Gemini functionCall parts, including inside a chat-typed response', () => {
    const snapshot = {
      candidates: [{ content: { parts: [{ text: 'x' }, { functionCall: { name: 'f1' } }] } }],
    };
    expect(extractToolNames(snapshot, 'gemini')).toEqual(['f1']);
    expect(extractToolNames(snapshot, 'chat')).toEqual(['f1']);
  });

  it('returns null when nothing was called or the shape is unusable', () => {
    expect(extractToolNames({ content: [{ type: 'text', text: 'hi' }] }, 'messages')).toBeNull();
    expect(extractToolNames({ choices: [{ message: { content: 'hi' } }] }, 'chat')).toBeNull();
    expect(extractToolNames(null, 'chat')).toBeNull();
    expect(extractToolNames('garbage', 'responses')).toBeNull();
  });

  it('skips calls that carry no name', () => {
    expect(
      extractToolNames({ choices: [{ message: { tool_calls: [{}, {}] } }] }, 'chat')
    ).toBeNull();
  });
});
