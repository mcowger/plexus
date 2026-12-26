import { McpKeyCreateSchema } from '@plexus/shared';
import { FastifyInstance } from 'fastify';

import {
  assertNoAliasRefCycles,
  CompactionConfigSchema,
  KeyConfigSchema,
  McpServerConfigSchema,
  McpServerSetConfigSchema,
  ModelConfigSchema,
  normalizeKeyConfig,
  ProviderConfigSchema,
  VideoConfigSchema,
} from '../../config';
import { ConfigService } from '../../services/configuration/config-service';
import { validateRawProviderSlug } from '../../services/dispatch/raw-passthrough';
import { mcpProcessManager } from '../../services/mcp-local/mcp-process-manager';
import { validateServerName } from '../../services/mcp-proxy/mcp-proxy-service';
import {
  closeMcpSetSessions,
  listMcpServerTools,
  previewMcpSetTools,
} from '../../services/mcp-sets';
import { OAuthAuthManager } from '../../services/oauth/oauth-auth-manager';
import { recordOAuthEvent } from '../../services/oauth/oauth-events';
import { DebugManager } from '../../services/observability/debug-manager';
import { UsageStorageService } from '../../services/observability/usage-storage';
import {
  getCheckerDefinitions,
  validateCheckerOptions,
} from '../../services/quota/checker-registry';
import { VisionDescriptorService } from '../../services/vision/vision-descriptor-service';
import { decryptField } from '../../utils/encryption';
import { isValidIpRule } from '../../utils/ip-match';
import { logger } from '../../utils/logger';
import { mergePatch, wantsDeepMerge } from './patch-merge';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateProviderQuotaChecker(config: {
  api_key?: string;
  oauth_provider?: string;
  oauth_account?: string;
  quota_checker?: {
    type: string;
    options?: Record<string, unknown>;
  };
}): { valid: true } | { valid: false; details: unknown } {
  const quotaChecker = config.quota_checker;
  if (!quotaChecker) return { valid: true };

  const options = { ...(quotaChecker.options ?? {}) };
  if (config.api_key && config.api_key.toLowerCase() !== 'oauth' && options.apiKey === undefined) {
    options.apiKey = config.api_key;
  }
  if (config.oauth_provider && options.oauthProvider === undefined) {
    options.oauthProvider = config.oauth_provider;
  }
  if (config.oauth_account && options.oauthAccountId === undefined) {
    options.oauthAccountId = config.oauth_account;
  }

  const parsed = validateCheckerOptions(quotaChecker.type, options);
  return parsed.success ? { valid: true } : { valid: false, details: parsed.error.issues };
}

function serializeMcpKey(key: {
  id: number;
  key: string;
  isActive: boolean | number;
  cooldownUntil: Date | number | null;
}) {
  return {
    id: key.id,
    key: decryptField(key.key) as string,
    is_active: key.isActive === true || key.isActive === 1,
    cooldown_until: key.cooldownUntil ? new Date(key.cooldownUntil).toISOString() : null,
  };
}

function mergeCompactionPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current };

  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
      continue;
    }

    if ((key === 'native' || key === 'headroom') && isRecord(value)) {
      const currentNested = isRecord(merged[key]) ? (merged[key] as Record<string, unknown>) : {};
      const nested = mergeCompactionPatch(currentNested, value);
      if (Object.keys(nested).length === 0) {
        delete merged[key];
      } else {
        merged[key] = nested;
      }
      continue;
    }

    merged[key] = value;
  }

  return merged;
}

