import { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { PricingSchema } from '../../config';
import { configSettingsStore, readAgyProxySettings } from '../../services/agy-proxy';
import { parseClientRange } from '../../services/agy-proxy/relay';
import {
  AGY_SETTING_KEYS,
  type AgyProxyServiceApi,
  type AgyProxySettings,
  type AgySettingsStore,
} from '../../services/agy-proxy/types';
import { logger } from '../../utils/logger';

const MAX_ALLOWED_CLIENTS = 64;
const MAX_PRICING_RULES = 64;

const clientRangeSchema = z
  .string()
  .trim()
  .refine((value) => parseClientRange(value) !== null, 'Expected an IP address or CIDR range')
  .refine((value) => parseClientRange(value)?.prefix !== 0, 'A /0 range would allow every client');

const pricingRuleSchema = z.strictObject({
  pattern: z
    .string()
    .min(1)
    .refine((value) => {
      try {
        new RegExp(value);
        return true;
      } catch {
        return false;
      }
    }, 'Expected a valid regular expression'),
  pricing: PricingSchema,
});

const patchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  host: z.string().trim().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  passthroughEnabled: z.boolean().optional(),
  passthroughAllowedClients: z.array(clientRangeSchema).max(MAX_ALLOWED_CLIENTS).optional(),
  pricing: z.array(pricingRuleSchema).max(MAX_PRICING_RULES).optional(),
});

interface AgyProxyStatus {
  settings: AgyProxySettings;
  running: boolean;
  ca: { fingerprintSha256: string; createdAt: string; expiresAt: string } | null;
}

type UpdateResult =
  { ok: true; status: AgyProxyStatus } | { ok: false; httpStatus: number; error: string };

/** Bind failures that come from the address the user asked for. */
const USER_ADDRESS_ERROR_CODES: Record<string, true> = {
  EADDRNOTAVAIL: true,
  EACCES: true,
  ENOTFOUND: true,
};

/** Finds the first string `code` on the error or its causes (e.g. EADDRINUSE). */
function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if ('code' in current && typeof current.code === 'string') return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

/** Maps a failed start to a status: in-use is a conflict, bad address is user input, anything else is ours. */
function startFailureStatus(error: unknown): number {
  const code = errorCode(error);
  if (code === 'EADDRINUSE') return 409;
  if (code !== undefined && Object.hasOwn(USER_ADDRESS_ERROR_CODES, code)) return 400;
  return 500;
}

function settingEntries(settings: AgyProxySettings): [string, unknown][] {
  return [
    [AGY_SETTING_KEYS.enabled, settings.enabled],
    [AGY_SETTING_KEYS.host, settings.host],
    [AGY_SETTING_KEYS.port, settings.port],
    [AGY_SETTING_KEYS.passthroughEnabled, settings.passthroughEnabled],
    [AGY_SETTING_KEYS.passthroughAllowedClients, settings.passthroughAllowedClients],
    [AGY_SETTING_KEYS.pricing, settings.pricing],
  ];
}

/**
 * Writes each key in turn. The settings store has no batch write, so a
 * failure can leave some keys written; callers restore with `restoreSettings`.
 */
async function writeSettings(store: AgySettingsStore, settings: AgyProxySettings): Promise<void> {
  for (const [key, value] of settingEntries(settings)) {
    await store.set(key, value);
  }
}

/** Best effort: writes every key back to `settings`, logging any write that still fails. */
async function restoreSettings(store: AgySettingsStore, settings: AgyProxySettings): Promise<void> {
  for (const [key, value] of settingEntries(settings)) {
    await store.set(key, value).catch((error: unknown) => {
      logger.error(`[AGY-PROXY] Failed to restore setting ${key}`, error);
    });
  }
}

/**
 * Brings the running service in line with `next`. Starts or stops it as needed,
 * and restarts it when the bind address changes. Pass-through changes apply in place.
 */
async function applySettings(
  service: AgyProxyServiceApi,
  previous: AgyProxySettings,
  next: AgyProxySettings
): Promise<void> {
  if (!next.enabled) {
    if (service.isRunning()) await service.stop();
    return;
  }
  const unchanged = previous.enabled && previous.host === next.host && previous.port === next.port;
  if (unchanged && service.isRunning()) {
    service.configure(next);
    return;
  }
  if (service.isRunning()) await service.stop();
  await service.start(next);
}

