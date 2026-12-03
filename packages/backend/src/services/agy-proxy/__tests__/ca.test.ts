import 'reflect-metadata';
import { describe, expect, spyOn, test } from 'bun:test';

import * as x509 from '@peculiar/x509';

import { logger } from '../../../utils/logger';
import {
  CA_VALIDITY_YEARS,
  createLeafKey,
  issueLeafCert,
  LEAF_VALIDITY_MS,
  loadOrCreateCa,
  rotateCa,
} from '../ca';
import { AGY_SETTING_KEYS, type AgySettingsStore } from '../types';

const DAY_MS = 24 * 60 * 60 * 1000;

class MemoryStore implements AgySettingsStore {
  readonly values = new Map<string, unknown>();

  async get<T>(key: string, defaultValue: T): Promise<T> {
    return this.values.has(key) ? (this.values.get(key) as T) : defaultValue;
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
}

describe('agy proxy CA', () => {
  test('CA is valid for about five years', async () => {
    const store = new MemoryStore();
    const ca = await loadOrCreateCa(store);
    const spanDays = (ca.cert.notAfter.getTime() - ca.cert.notBefore.getTime()) / DAY_MS;
    const expectedDays = CA_VALIDITY_YEARS * 365.25;
    expect(Math.abs(spanDays - expectedDays)).toBeLessThan(3);
  });

  test('leaf certificate for a host is signed by the CA and valid for 30 days', async () => {
    const store = new MemoryStore();
    const ca = await loadOrCreateCa(store);
    const leafKey = await createLeafKey();
    const leaf = await issueLeafCert(ca, leafKey, 'daily-cloudcode-pa.googleapis.com');

    expect(await leaf.verify({ publicKey: ca.cert.publicKey, signatureOnly: true })).toBe(true);
    expect(leaf.issuer).toBe(ca.cert.subject);
    const sanNames = leaf.getExtension(x509.SubjectAlternativeNameExtension)?.names.items ?? [];
    expect(sanNames.map((name) => name.value)).toEqual(['daily-cloudcode-pa.googleapis.com']);
    expect(leaf.notAfter.getTime() - Date.now()).toBeGreaterThan(LEAF_VALIDITY_MS - DAY_MS);
    expect(leaf.notAfter.getTime() - Date.now()).toBeLessThanOrEqual(LEAF_VALIDITY_MS + 1000);
  });

  test('IP hosts get an IP SAN', async () => {
    const ca = await loadOrCreateCa(new MemoryStore());
    const leaf = await issueLeafCert(ca, await createLeafKey(), '127.0.0.1');
    const sanNames = leaf.getExtension(x509.SubjectAlternativeNameExtension)?.names.items ?? [];
    expect(sanNames.map((name) => name.type)).toEqual(['ip']);
  });

  test('CA is reloaded from the store rather than regenerated', async () => {
    const store = new MemoryStore();
    const first = await loadOrCreateCa(store);
    const second = await loadOrCreateCa(store);
    expect(second.certPem).toBe(first.certPem);
    expect(store.values.get(AGY_SETTING_KEYS.caCertPem)).toBe(first.certPem);
  });

  test('rotateCa replaces the stored CA', async () => {
    const store = new MemoryStore();
    const first = await loadOrCreateCa(store);
    const next = await rotateCa(store);
    expect(next.certPem).not.toBe(first.certPem);
    const reloaded = await loadOrCreateCa(store);
    expect(reloaded.certPem).toBe(next.certPem);
  });

  test('leaf notAfter is capped at the CA notAfter', async () => {
    const ca = await loadOrCreateCa(new MemoryStore());
    const nearCaEnd = new Date(ca.cert.notAfter.getTime() - DAY_MS);
    const leaf = await issueLeafCert(ca, await createLeafKey(), 'run.googleapis.com', nearCaEnd);
    expect(leaf.notAfter.getTime()).toBe(ca.cert.notAfter.getTime());
  });

  test('a stored CA within 30 days of expiry logs a warning but is still reused', async () => {
    const store = new MemoryStore();
    const stored = await rotateCa(store);
    const nearEnd = new Date(stored.cert.notAfter.getTime() - 10 * DAY_MS);
    const warn = spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      const reloaded = await loadOrCreateCa(store, nearEnd);
      expect(reloaded.certPem).toBe(stored.certPem);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('expires');
    } finally {
      warn.mockRestore();
    }
  });

  test('a stored CA far from expiry does not log a warning', async () => {
    const store = new MemoryStore();
    await rotateCa(store);
    const warn = spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      await loadOrCreateCa(store);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