export async function registerConfigRoutes(
  fastify: FastifyInstance,
  usageStorage?: UsageStorageService
) {
  const configService = ConfigService.getInstance();

  // ─── Config Status ────────────────────────────────────────────────

  fastify.get('/v0/management/config/status', async (_request, reply) => {
    try {
      const config = configService.getConfig();
      return reply.send({
        providerCount: Object.keys(config.providers ?? {}).length,
        modelAliasCount: Object.keys(config.models ?? {}).length,
        keyCount: Object.keys(config.keys ?? {}).length,
        quotaCount: Object.keys(config.user_quotas ?? {}).length,
        mcpServerCount: Object.keys(config.mcpServers ?? config.mcp_servers ?? {}).length,
      });
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Config Export ────────────────────────────────────────────────

  fastify.get('/v0/management/config', async (_request, reply) => {
    try {
      const config = configService.getConfig();
      return reply.send(config);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.get('/v0/management/config/export', async (_request, reply) => {
    try {
      const exported = await configService.exportConfig();
      return reply.send(exported);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Providers ────────────────────────────────────────────────────

  fastify.get('/v0/management/providers', async (_request, reply) => {
    try {
      const providers = await configService.getRepository().getAllProviders();
      return reply.send(providers);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // Using wildcard to support slugs containing '/' (e.g. "provider/model")
  fastify.get('/v0/management/providers/*', async (request, reply) => {
    const slug = (request.params as { '*': string })['*'];
    try {
      const provider = await configService.getRepository().getProvider(slug);
      if (!provider) {
        return reply.code(404).send({ error: `Provider '${slug}' not found` });
      }
      return reply.send(provider);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // PUT — full create-or-replace, body must be a complete valid ProviderConfig
  // Using wildcard to support slugs containing '/' (e.g. "provider/model")
  fastify.put('/v0/management/providers/*', async (request, reply) => {
    const slug = (request.params as { '*': string })['*'];
    const result = ProviderConfigSchema.safeParse(request.body);
    if (!result.success) {
      return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
    }
    const quotaValidation = validateProviderQuotaChecker(result.data);
    if (!quotaValidation.valid) {
      return reply.code(400).send({ error: 'Validation failed', details: quotaValidation.details });
    }
    if (result.data.raw_passthrough?.enabled && !validateRawProviderSlug(slug)) {
      return reply.code(400).send({
        error: 'Raw passthrough requires a single slug-safe provider ID',
      });
    }
    try {
      await configService.saveProvider(slug, result.data);
      logger.debug(`Provider '${slug}' saved via API (PUT)`);
      return reply.send({ success: true, slug });
    } catch (e: any) {
      logger.error(`Failed to save provider '${slug}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // PATCH — partial update; merges into existing config then validates the result
  // `?merge=deep` merges nested objects (e.g. models) instead of replacing them.
  // Using wildcard to support slugs containing '/' (e.g. "provider/model")
  fastify.patch('/v0/management/providers/*', async (request, reply) => {
    const slug = (request.params as { '*': string })['*'];
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }
    try {
      const existing = await configService.getRepository().getProvider(slug);
      if (!existing) {
        return reply.code(404).send({ error: `Provider '${slug}' not found` });
      }
      const deepMerge = wantsDeepMerge(request.query);
      const merged = deepMerge
        ? mergePatch(existing as Record<string, unknown>, body)
        : ({ ...existing, ...body } as Record<string, unknown>);
      if (!deepMerge) {
        // Explicit null clears a saved top-level setting on PATCH; omission preserves it.
        // (mergePatch already treats every null as a removal.)
        for (const [key, value] of Object.entries(body)) {
          if (value === null) delete merged[key];
        }
      }
      const result = ProviderConfigSchema.safeParse(merged);
      if (!result.success) {
        return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
      }
      const quotaValidation = validateProviderQuotaChecker(result.data);
      if (!quotaValidation.valid) {
        return reply
          .code(400)
          .send({ error: 'Validation failed', details: quotaValidation.details });
      }
      if (result.data.raw_passthrough?.enabled && !validateRawProviderSlug(slug)) {
        return reply.code(400).send({
          error: 'Raw passthrough requires a single slug-safe provider ID',
        });
      }
      await configService.saveProvider(slug, result.data);
      logger.debug(`Provider '${slug}' updated via API (PATCH)`);
      return reply.send({ success: true, slug });
    } catch (e: any) {
      logger.error(`Failed to patch provider '${slug}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // Using wildcard to support providerIds containing '/' (e.g. "provider/model")
  fastify.delete('/v0/management/providers/*', async (request, reply) => {
    const providerId = (request.params as { '*': string })['*'];
    const query = request.query as { cascade?: string };
    const cascade = query.cascade === 'true';

    try {
      const deletedCredential = await configService.deleteProvider(providerId, cascade);
      if (deletedCredential) {
        // DB row is gone with the provider; evict any in-memory tokens too.
        OAuthAuthManager.getInstance().evictCredentials(
          deletedCredential.providerType,
          deletedCredential.accountId
        );
        await recordOAuthEvent(
          deletedCredential.providerType,
          deletedCredential.accountId,
          'deleted'
        );
      }
      logger.debug(`Provider '${providerId}' deleted via API${cascade ? ' (cascade)' : ''}`);
      return reply.send({ success: true, provider: providerId });
    } catch (e: any) {
      logger.error(`Failed to delete provider '${providerId}'`, e);
      return reply.code(500).send({ error: e.message || 'Internal server error' });
    }
  });

  // ─── Model Aliases ────────────────────────────────────────────────

  fastify.get('/v0/management/aliases', async (_request, reply) => {
    try {
      const aliases = await configService.getRepository().getAllAliases();
      return reply.send(aliases);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // Auto-mapped target groups are derived at config rebuild. Force a rebuild so
  // changes to provider model lists are reflected without editing anything.
  fastify.post('/v0/management/aliases/recalculate-auto-targets', async (_request, reply) => {
    try {
      await configService.flush();
      const models = configService.getConfig().models ?? {};
      const recalculated = Object.values(models).filter(
        (alias) => alias.auto_targets?.enabled === true
      ).length;
      return reply.send({ recalculated });
    } catch (e: any) {
      logger.error('Failed to recalculate auto targets', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // Using wildcard to support slugs containing '/' (e.g. "provider/model")
  fastify.get('/v0/management/aliases/*', async (request, reply) => {
    const slug = (request.params as { '*': string })['*'];
    try {
      const alias = await configService.getRepository().getAlias(slug);
      if (!alias) {
        return reply.code(404).send({ error: `Alias '${slug}' not found` });
      }
      return reply.send({ slug, ...alias });
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // PUT — full create-or-replace with Zod validation
  // Using wildcard to support slugs containing '/' (e.g. "provider/model")
  fastify.put('/v0/management/aliases/*', async (request, reply) => {
    const slug = (request.params as { '*': string })['*'];
    const result = ModelConfigSchema.safeParse(request.body);
    if (!result.success) {
      return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
    }
    try {
      const currentModels = await configService.getRepository().getAllAliases();
      assertNoAliasRefCycles({ ...currentModels, [slug]: result.data });

      await configService.saveAlias(slug, result.data);

      logger.debug(`Model alias '${slug}' saved via API (PUT)`);
      return reply.send({ success: true, slug });
    } catch (e: any) {
      logger.error(`Failed to save model alias '${slug}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // PATCH — partial update; merges into existing alias then validates
  // `?merge=deep` merges nested objects instead of replacing them.
  // Using wildcard to support slugs containing '/' (e.g. "provider/model")
  fastify.patch('/v0/management/aliases/*', async (request, reply) => {
    const slug = (request.params as { '*': string })['*'];
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }
    try {
      const existing = await configService.getRepository().getAlias(slug);
      if (!existing) {
        return reply.code(404).send({ error: `Alias '${slug}' not found` });
      }
      const merged = wantsDeepMerge(request.query)
        ? mergePatch(existing as Record<string, unknown>, body)
        : ({ ...existing, ...body } as Record<string, unknown>);
      const result = ModelConfigSchema.safeParse(merged);
      if (!result.success) {
        return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
      }
      const currentModels = await configService.getRepository().getAllAliases();
      assertNoAliasRefCycles({ ...currentModels, [slug]: result.data });

      await configService.saveAlias(slug, result.data);

      logger.debug(`Model alias '${slug}' updated via API (PATCH)`);
      return reply.send({ success: true, slug });
    } catch (e: any) {
      logger.error(`Failed to patch model alias '${slug}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // Using wildcard to support aliasIds containing '/' (e.g. "provider/model")
  fastify.delete('/v0/management/models/*', async (request, reply) => {
    const aliasId = (request.params as { '*': string })['*'];

    try {
      await configService.deleteAlias(aliasId);
      logger.debug(`Model alias '${aliasId}' deleted via API`);
      return reply.send({ success: true });
    } catch (e: any) {
      logger.error(`Failed to delete model alias '${aliasId}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.delete('/v0/management/models', async (_request, reply) => {
    try {
      const deletedCount = await configService.deleteAllAliases();
      logger.debug(`Deleted all model aliases (${deletedCount}) via API`);
      return reply.send({ success: true, deletedCount });
    } catch (e: any) {
      logger.error('Failed to delete all model aliases', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── API Keys ─────────────────────────────────────────────────────

  fastify.get('/v0/management/keys', async (_request, reply) => {
    try {
      const keys = await configService.getRepository().getAllKeys();
      return reply.send(keys);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.get('/v0/management/keys/:name', async (request, reply) => {
    const { name } = request.params as { name: string };
    try {
      const keys = await configService.getRepository().getAllKeys();
      const key = keys[name];
      if (!key) {
        return reply.code(404).send({ error: `API key '${name}' not found` });
      }
      return reply.send({ name, ...key });
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // PUT — full create-or-replace with Zod validation
  fastify.put('/v0/management/keys/:name', async (request, reply) => {
    const { name } = request.params as { name: string };
    if (name.includes('*')) {
      return reply
        .code(400)
        .send({ error: "Key name cannot contain '*' (reserved for the shared-quota bucket)" });
    }
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }
    const existing = await configService.getRepository().getAllKeys();
    if (
      existing[name] &&
      ('expiresInMinutes' in body || 'expiresAt' in body || 'disabledAt' in body)
    ) {
      return reply.code(400).send({ error: 'Key expiry cannot be changed after creation' });
    }
    if ('expiresAt' in body || 'disabledAt' in body) {
      return reply.code(400).send({ error: 'Expiry timestamps are managed by Plexus' });
    }
    const result = KeyConfigSchema.safeParse(body);
    if (!result.success) {
      return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
    }
    try {
      await configService.saveKey(name, normalizeKeyConfig(result.data));
      logger.debug(`API key '${name}' saved via API (PUT)`);
      return reply.send({ success: true, name });
    } catch (e: any) {
      logger.error(`Failed to save API key '${name}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/keys/:name', async (request, reply) => {
    const { name } = request.params as { name: string };
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }
    if ('expiresInMinutes' in body || 'expiresAt' in body || 'disabledAt' in body) {
      return reply.code(400).send({ error: 'Key expiry cannot be changed after creation' });
    }

    try {
      const keys = await configService.getRepository().getAllKeys();
      const existing = keys[name];
      if (!existing) {
        return reply.code(404).send({ error: `API key '${name}' not found` });
      }
      // Normalize a legacy `quota` field on the incoming body BEFORE merging,
      // so a legacy-format PATCH replaces the key's `quotas` instead of being
      // shadowed by the existing config's `quotas`.
      const normalized = normalizeKeyConfig(body);
      const merged = wantsDeepMerge(request.query)
        ? mergePatch(existing as Record<string, unknown>, normalized)
        : ({ ...existing, ...normalized } as Record<string, unknown>);
      const result = KeyConfigSchema.safeParse(merged);
      if (!result.success) {
        return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
      }
      await configService.saveKey(name, result.data);
      logger.debug(`API key '${name}' updated via API (PATCH)`);
      return reply.send({ success: true, name });
    } catch (e: any) {
      logger.error(`Failed to patch API key '${name}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.delete('/v0/management/keys/:name', async (request, reply) => {
    const { name } = request.params as { name: string };

    try {
      await configService.deleteKey(name);
      logger.debug(`API key '${name}' deleted via API`);
      return reply.send({ success: true });
    } catch (e: any) {
      logger.error(`Failed to delete API key '${name}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.post('/v0/management/keys/:name/disable', async (request, reply) => {
    const { name } = request.params as { name: string };
    try {
      const disabled = await configService.disableTimeBoundKey(name);
      if (!disabled) {
        return reply.code(400).send({ error: 'Only time-bound keys can be disabled' });
      }
      logger.debug(`Time-bound API key '${name}' disabled via API`);
      return reply.send({ success: true, name });
    } catch (e: any) {
      logger.error(`Failed to disable API key '${name}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── System Settings ──────────────────────────────────────────────

  fastify.get('/v0/management/system-settings', async (_request, reply) => {
    try {
      const settings = await configService.getAllSettings();
      return reply.send(settings);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/system-settings', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    // `default_quotas` is the one system setting with referential integrity:
    // every name must exist in `user_quotas`, mirroring the membership checks
    // on /quota/clear and /quota/recompute (the runtime only skip-and-warns on
    // dangling names, silently enforcing nothing). `null` clears the setting.
    if ('default_quotas' in body && body.default_quotas != null) {
      const dq = body.default_quotas;
      if (!Array.isArray(dq) || dq.some((v) => typeof v !== 'string')) {
        return reply.code(400).send({
          error: {
            message: `'default_quotas' must be an array of quota names`,
            type: 'invalid_request_error',
          },
        });
      }
      const defined = await configService.getRepository().getAllUserQuotas();
      const unknown = dq.filter((name) => !Object.hasOwn(defined, name));
      if (unknown.length > 0) {
        return reply.code(400).send({
          error: {
            message: `Unknown quota name(s) in 'default_quotas': ${unknown.join(', ')}. Quotas must be defined in user_quotas first.`,
            type: 'invalid_request_error',
          },
        });
      }
    }

    try {
      await configService.setSettingsBulk(body);
      logger.debug('System settings updated via API');
      return reply.send({ success: true });
    } catch (e: any) {
      logger.error('Failed to update system settings', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Failover Policy ─────────────────────────────────────────────

  fastify.get('/v0/management/config/failover', async (_request, reply) => {
    try {
      const failover = await configService.getRepository().getFailoverPolicy();
      return reply.send(failover);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/failover', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    try {
      // Read current values, merge with updates, and write back
      const current = await configService.getRepository().getFailoverPolicy();
      const merged = { ...current, ...body };

      if (body.enabled !== undefined) {
        await configService.setSetting('failover.enabled', merged.enabled);
      }
      if (body.retryableStatusCodes !== undefined) {
        await configService.setSetting(
          'failover.retryableStatusCodes',
          merged.retryableStatusCodes
        );
      }
      if (body.retryableErrors !== undefined) {
        await configService.setSetting('failover.retryableErrors', merged.retryableErrors);
      }

      // Return the final merged state
      const updated = await configService.getRepository().getFailoverPolicy();
      logger.debug('Failover policy updated via API');
      return reply.send(updated);
    } catch (e: any) {
      logger.error('Failed to patch failover config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Capture Trace on Error ──────────────────────────────────────
  // Persisted admin toggle. When enabled, DebugManager captures traces for
  // every request and persists them only when a request writes an inference
  // error or triggers a cooldown, even if global/per-key debug is off.

  fastify.get('/v0/management/config/capture-trace-on-error', async (_request, reply) => {
    try {
      const enabled = await configService.getRepository().getCaptureTraceOnError();
      return reply.send({ enabled });
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/capture-trace-on-error', async (request, reply) => {
    const body = request.body as { enabled?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }
    if (typeof body.enabled !== 'boolean') {
      return reply.code(400).send({ error: 'enabled must be a boolean' });
    }

    try {
      // Persist to the database, then mirror to the in-memory DebugManager so
      // the change takes effect immediately without a restart.
      await configService.setSetting('debug.captureOnError', body.enabled);
      DebugManager.getInstance().setCaptureOnError(body.enabled);
      logger.debug('Capture-trace-on-error updated via API');
      return reply.send({ enabled: body.enabled });
    } catch (e: any) {
      logger.error('Failed to patch capture-trace-on-error config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Trusted Proxies ──────────────────────────────────────────────
  fastify.get('/v0/management/config/trusted-proxies', async (_request, reply) => {
    try {
      const trustedProxies = await configService.getRepository().getTrustedProxies();
      return reply.send({ trustedProxies });
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/trusted-proxies', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    const value = (body as { trustedProxies?: unknown }).trustedProxies;
    if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
      return reply.code(400).send({ error: 'trustedProxies must be an array of strings' });
    }

    const normalized = (value as string[]).map((v) => v.trim()).filter(Boolean);
    const invalid = normalized.find((entry) => !isValidIpRule(entry));
    if (invalid) {
      return reply.code(400).send({
        error: `Invalid IP rule: ${invalid}. Use IPv4/IPv6, CIDR (a.b.c.d/n, ::/n), or a range (a.b.c.d-N or addr-addr).`,
      });
    }

    try {
      await configService.setSetting('trustedProxies', normalized);
      const trustedProxies = await configService.getRepository().getTrustedProxies();
      logger.debug('Trusted proxies updated via API');
      return reply.send({ trustedProxies });
    } catch (e: any) {
      logger.error('Failed to patch trusted-proxies config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Cooldown Policy ──────────────────────────────────────────────

  fastify.get('/v0/management/config/cooldown', async (_request, reply) => {
    try {
      const cooldown = await configService.getRepository().getCooldownPolicy();
      return reply.send(cooldown);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/cooldown', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    try {
      // Read current values, merge with updates, and write back
      const current = await configService.getRepository().getCooldownPolicy();
      const merged = { ...current, ...body };

      // Validate cooldown values (minimum 0.1 minutes / 6 seconds)
      if (body.initialMinutes !== undefined) {
        const val = Number(merged.initialMinutes);
        if (!Number.isFinite(val) || val < 0.1) {
          return reply.code(400).send({ error: 'initialMinutes must be at least 0.1' });
        }
        await configService.setSetting('cooldown.initialMinutes', val);
      }
      if (body.maxMinutes !== undefined) {
        const val = Number(merged.maxMinutes);
        if (!Number.isFinite(val) || val < 0.1) {
          return reply.code(400).send({ error: 'maxMinutes must be at least 0.1' });
        }
        await configService.setSetting('cooldown.maxMinutes', val);
      }

      // Return the final merged state
      const updated = await configService.getRepository().getCooldownPolicy();
      logger.debug('Cooldown policy updated via API');
      return reply.send(updated);
    } catch (e: any) {
      logger.error('Failed to patch cooldown config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Exploration Rate ─────────────────────────────────────────────

  fastify.get('/v0/management/config/exploration-rate', async (_request, reply) => {
    try {
      const performanceExplorationRate = await configService.getSetting<number>(
        'performanceExplorationRate',
        0.05
      );
      const latencyExplorationRate = await configService.getSetting<number>(
        'latencyExplorationRate',
        0.05
      );
      const e2ePerformanceExplorationRate = await configService.getSetting<number>(
        'e2ePerformanceExplorationRate',
        0.05
      );
      return reply.send({
        performanceExplorationRate,
        latencyExplorationRate,
        e2ePerformanceExplorationRate,
      });
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/exploration-rate', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    try {
      if (body.performanceExplorationRate !== undefined) {
        const value = Number(body.performanceExplorationRate);
        if (!Number.isFinite(value) || value < 0 || value > 1) {
          return reply
            .code(400)
            .send({ error: 'performanceExplorationRate must be a number between 0 and 1' });
        }
        await configService.setSetting('performanceExplorationRate', value);
      }
      if (body.latencyExplorationRate !== undefined) {
        const value = Number(body.latencyExplorationRate);
        if (!Number.isFinite(value) || value < 0 || value > 1) {
          return reply
            .code(400)
            .send({ error: 'latencyExplorationRate must be a number between 0 and 1' });
        }
        await configService.setSetting('latencyExplorationRate', value);
      }
      if (body.e2ePerformanceExplorationRate !== undefined) {
        const value = Number(body.e2ePerformanceExplorationRate);
        if (!Number.isFinite(value) || value < 0 || value > 1) {
          return reply
            .code(400)
            .send({ error: 'e2ePerformanceExplorationRate must be a number between 0 and 1' });
        }
        await configService.setSetting('e2ePerformanceExplorationRate', value);
      }

      const performanceExplorationRate = await configService.getSetting<number>(
        'performanceExplorationRate',
        0.05
      );
      const latencyExplorationRate = await configService.getSetting<number>(
        'latencyExplorationRate',
        0.05
      );
      const e2ePerformanceExplorationRate = await configService.getSetting<number>(
        'e2ePerformanceExplorationRate',
        0.05
      );
      logger.debug('Exploration rate settings updated via API');
      return reply.send({
        performanceExplorationRate,
        latencyExplorationRate,
        e2ePerformanceExplorationRate,
      });
    } catch (e: any) {
      logger.error('Failed to patch exploration rate config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Background Exploration ──────────────────────────────────────

  fastify.get('/v0/management/config/background-exploration', async (_request, reply) => {
    try {
      const cfg = await configService.getRepository().getBackgroundExplorationConfig();
      return reply.send(cfg);
    } catch (e: any) {
      logger.error('Failed to read background-exploration config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/background-exploration', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    try {
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          return reply.code(400).send({ error: 'enabled must be a boolean' });
        }
        await configService.setSetting('backgroundExploration.enabled', body.enabled);
      }
      if (body.stalenessThresholdSeconds !== undefined) {
        const val = Number(body.stalenessThresholdSeconds);
        if (!Number.isFinite(val) || !Number.isInteger(val) || val < 1) {
          return reply
            .code(400)
            .send({ error: 'stalenessThresholdSeconds must be an integer >= 1' });
        }
        await configService.setSetting('backgroundExploration.stalenessThresholdSeconds', val);
      }
      if (body.workerConcurrency !== undefined) {
        const val = Number(body.workerConcurrency);
        if (!Number.isFinite(val) || !Number.isInteger(val) || val < 1 || val > 16) {
          return reply
            .code(400)
            .send({ error: 'workerConcurrency must be an integer between 1 and 16' });
        }
        await configService.setSetting('backgroundExploration.workerConcurrency', val);
      }

      const updated = await configService.getRepository().getBackgroundExplorationConfig();
      logger.debug('Background exploration config updated via API');
      return reply.send(updated);
    } catch (e: any) {
      logger.error('Failed to patch background-exploration config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Timeout Config ───────────────────────────────────────────────

  fastify.get('/v0/management/config/timeout', async (_request, reply) => {
    try {
      const timeout = await configService.getRepository().getTimeoutConfig();
      return reply.send(timeout);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/timeout', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    try {
      if (body.defaultSeconds !== undefined) {
        const val = Number(body.defaultSeconds);
        if (!Number.isFinite(val) || !Number.isInteger(val) || val < 1 || val > 3600) {
          return reply
            .code(400)
            .send({ error: 'defaultSeconds must be an integer between 1 and 3600' });
        }
        await configService.setSetting('timeout.defaultSeconds', val);
      }

      const updated = await configService.getRepository().getTimeoutConfig();
      logger.debug('Timeout config updated via API');
      return reply.send(updated);
    } catch (e: any) {
      logger.error('Failed to patch timeout config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Video Config ──────────────────────────────────────────────────

  fastify.get('/v0/management/config/video', async (_request, reply) => {
    try {
      const video = await configService.getRepository().getVideoConfig();
      return reply.send(video);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/video', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }
    const entries: Record<string, number> = {};
    for (const key of ['pollIntervalSeconds', 'maxJobMinutes'] as const) {
      if (body[key] === undefined) continue;
      const parsed = VideoConfigSchema.shape[key].safeParse(body[key]);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: `${key}: ${parsed.error.issues[0]?.message ?? 'invalid value'}` });
      }
      entries[`video.${key}`] = parsed.data;
    }

    try {
      if (Object.keys(entries).length > 0) {
        await configService.setSettingsBulk(entries);
      }
      const updated = await configService.getRepository().getVideoConfig();
      logger.debug('Video config updated via API');
      return reply.send(updated);
    } catch (e: any) {
      logger.error('Failed to patch video config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Stall Config ──────────────────────────────────────────────────

  fastify.get('/v0/management/config/stall', async (_request, reply) => {
    try {
      const stall = await configService.getRepository().getStallConfig();
      return reply.send(stall);
    } catch (e: any) {
      logger.error('Failed to read stall config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/stall', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    try {
      if (body.ttfbSeconds !== undefined) {
        if (body.ttfbSeconds === null) {
          await configService.setSetting('stall.ttfbSeconds', null);
        } else {
          const val = Number(body.ttfbSeconds);
          if (!Number.isFinite(val) || val < 5 || val > 120) {
            return reply
              .code(400)
              .send({ error: 'ttfbSeconds must be null or a number between 5 and 120' });
          }
          await configService.setSetting('stall.ttfbSeconds', val);
        }
      }
      if (body.ttfbBytes !== undefined) {
        const val = Number(body.ttfbBytes);
        if (!Number.isFinite(val) || !Number.isInteger(val) || val < 50 || val > 10000) {
          return reply
            .code(400)
            .send({ error: 'ttfbBytes must be an integer between 50 and 10000' });
        }
        await configService.setSetting('stall.ttfbBytes', val);
      }
      if (body.minBytesPerSecond !== undefined) {
        if (body.minBytesPerSecond === null) {
          await configService.setSetting('stall.minBytesPerSecond', null);
        } else {
          const val = Number(body.minBytesPerSecond);
          if (!Number.isFinite(val) || !Number.isInteger(val) || val < 50 || val > 5000) {
            return reply
              .code(400)
              .send({ error: 'minBytesPerSecond must be null or an integer between 50 and 5000' });
          }
          await configService.setSetting('stall.minBytesPerSecond', val);
        }
      }
      if (body.windowSeconds !== undefined) {
        const val = Number(body.windowSeconds);
        if (!Number.isFinite(val) || !Number.isInteger(val) || val < 3 || val > 30) {
          return reply
            .code(400)
            .send({ error: 'windowSeconds must be an integer between 3 and 30' });
        }
        await configService.setSetting('stall.windowSeconds', val);
      }
      if (body.gracePeriodSeconds !== undefined) {
        const val = Number(body.gracePeriodSeconds);
        if (!Number.isFinite(val) || !Number.isInteger(val) || val < 0 || val > 120) {
          return reply
            .code(400)
            .send({ error: 'gracePeriodSeconds must be an integer between 0 and 120' });
        }
        await configService.setSetting('stall.gracePeriodSeconds', val);
      }
      if (body.stallCooldown !== undefined) {
        if (typeof body.stallCooldown !== 'boolean') {
          return reply.code(400).send({ error: 'stallCooldown must be a boolean' });
        }
        await configService.setSetting('stall.stallCooldown', body.stallCooldown);
      }

      const updated = await configService.getRepository().getStallConfig();
      logger.debug('Stall config updated via API');
      return reply.send(updated);
    } catch (e: any) {
      logger.error('Failed to patch stall config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Compaction Config ────────────────────────────────────────────

  fastify.get('/v0/management/config/compaction', async (_request, reply) => {
    try {
      const compaction = await configService.getRepository().getCompactionConfig();
      return reply.send(compaction ?? {});
    } catch (e: any) {
      logger.error('Failed to get compaction config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/compaction', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }
    try {
      const current = (await configService.getRepository().getCompactionConfig()) ?? {};
      const merged = mergeCompactionPatch(current as Record<string, unknown>, body);
      const parsed = CompactionConfigSchema.safeParse(merged);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: 'Invalid compaction config', details: parsed.error.issues });
      }
      await configService.setSetting('compaction', parsed.data);
      return reply.send(parsed.data);
    } catch (e: any) {
      logger.error('Failed to patch compaction config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Vision Fallthrough ───────────────────────────────────────────

  fastify.get('/v0/management/config/vision-fallthrough', async (_request, reply) => {
    try {
      const vf = await configService.getSetting('vision_fallthrough', {});
      return reply.send(vf);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/vision-fallthrough', async (request, reply) => {
    try {
      const updates = request.body as Record<string, unknown> | null;
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return reply.code(400).send({ error: 'Object body is required' });
      }
      const current = await configService.getSetting<any>('vision_fallthrough', {});
      const merged = { ...current, ...updates };
      await configService.setSetting('vision_fallthrough', merged);
      return reply.send(merged);
    } catch (e: any) {
      logger.error('Failed to patch vision-fallthrough config', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Vision Descriptor Cache ──────────────────────────────────────

  fastify.post('/v0/management/cache/vision-descriptor/clear', async (_request, reply) => {
    VisionDescriptorService.clearCache();
    return reply.send({ success: true, message: 'Vision descriptor cache cleared.' });
  });

  // ─── MCP Servers ──────────────────────────────────────────────────

  fastify.get('/v0/management/mcp-servers', async (_request, reply) => {
    try {
      const servers = await configService.getRepository().getAllMcpServers();
      return reply.send(servers);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.get('/v0/management/mcp-servers/:serverName', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };

    try {
      const server = await configService.getRepository().getMcpServerDetail(serverName);
      if (!server) {
        return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
      }
      const { show_secrets } = request.query as { show_secrets?: string };
      if (show_secrets !== 'true') {
        for (const fields of [server.headers, server.env]) {
          if (fields) {
            for (const key of Object.keys(fields)) fields[key] = '[REDACTED]';
          }
        }
      }
      return reply.send(server);
    } catch (e: any) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.get('/v0/management/mcp-servers/:serverName/keys', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    const keys = await configService.getRepository().getMcpServerKeys(serverName);
    if (!keys) return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
    return reply.send({ keys: keys.map(serializeMcpKey) });
  });

  fastify.post('/v0/management/mcp-servers/:serverName/keys', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    const result = McpKeyCreateSchema.safeParse(request.body);
    if (!result.success) {
      return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
    }

    const key = await configService
      .getRepository()
      .addMcpServerKey(serverName, result.data.key, result.data.is_active ?? true);
    if (!key) return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
    return reply.code(201).send(serializeMcpKey(key));
  });

  fastify.delete('/v0/management/mcp-servers/:serverName/keys/:keyId', async (request, reply) => {
    const { serverName, keyId } = request.params as { serverName: string; keyId: string };
    const id = Number(keyId);
    if (!Number.isSafeInteger(id) || id < 1) {
      return reply.code(400).send({ error: 'keyId must be a positive integer' });
    }
    const deleted = await configService.getRepository().deleteMcpServerKey(serverName, id);
    if (!deleted) return reply.code(404).send({ error: `MCP key '${keyId}' not found` });
    return reply.send({ success: true });
  });

  fastify.post(
    '/v0/management/mcp-servers/:serverName/keys/:keyId/clear-cooldown',
    async (request, reply) => {
      const { serverName, keyId } = request.params as { serverName: string; keyId: string };
      const id = Number(keyId);
      if (!Number.isSafeInteger(id) || id < 1) {
        return reply.code(400).send({ error: 'keyId must be a positive integer' });
      }
      const cleared = await configService.getRepository().clearMcpServerKeyCooldown(serverName, id);
      if (!cleared) return reply.code(404).send({ error: `MCP key '${keyId}' not found` });
      return reply.send({ success: true });
    }
  );

  fastify.put('/v0/management/mcp-servers/:serverName', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };

    if (!validateServerName(serverName)) {
      return reply.code(400).send({
        error:
          'Invalid server name. Must be a non-reserved slug (lowercase letters, numbers, hyphens, underscores, 2-63 characters)',
      });
    }

    const result = McpServerConfigSchema.safeParse(request.body);
    if (!result.success) {
      return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
    }

    try {
      const sets = await configService.getRepository().getAllMcpServerSets();
      if (sets[serverName]) {
        return reply
          .code(409)
          .send({ error: `'${serverName}' is already used as an MCP set name` });
      }
      await configService.saveMcpServer(serverName, result.data);
      logger.debug(`MCP server '${serverName}' saved via API (PUT)`);
      return reply.send({ success: true, name: serverName });
    } catch (e: any) {
      logger.error(`Failed to save MCP server '${serverName}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/mcp-servers/:serverName', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }

    if (!validateServerName(serverName)) {
      return reply.code(400).send({
        error:
          'Invalid server name. Must be a non-reserved slug (lowercase letters, numbers, hyphens, underscores, 2-63 characters)',
      });
    }

    try {
      const sets = await configService.getRepository().getAllMcpServerSets();
      if (sets[serverName]) {
        return reply
          .code(409)
          .send({ error: `'${serverName}' is already used as an MCP set name` });
      }
      const servers = await configService.getRepository().getAllMcpServers();
      const existing = servers[serverName];
      if (!existing) {
        return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
      }
      const merged = wantsDeepMerge(request.query)
        ? mergePatch(existing as Record<string, unknown>, body)
        : ({ ...existing, ...body } as Record<string, unknown>);
      const result = McpServerConfigSchema.safeParse(merged);
      if (!result.success) {
        return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
      }
      await configService.saveMcpServer(serverName, result.data);
      logger.debug(`MCP server '${serverName}' updated via API (PATCH)`);
      return reply.send({ success: true, name: serverName });
    } catch (e: any) {
      logger.error(`Failed to patch MCP server '${serverName}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.delete('/v0/management/mcp-servers/:serverName', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };

    try {
      const servers = await configService.getRepository().getAllMcpServers();
      if (!servers[serverName]) {
        return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
      }
      const sets = await configService.getRepository().getAllMcpServerSets();
      const containing = Object.entries(sets)
        .filter(([, set]) => set.members.some((member) => member.server === serverName))
        .map(([setName]) => setName);
      if (containing.length > 0) {
        return reply.code(409).send({
          error: `MCP server '${serverName}' is a member of set(s): ${containing.join(', ')}. Remove it from those sets first.`,
        });
      }
      await mcpProcessManager.deleteServer(serverName, () =>
        configService.deleteMcpServer(serverName)
      );
      logger.debug(`MCP server '${serverName}' deleted via API`);
      return reply.send({ success: true });
    } catch (e: any) {
      logger.error(`Failed to delete MCP server '${serverName}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.get('/v0/management/mcp-servers/:serverName/status', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    logger.info(`MCP local status requested for '${serverName}'`);
    const servers = await configService.getRepository().getAllMcpServers();
    const server = servers[serverName];
    if (!server) return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
    return reply.send(mcpProcessManager.getStatus(serverName, server));
  });

  fastify.get('/v0/management/mcp-servers/:serverName/tools', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    const servers = await configService.getRepository().getAllMcpServers();
    if (!servers[serverName]) {
      return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
    }
    try {
      const tools = await listMcpServerTools(serverName);
      return reply.send({ tools });
    } catch (e) {
      logger.error(`Failed to list tools for MCP server '${serverName}'`, e);
      return reply.code(502).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // ─── MCP Server Sets ──────────────────────────────────────────────

  fastify.get('/v0/management/mcp-sets', async (_request, reply) => {
    try {
      const sets = await configService.getRepository().getAllMcpServerSets();
      return reply.send(sets);
    } catch {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.get('/v0/management/mcp-sets/:name', async (request, reply) => {
    const { name } = request.params as { name: string };
    try {
      const sets = await configService.getRepository().getAllMcpServerSets();
      const set = sets[name];
      if (!set) return reply.code(404).send({ error: `MCP set '${name}' not found` });
      return reply.send({ name, ...set });
    } catch {
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.put('/v0/management/mcp-sets/:name', async (request, reply) => {
    const { name } = request.params as { name: string };

    if (!validateServerName(name)) {
      return reply.code(400).send({
        error:
          'Invalid set name. Must be a non-reserved slug (lowercase letters, numbers, hyphens, underscores, 2-63 characters)',
      });
    }

    const result = McpServerSetConfigSchema.safeParse(request.body);
    if (!result.success) {
      return reply.code(400).send({ error: 'Validation failed', details: result.error.issues });
    }

    try {
      const servers = await configService.getRepository().getAllMcpServers();
      if (servers[name]) {
        return reply.code(409).send({ error: `'${name}' is already used as an MCP server name` });
      }
      const create = isRecord(request.query) && request.query.create === 'true';
      if (create && (await configService.getRepository().getAllMcpServerSets())[name]) {
        return reply.code(409).send({ error: `MCP server set '${name}' already exists` });
      }
      const memberNames = result.data.members.map((member) => member.server);
      const unknown = memberNames.filter((server) => !servers[server]);
      if (unknown.length > 0) {
        return reply.code(400).send({ error: `Unknown MCP server(s): ${unknown.join(', ')}` });
      }
      if (new Set(memberNames).size !== memberNames.length) {
        return reply.code(400).send({ error: 'Each MCP server may appear at most once in a set' });
      }
      await configService.saveMcpServerSet(name, result.data);
      // The config cache rebuild is coalesced; flush it so a client reconnecting right after
      // the sessions close cannot be served from the old definition.
      await configService.flush();
      await closeMcpSetSessions(name);
      logger.debug(`MCP set '${name}' saved via API (PUT)`);
      return reply.send({ success: true, name });
    } catch (e) {
      logger.error(`Failed to save MCP set '${name}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.delete('/v0/management/mcp-sets/:name', async (request, reply) => {
    const { name } = request.params as { name: string };
    try {
      const sets = await configService.getRepository().getAllMcpServerSets();
      if (!sets[name]) return reply.code(404).send({ error: `MCP set '${name}' not found` });
      await configService.deleteMcpServerSet(name);
      await configService.flush();
      await closeMcpSetSessions(name);
      logger.debug(`MCP set '${name}' deleted via API`);
      return reply.send({ success: true });
    } catch (e) {
      logger.error(`Failed to delete MCP set '${name}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.get('/v0/management/mcp-sets/:name/tools', async (request, reply) => {
    const { name } = request.params as { name: string };
    try {
      const sets = await configService.getRepository().getAllMcpServerSets();
      if (!sets[name]) return reply.code(404).send({ error: `MCP set '${name}' not found` });
      return reply.send(await previewMcpSetTools(name));
    } catch (e) {
      logger.error(`Failed to preview tools for MCP set '${name}'`, e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.post('/v0/management/mcp-servers/:serverName/start', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    logger.info(`MCP local start requested for '${serverName}'`);
    const servers = await configService.getRepository().getAllMcpServers();
    const server = servers[serverName];
    if (!server) return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
    if (server.mode !== 'local_http')
      return reply.code(400).send({ error: 'MCP server is not local_http' });
    return reply.send(
      await mcpProcessManager.start(serverName, server, async () => {
        const currentServers = await configService.getRepository().getAllMcpServers();
        return currentServers[serverName];
      })
    );
  });

  fastify.post('/v0/management/mcp-servers/:serverName/stop', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    logger.info(`MCP local stop requested for '${serverName}'`);
    return reply.send(await mcpProcessManager.stop(serverName));
  });

  fastify.post('/v0/management/mcp-servers/:serverName/restart', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    logger.info(`MCP local restart requested for '${serverName}'`);
    const servers = await configService.getRepository().getAllMcpServers();
    const server = servers[serverName];
    if (!server) return reply.code(404).send({ error: `MCP server '${serverName}' not found` });
    if (server.mode !== 'local_http')
      return reply.code(400).send({ error: 'MCP server is not local_http' });
    return reply.send(
      await mcpProcessManager.restart(serverName, server, async () => {
        const currentServers = await configService.getRepository().getAllMcpServers();
        return currentServers[serverName];
      })
    );
  });

  fastify.get('/v0/management/mcp-servers/:serverName/process-logs', async (request, reply) => {
    const { serverName } = request.params as { serverName: string };
    logger.info(`MCP local process logs requested for '${serverName}'`);
    return reply.send({ data: mcpProcessManager.getLogs(serverName) });
  });

  // ─── MCP Server Enabled ──────────────────────────────────────────

  fastify.get('/v0/management/config/mcp-enabled', async (_request, reply) => {
    try {
      const enabled = await configService.getSetting<boolean>('mcpEnabled', true);
      return reply.send({ enabled });
    } catch (e: any) {
      logger.error('Failed to read mcp-enabled setting', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  fastify.patch('/v0/management/config/mcp-enabled', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Object body is required' });
    }
    if (typeof body.enabled !== 'boolean') {
      return reply.code(400).send({ error: 'enabled must be a boolean' });
    }

    try {
      await configService.setSetting('mcpEnabled', body.enabled);
      logger.debug(`MCP server ${body.enabled ? 'enabled' : 'disabled'} via API`);
      return reply.send({ enabled: body.enabled });
    } catch (e: any) {
      logger.error('Failed to update mcp-enabled setting', e);
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // ─── Quota Checker Types ──────────────────────────────────────────

  fastify.get('/v0/management/quota-checker-types', async (_request, reply) => {
    const defs = getCheckerDefinitions();
    return reply.send({
      types: defs.map((d) => ({ type: d.type, displayName: d.displayName })),
      count: defs.length,
    });
  });
}
