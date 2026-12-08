import { describe, expect, it } from 'bun:test';

import { deriveDevPort, resolveApiRoot } from '../populate-dev';

describe('resolveApiRoot', () => {
  it('uses the worktree-derived port by default', () => {
    const cwd = '/workspace/plexus-review';

    expect(resolveApiRoot({}, cwd)).toBe(`http://localhost:${deriveDevPort(cwd, 'dev')}`);
  });

  it('honors an explicit local port', () => {
    expect(resolveApiRoot({ PLEXUS_PORT: '8443' })).toBe('http://localhost:8443');
  });

  it('never targets a remote PLEXUS_URL', () => {
    const env = { PLEXUS_URL: 'https://plexus.example.com', PLEXUS_PORT: '8443' };
    expect(resolveApiRoot(env)).toBe('http://localhost:8443');
  });
});
