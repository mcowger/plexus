import { describe, expect, it } from 'bun:test';

import { buildSetConfig, draftFromConfig, parseToolNames, validateSetName } from '../mcpSetDraft';

describe('mcpSetDraft', () => {
  it('round-trips a config through the draft', () => {
    const config = {
      enabled: true,
      description: 'd',
      members: [{ server: 'alpha', prefix: 'a', tools: ['x'] }, { server: 'beta' }],
    };
    const built = buildSetConfig(draftFromConfig(config));
    expect('errors' in built).toBe(false);
    if ('errors' in built) return;
    expect(built.config.members[0]).toEqual({ server: 'alpha', prefix: 'a', tools: ['x'] });
    expect(built.config.members[1]).toEqual({ server: 'beta' });
  });

  it('rejects a set with no members', () => {
    const built = buildSetConfig(draftFromConfig(null));
    expect('errors' in built).toBe(true);
  });

  it('parses comma-separated tool names', () => {
    expect(parseToolNames(' a, b ,,c ')).toEqual(['a', 'b', 'c']);
  });

  it('rejects names that collide with server names', () => {
    expect(validateSetName('alpha', ['alpha'], [])).not.toBeNull();
    expect(validateSetName('ok-set', ['alpha'], [])).toBeNull();
  });
});
