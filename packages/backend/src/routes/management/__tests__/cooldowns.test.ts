import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import Fastify, { type FastifyInstance } from 'fastify';

import { CooldownManager } from '../../../services/runtime/cooldown-manager';
import { registerCooldownRoutes } from '../cooldowns';

describe('DELETE /v0/management/cooldowns', () => {
  let fastify: FastifyInstance;
  let clearCooldown: ReturnType<typeof spyOn<CooldownManager, 'clearCooldown'>>;

  beforeEach(async () => {
    CooldownManager.resetForTesting();
    clearCooldown = spyOn(CooldownManager.getInstance(), 'clearCooldown').mockResolvedValue(
      undefined
    );
    fastify = Fastify();
    fastify.addHook('onRequest', async (request) => {
      request.principal = { role: 'admin' };
    });
    await registerCooldownRoutes(fastify);
  });

  afterEach(async () => {
    await fastify.close();
    CooldownManager.resetForTesting();
  });

  test('clears cooldown for a provider slug containing slashes and a model query param', async () => {
    const res = await fastify.inject({
      method: 'DELETE',
      url: '/v0/management/cooldowns/org/provider?model=foo',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(clearCooldown).toHaveBeenCalledTimes(1);
    expect(clearCooldown).toHaveBeenCalledWith('org/provider', 'foo');
  });

  test('clears cooldown for a single-segment provider without model', async () => {
    const res = await fastify.inject({
      method: 'DELETE',
      url: '/v0/management/cooldowns/openrouter',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(clearCooldown).toHaveBeenCalledTimes(1);
    expect(clearCooldown).toHaveBeenCalledWith('openrouter', undefined);
  });

  test('clears all cooldowns when no provider segment is given', async () => {
    const res = await fastify.inject({
      method: 'DELETE',
      url: '/v0/management/cooldowns',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(clearCooldown).toHaveBeenCalledTimes(1);
    expect(clearCooldown).toHaveBeenCalledWith();
  });

  test('rejects trailing slash with empty provider instead of clearing all cooldowns', async () => {
    const res = await fastify.inject({
      method: 'DELETE',
      url: '/v0/management/cooldowns/',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: { message: 'Provider is required', type: 'validation_error', code: 400 },
    });
    expect(clearCooldown).not.toHaveBeenCalled();
  });
});