/**
 * Admin routes for the agy (Antigravity) watch-only proxy. See docs/AGY.md.
 * `getService` is resolved per request; `store` holds settings and CA state.
 */
export async function registerAgyProxyRoutes(
  fastify: FastifyInstance,
  getService: () => AgyProxyServiceApi,
  store: AgySettingsStore = configSettingsStore
) {
  // PATCHes run one at a time so each persist/apply/rollback sees the settings
  // the previous one left behind.
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  }

  async function buildStatus(service: AgyProxyServiceApi): Promise<AgyProxyStatus> {
    const settings = await readAgyProxySettings(store);
    const hasCa = Boolean(await store.get<string>(AGY_SETTING_KEYS.caCertPem, ''));
    return {
      settings,
      running: service.isRunning(),
      ca: hasCa ? await service.getCaInfo() : null,
    };
  }

  /** Persist the new settings, apply them, and roll back both if the apply fails. */
  async function updateSettings(
    service: AgyProxyServiceApi,
    patch: z.infer<typeof patchSchema>
  ): Promise<UpdateResult> {
    const previous = await readAgyProxySettings(store);
    const next: AgyProxySettings = {
      enabled: patch.enabled ?? previous.enabled,
      host: patch.host ?? previous.host,
      port: patch.port ?? previous.port,
      passthroughEnabled: patch.passthroughEnabled ?? previous.passthroughEnabled,
      passthroughAllowedClients:
        patch.passthroughAllowedClients ?? previous.passthroughAllowedClients,
      pricing: patch.pricing ?? previous.pricing,
    };

    if (next.passthroughEnabled && next.passthroughAllowedClients.length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Pass-through needs at least one allowed client IP or CIDR range',
      };
    }

    try {
      await writeSettings(store, next);
    } catch (error) {
      logger.error('[AGY-PROXY] Failed to persist proxy settings', error);
      await restoreSettings(store, previous);
      return {
        ok: false,
        httpStatus: 500,
        error: 'Failed to save Antigravity proxy settings',
      };
    }

    const wasRunning = service.isRunning();
    try {
      await applySettings(service, previous, next);
    } catch (error) {
      logger.error('[AGY-PROXY] Failed to apply proxy settings', error);
      await restoreSettings(store, previous);
      // Put back the previous listener so a rejected change leaves the proxy as it was.
      if (wasRunning && !service.isRunning() && previous.enabled) {
        await service.start(previous).catch((restoreError: unknown) => {
          logger.error('[AGY-PROXY] Failed to restore previous proxy settings', restoreError);
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        httpStatus: startFailureStatus(error),
        error: `Failed to start Antigravity proxy: ${message}`,
      };
    }

    logger.info('[AGY-PROXY] Settings updated via management API');
    return { ok: true, status: await buildStatus(service) };
  }

  fastify.get('/v0/management/agy-proxy', async (_request, reply) => {
    return reply.send(await buildStatus(getService()));
  });

  fastify.patch('/v0/management/agy-proxy', async (request, reply) => {
    const parsed = patchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', details: parsed.error.issues });
    }

    const service = getService();
    const result = await serialized(() => updateSettings(service, parsed.data));
    if (!result.ok) {
      return reply.code(result.httpStatus).send({ error: result.error });
    }
    return reply.send(result.status);
  });

  fastify.get('/v0/management/agy-proxy/ca.pem', async (_request, reply) => {
    const hasCa = Boolean(await store.get<string>(AGY_SETTING_KEYS.caCertPem, ''));
    if (!hasCa) {
      return reply.code(404).send({
        error: 'No CA exists yet. Enable the Antigravity proxy to generate one.',
      });
    }
    const pem = await getService().getCaCertPem();
    return reply
      .header('Content-Type', 'application/x-pem-file')
      .header('Content-Disposition', 'attachment; filename="plexus-ca.pem"')
      .send(pem);
  });

  fastify.post('/v0/management/agy-proxy/ca/rotate', async (_request, reply) => {
    const ca = await getService().rotateCa();
    logger.info('[AGY-PROXY] CA rotated via management API');
    return reply.send(ca);
  });
}
