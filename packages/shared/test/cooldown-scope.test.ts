import { describe, expect, it } from 'bun:test';

import {
  cooldownMatchesModel,
  findMatchingCooldown,
  isModelScopeCooldownKey,
  isQuotaCooldownExempt,
  makeModelScopeCooldownKey,
  modelMatchesQuotaScope,
  normalizeModelScope,
  parseModelScopeCooldownKey,
  resolveMeterModelScope,
} from '../src/cooldown-scope';

describe('cooldown-scope utilities', () => {
  describe('key normalization and parsing', () => {
    it('normalizes model scope strings into hyphenated lowercase tokens', () => {
      expect(normalizeModelScope('Fable')).toBe('fable');
      expect(normalizeModelScope('Opus 4.6')).toBe('opus-4-6');
      expect(normalizeModelScope('anthropic/claude-3-opus')).toBe('claude-3-opus');
      expect(normalizeModelScope('claude-fable-5-1:high')).toBe('claude-fable-5-1');
    });

    it('creates and parses wildcard scope cooldown keys', () => {
      expect(makeModelScopeCooldownKey('Fable')).toBe('*fable*');
      expect(makeModelScopeCooldownKey('claude-3-opus')).toBe('*claude-3-opus*');
      expect(makeModelScopeCooldownKey('   ')).toBeNull();
      expect(makeModelScopeCooldownKey('---')).toBeNull();
      expect(makeModelScopeCooldownKey('日本語')).toBeNull();
      expect(makeModelScopeCooldownKey('@fast')).toBeNull();

      expect(isModelScopeCooldownKey('*fable*')).toBe(true);
      expect(isModelScopeCooldownKey('**')).toBe(false);
      expect(isModelScopeCooldownKey('fable')).toBe(false);
      expect(isModelScopeCooldownKey('')).toBe(false);

      expect(parseModelScopeCooldownKey('*fable*')).toBe('fable');
      expect(parseModelScopeCooldownKey('*claude-3-opus*')).toBe('claude-3-opus');
      expect(parseModelScopeCooldownKey('claude-fable-5-1')).toBeNull();
      expect(parseModelScopeCooldownKey('')).toBeNull();
    });
  });

  describe('modelMatchesQuotaScope', () => {
    it('matches family scopes across versions, vendor prefixes, and decorators', () => {
      for (const model of [
        'claude-fable-5',
        'claude-fable-5-1',
        'claude-fable-5-2',
        'claude-fable-5-1-20260901',
        'anthropic/claude-fable-5-1',
        'openrouter/anthropic/claude-fable-5-1:high',
        'claude-fable-5-1@fast',
        'claude-fable-5-1[1m]',
        'claude-fable-5-1:high@priority[1m]',
      ]) {
        expect(modelMatchesQuotaScope(model, 'Fable')).toBe(true);
      }

      expect(modelMatchesQuotaScope('claude-opus-4-6', 'Opus')).toBe(true);
      expect(modelMatchesQuotaScope('claude-opus-5', 'Opus')).toBe(true);
      expect(modelMatchesQuotaScope('claude-sonnet-4-6', 'Sonnet')).toBe(true);
      expect(modelMatchesQuotaScope('claude-haiku-4-5', 'Haiku')).toBe(true);
      expect(modelMatchesQuotaScope('claude-omelette-5', 'Omelette')).toBe(true);

      expect(modelMatchesQuotaScope('claude-opus-4-6', 'Fable')).toBe(false);
      expect(modelMatchesQuotaScope('claude-opus-5', 'Fable')).toBe(false);
      expect(modelMatchesQuotaScope('claude-sonnet-4-6', 'Fable')).toBe(false);
      expect(modelMatchesQuotaScope('claude-fablex-5', 'Fable')).toBe(false);
    });

    it('matches specific model IDs and versioned scopes while rejecting sibling versions', () => {
      expect(modelMatchesQuotaScope('claude-3-opus', 'claude-3-opus')).toBe(true);
      expect(modelMatchesQuotaScope('claude-3-opus-20240229', 'claude-3-opus')).toBe(true);
      expect(modelMatchesQuotaScope('claude-opus-4-6', 'claude-3-opus')).toBe(false);

      expect(modelMatchesQuotaScope('claude-opus-4-6', 'claude-opus-4-6')).toBe(true);
      expect(modelMatchesQuotaScope('claude-opus-4-6', 'Opus 4.6')).toBe(true);
      expect(modelMatchesQuotaScope('claude-haiku-4-5', 'Haiku 4.5')).toBe(true);
      expect(modelMatchesQuotaScope('claude-haiku-4.5-20251001', 'Haiku 4.5')).toBe(true);

      expect(modelMatchesQuotaScope('claude-opus-5', 'claude-opus-5')).toBe(true);
      expect(modelMatchesQuotaScope('claude-opus-5-20260501', 'claude-opus-5')).toBe(true);
      expect(modelMatchesQuotaScope('claude-opus-5-latest', 'claude-opus-5')).toBe(true);
      expect(modelMatchesQuotaScope('claude-opus-5[1m]', 'claude-opus-5')).toBe(true);
      expect(modelMatchesQuotaScope('claude-opus-5-5', 'claude-opus-5')).toBe(false);

      expect(modelMatchesQuotaScope('claude-fable-5-1', 'claude-fable-5-1')).toBe(true);
      expect(modelMatchesQuotaScope('claude-fable-5-2', 'claude-fable-5-1')).toBe(false);

      expect(modelMatchesQuotaScope('gpt-5', 'gpt-5')).toBe(true);
      expect(modelMatchesQuotaScope('gpt-5-mini', 'gpt-5')).toBe(false);
    });

    it('preserves digit-prefixed parameter size tags on colons', () => {
      expect(modelMatchesQuotaScope('llama3:8b', 'llama3:8b')).toBe(true);
      expect(modelMatchesQuotaScope('llama3:8b', 'llama3:70b')).toBe(false);
      expect(modelMatchesQuotaScope('llama3:8b', 'llama3')).toBe(true);
    });
  });

  describe('cooldownMatchesModel', () => {
    it('handles provider-wide, wildcard model-scoped, and exact entries', () => {
      expect(cooldownMatchesModel('', '')).toBe(true);
      expect(cooldownMatchesModel('', 'claude-opus-4-6')).toBe(true);
      expect(cooldownMatchesModel('', '*fable*')).toBe(true);

      expect(cooldownMatchesModel('*fable*', '*fable*')).toBe(true);
      expect(cooldownMatchesModel('*fable*', 'claude-fable-5-1')).toBe(true);
      expect(cooldownMatchesModel('*fable*', 'claude-opus-4-6')).toBe(false);
      expect(cooldownMatchesModel('*fable*', '')).toBe(false);
      expect(cooldownMatchesModel('*fable*', '*opus*')).toBe(false);

      expect(cooldownMatchesModel('claude-opus-4-6', 'claude-opus-4-6')).toBe(true);
      expect(cooldownMatchesModel('claude-opus-4-6', 'claude-opus-5')).toBe(false);
      expect(cooldownMatchesModel('claude-opus-4-6', '')).toBe(false);
      expect(cooldownMatchesModel('claude-opus-4-6', '*opus*')).toBe(false);
    });
  });

  describe('findMatchingCooldown', () => {
    it('returns the longest-remaining matching cooldown while ignoring account-scoped entries', () => {
      const cooldowns = [
        { provider: 'claude', model: '*fable*', timeRemainingMs: 120_000 },
        { provider: 'claude', model: 'claude-fable-5-1', timeRemainingMs: 300_000 },
        { provider: 'claude', model: '*opus*', timeRemainingMs: 600_000, accountId: 'acct-1' },
        { provider: 'other', model: '', timeRemainingMs: 900_000 },
      ];

      expect(findMatchingCooldown(cooldowns, 'claude', 'claude-fable-5-1')?.timeRemainingMs).toBe(
        300_000
      );
      expect(findMatchingCooldown(cooldowns, 'claude', 'claude-fable-5')?.model).toBe('*fable*');
      expect(findMatchingCooldown(cooldowns, 'claude', 'claude-opus-4-6')).toBeUndefined();
      expect(findMatchingCooldown(cooldowns, 'other', 'claude-opus-4-6')?.model).toBe('');
      expect(findMatchingCooldown(cooldowns, undefined, 'claude-fable-5')).toBeUndefined();
      expect(findMatchingCooldown(cooldowns, 'claude', undefined)).toBeUndefined();
    });
  });

  describe('quota cooldown exemption', () => {
    it('reads the flag from the model config map only', () => {
      const models = { free: { quota_cooldown_exempt: true }, paid: {} };
      expect(isQuotaCooldownExempt(models, 'free')).toBe(true);
      expect(isQuotaCooldownExempt(models, 'paid')).toBe(false);
      expect(isQuotaCooldownExempt(models, 'unlisted')).toBe(false);
      expect(isQuotaCooldownExempt(['free'], 'free')).toBe(false);
      expect(isQuotaCooldownExempt(undefined, 'free')).toBe(false);
    });

    it('matches only the exact model cooldown for an exempt model', () => {
      const quota = [
        { provider: 'p', model: '', timeRemainingMs: 900_000 },
        { provider: 'p', model: '*free*', timeRemainingMs: 600_000 },
      ];
      const failure = { provider: 'p', model: 'free', timeRemainingMs: 60_000 };

      expect(findMatchingCooldown(quota, 'p', 'free', true)).toBeUndefined();
      expect(findMatchingCooldown([...quota, failure], 'p', 'free', true)).toBe(failure);
    });
  });

  describe('resolveMeterModelScope', () => {
    it('prefers explicit modelScope and falls back to stored scope/key/label', () => {
      expect(
        resolveMeterModelScope({
          key: 'weekly_model_fable',
          scope: 'model',
          label: 'Weekly · Fable',
          modelScope: 'claude-fable-5',
        })
      ).toBe('claude-fable-5');

      expect(
        resolveMeterModelScope({
          key: 'weekly_model_fable',
          scope: 'model',
          label: 'Weekly · Fable',
        })
      ).toBe('Fable');

      expect(
        resolveMeterModelScope({
          key: 'weekly_model_fable_2',
          scope: 'model',
          label: 'Weekly · Fable',
        })
      ).toBe('Fable');
      expect(
        modelMatchesQuotaScope(
          'claude-fable-5-1',
          resolveMeterModelScope({
            key: 'weekly_model_fable_2',
            scope: 'model',
            label: 'Weekly · Fable',
          })!
        )
      ).toBe(true);

      expect(
        resolveMeterModelScope({
          key: 'weekly_model_fable_10',
          scope: 'model',
          label: 'Weekly · Fable',
        })
      ).toBe('Fable');

      expect(
        resolveMeterModelScope({
          key: 'weekly_model_opus_4_6',
          scope: 'model',
          label: 'Weekly · Opus 4.6',
        })
      ).toBe('Opus 4.6');

      expect(
        resolveMeterModelScope({
          key: 'weekly_model_opus_4_6_2',
          scope: 'model',
          label: 'Weekly · Opus 4.6',
        })
      ).toBe('Opus 4.6');

      expect(
        resolveMeterModelScope({
          key: 'weekly_model_claude-3-opus',
          scope: 'model',
          label: 'Weekly · Opus',
        })
      ).toBe('claude-3-opus');

      expect(
        resolveMeterModelScope({
          key: 'weekly_model_claude-3-opus_2',
          scope: 'model',
          label: 'Weekly · Opus',
        })
      ).toBe('claude-3-opus');

      expect(
        resolveMeterModelScope({
          key: 'weekly_model_fable_2',
          scope: 'model',
        })
      ).toBe('fable');

      expect(
        resolveMeterModelScope({
          key: 'custom_scoped_key',
          scope: 'model',
          label: 'Weekly · Opus',
        })
      ).toBe('Opus');

      expect(
        resolveMeterModelScope({
          key: 'weekly_surface_code',
          scope: 'surface',
          label: 'Weekly · Code',
        })
      ).toBeUndefined();

      expect(
        resolveMeterModelScope({
          key: 'weekly',
          label: 'Weekly',
        })
      ).toBeUndefined();
    });
  });
});
