/**
 * Regression tests for `injectClaudeCodeIdentity` — flagged by automated PR
 * review on #650 (importance 7): the internal `prependToFirstUserMessage`
 * helper mutated the original message object in place (`msg.content = ...`)
 * despite the module's docstring claiming the function does not mutate its
 * input. Verified this never caused a live production bug (pi-ai-executor.ts
 * always calls this pipeline against a freshly `JSON.parse`d body, never a
 * shared object reference), but it was fragile/misleading for any other
 * caller — including these tests, and any future refactor — that might hold
 * a reference to the pre-call body and expect it untouched.
 */

import { describe, expect, it } from 'bun:test';

import { injectClaudeCodeIdentity } from '../cc-identity';

/** The wrapper text is part of the prompt, so it is spelled out here in full. */
const wrapped = (prompt: string) => `<system-reminder>
As you answer the user's questions, you can use the following context from the system:
${prompt}

IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.
</system-reminder>
`;

describe('injectClaudeCodeIdentity — non-mutation', () => {
  it('does not mutate the original message object when content is an array', () => {
    const originalMessage = { role: 'user', content: [{ type: 'text', text: 'hello' }] };
    const body = {
      system: [{ type: 'text', text: 'some caller system prompt' }],
      messages: [originalMessage],
    };
    const originalContentRef = originalMessage.content;

    injectClaudeCodeIdentity(body);

    expect(originalMessage.content).toBe(originalContentRef);
    expect(originalMessage.content).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('does not mutate the original message object when content is a string', () => {
    const originalMessage = { role: 'user', content: 'hello' };
    const body = {
      system: [{ type: 'text', text: 'some caller system prompt' }],
      messages: [originalMessage],
    };

    injectClaudeCodeIdentity(body);

    expect(originalMessage.content).toBe('hello');
  });

  it('does not mutate the original messages array', () => {
    const originalMessage = { role: 'user', content: 'hello' };
    const originalMessages = [originalMessage];
    const body = {
      system: [{ type: 'text', text: 'some caller system prompt' }],
      messages: originalMessages,
    };

    const result = injectClaudeCodeIdentity(body);

    expect(originalMessages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(result.messages).not.toBe(originalMessages);
  });

  it('still correctly relocates the caller system prompt into a new first user message', () => {
    const body = {
      system: [{ type: 'text', text: 'caller system prompt' }],
      messages: [{ role: 'user', content: 'hello' }],
    };

    const result = injectClaudeCodeIdentity(body);

    expect(result.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: wrapped('caller system prompt') },
          { type: 'text', text: 'hello' },
        ],
      },
    ]);
  });

  it('preserves multiple instruction blocks and whitespace in array content', () => {
    const first = '  First instruction.\n';
    const second = '\nSecond instruction.  ';
    const body = {
      system: [
        { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
        { type: 'text', text: first },
        { type: 'text', text: second },
      ],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    };
    const result = injectClaudeCodeIdentity(body);
    const [a, b, user] = result.messages[0].content;
    expect(a.text + b.text).toBe(wrapped(`${first}\n\n${second}`));
    expect(user.text).toBe('hello');
    expect(result.system[2].text).not.toContain(first);
  });

  it('preserves string system instructions in string message content', () => {
    const instructions = '  Legal instructions.\nDo not omit terms.\n';
    const result = injectClaudeCodeIdentity({
      system: instructions,
      messages: [{ role: 'user', content: 'Review this.' }],
    });
    expect(result.messages[0].content.map((part: any) => part.text)).toEqual([
      wrapped(instructions),
      'Review this.',
    ]);
  });

  it('carries each block its own cache_control', () => {
    const result = injectClaudeCodeIdentity({
      system: [
        { type: 'text', text: 'stable', cache_control: { type: 'ephemeral', ttl: '1h' } },
        { type: 'text', text: 'middle' },
        { type: 'text', text: 'last', cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: 'hello' }],
    });

    expect(result.messages[0].content.map((part: any) => part.cache_control)).toEqual([
      { type: 'ephemeral', ttl: '1h' },
      undefined,
      { type: 'ephemeral' },
      undefined,
    ]);
  });

  it('keeps a relocated block byte-identical when the blocks after it change', () => {
    const firstPart = (later: string) =>
      injectClaudeCodeIdentity({
        system: [
          { type: 'text', text: 'stable' },
          { type: 'text', text: later },
        ],
        messages: [{ role: 'user', content: 'hello' }],
      }).messages[0].content[0];

    expect(firstPart('today is Monday')).toEqual(firstPart('today is Tuesday'));
  });

  it('adds a user message when there is none, so the prompt is not lost', () => {
    const assistant = { role: 'assistant', content: 'hi' };
    const relocated = {
      role: 'user',
      content: [{ type: 'text', text: wrapped('caller system prompt') }],
    };
    const run = (messages: unknown[]) =>
      injectClaudeCodeIdentity({ system: 'caller system prompt', messages }).messages;

    expect(run([])).toEqual([relocated]);
    expect(run([assistant])).toEqual([relocated, assistant]);
  });
});
