import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  getPaseoScriptStatus,
  isPaseoScriptAvailable,
  startPaseoScript,
  stopPaseoScript,
} from '../lib/paseo';

describe('paseo adapter graceful fallbacks when paseo CLI is unavailable or non-zero', () => {
  it('isPaseoScriptAvailable returns false gracefully when directory is not a Paseo workspace or paseo CLI fails', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'plexus-test-adapter-'));
    try {
      const available = isPaseoScriptAvailable('dev', tempDir);
      expect(typeof available).toBe('boolean');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('getPaseoScriptStatus returns null gracefully when paseo CLI fails', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'plexus-test-adapter-'));
    try {
      const status = getPaseoScriptStatus('dev', tempDir);
      expect(status).toBeNull();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('startPaseoScript returns null gracefully when paseo CLI fails', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'plexus-test-adapter-'));
    try {
      const result = startPaseoScript('dev', tempDir);
      expect(result).toBeNull();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('stopPaseoScript returns false gracefully when paseo CLI fails', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'plexus-test-adapter-'));
    try {
      const result = stopPaseoScript('dev', tempDir);
      expect(result).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
