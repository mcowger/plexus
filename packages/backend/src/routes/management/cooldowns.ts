import { FastifyInstance } from 'fastify';

import { CooldownManager } from '../../services/runtime/cooldown-manager';
import { logger } from '../../utils/logger';
import { requireAdmin } from './_principal';

export async function registerCooldownRoutes(fastify: FastifyInstance) {
  // Read-only view is available to both admin and limited users; cooldown data
  // is provider-level (not per-key) but useful for debugging request failures.
  fastify.get('/v0/management/cooldowns', (request, reply) => {
    const cooldowns = CooldownManager.getInstance().getCooldowns();
    return reply.send(cooldowns);
  });

  // Clearing cooldowns (all or per-provider) is admin-only. The router uses
  // cooldowns to steer away from providers with real failure signals (rate
  // limits, outages, quota exhaustion), so forcing a retry has system-wide
  // blast radius and is not a safe self-service action for a key holder.
  fastify.delete('/v0/management/cooldowns', { preHandler: requireAdmin }, (_request, reply) => {
    void CooldownManager.getInstance().clearCooldown();
    logger.info('[AUDIT] admin cleared all cooldowns');
    return reply.send({ success: true });
  });

  // Using wildcard to support provider slugs containing '/' (e.g. "org/provider")
  fastify.delete('/v0/management/cooldowns/*', { preHandler: requireAdmin }, (request, reply) => {
    const provider = (request.params as { '*': string })['*'];
    if (!provider) {
      return reply.code(400).send({
        error: { message: 'Provider is required', type: 'validation_error', code: 400 },
      });
    }
    const query = request.query as { model?: string };
    const model = query.model;

    logger.info(
      `[AUDIT] admin cleared cooldown for provider='${provider}' model='${model ?? '*'}'`
    );

    void CooldownManager.getInstance().clearCooldown(provider, model);
    return reply.send({ success: true });
  });
}
