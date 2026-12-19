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
    const firstUser = result.messages.find((m: any) => m.role === 'user');
    const content = Array.isArray(firstUser.content)
      ? firstUser.content[0].text
      : firstUser.content;

    expect(content).toContain('<system-reminder>');
    expect(content).toContain('caller system prompt');
    expect(content).toContain('hello');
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
    expect(result.messages[0].content[0].text).toContain(`${first}\n\n${second}`);
    expect(result.messages[0].content[1].text).toBe('hello');
    expect(result.system[2].text).not.toContain(first);
  });

  it('preserves string system instructions in string message content', () => {
    const instructions = '  Legal instructions.\nDo not omit terms.\n';
    const result = injectClaudeCodeIdentity({
      system: instructions,
      messages: [{ role: 'user', content: 'Review this.' }],
    });
    expect(result.messages[0].content).toContain(instructions);
    expect(result.messages[0].content).toContain('Review this.');
  });
});

describe('injectClaudeCodeIdentity — keepSystemBlocks', () => {
  const wrapped = (prompt: string) => `<system-reminder>
As you answer the user's questions, you can use the following context from the system:
${prompt}

IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.
</system-reminder>
`;
  const MARK = { type: 'ephemeral' };
  const body = () => ({
    system: [
      { type: 'text', text: 'stable', cache_control: MARK },
      { type: 'text', text: 'volatile' },
    ],
    messages: [{ role: 'user', content: 'hello' }],
  });

  it('is off by default: one joined block and no marker', () => {
    expect(injectClaudeCodeIdentity(body()).messages).toEqual([
      { role: 'user', content: `${wrapped('stable\n\nvolatile')}hello` },
    ]);
  });

  it('keeps each block and its marker, with the same text overall', () => {
    const original = body();
    const [first, second, user] = injectClaudeCodeIdentity(original, true).messages[0].content;

    expect(first.text + second.text).toBe(wrapped('stable\n\nvolatile'));
    expect(first.cache_control).toEqual(MARK);
    expect(second).not.toHaveProperty('cache_control');
    expect(user).toEqual({ type: 'text', text: 'hello' });
    expect(original).toEqual(body());
  });

  it('keeps an earlier block byte-identical when a later one changes', () => {
    const changed = body();
    changed.system[1]!.text = 'something else';
    const firstBlock = (input: any) => injectClaudeCodeIdentity(input, true).messages[0].content[0];

    expect(firstBlock(changed)).toEqual(firstBlock(body()));
  });

  it('adds a user message for the prompt only when system blocks are kept', () => {
    const assistant = { role: 'assistant', content: 'hi' };
    const run = (keep: boolean) =>
      injectClaudeCodeIdentity({ system: 'prompt', messages: [assistant] }, keep).messages;

    expect(run(true)).toEqual([
      { role: 'user', content: [{ type: 'text', text: wrapped('prompt') }] },
      assistant,
    ]);
    expect(run(false)).toEqual([assistant]);
  });
});
