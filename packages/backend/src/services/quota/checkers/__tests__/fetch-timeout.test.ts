import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// A quota checker that fetches without a timeout can hang forever on a stalled
// upstream and hold up every later check of the same type. Each checker must pass
// an abort signal to every fetch() it makes.
const checkersDir = join(import.meta.dir, '..');
const checkerFiles = readdirSync(checkersDir).filter((f) => f.endsWith('-checker.ts'));

describe('quota checkers bound their upstream calls', () => {
  it('finds the checker sources', () => {
    expect(checkerFiles.length).toBeGreaterThan(20);
  });

  for (const file of checkerFiles) {
    it(`${file} passes an abort signal to every fetch()`, () => {
      const source = readFileSync(join(checkersDir, file), 'utf8');
      const calls = [...source.matchAll(/\bfetch\(/g)];
      for (const call of calls) {
        // The options object follows the URL; look for the signal inside the call.
        const window = source.slice(call.index, call.index + 600);
        expect(window).toMatch(/signal:/);
      }
    });
  }
});
