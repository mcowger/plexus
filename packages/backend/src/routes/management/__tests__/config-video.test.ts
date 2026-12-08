import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import Fastify, { FastifyInstance } from 'fastify';

import { ConfigService } from '../../../services/configuration/config-service';

const serviceState = (() => {
  const state = {
    video: { pollIntervalSeconds: 10, maxJobMinutes: 60 },
    setSettingsBulk: mock(async (entries: Record<string, unknown>) => {
      if (typeof entries['video.pollIntervalSeconds'] === 'number') {
        state.video.pollIntervalSeconds = entries['video.pollIntervalSeconds'];
      }
      if (typeof entries['video.maxJobMinutes'] === 'number') {
        state.video.maxJobMinutes = entries['video.maxJobMinutes'];
      }
    }),
    getVideoConfig: mock(async () => ({ ...state.video })),
  };
  return state;
})();

beforeEach(() => {
  spyOn(ConfigService, 'getInstance').mockImplementation(
    mock(() => ({
      setSettingsBulk: serviceState.setSettingsBulk,
      getRepository: mock(() => ({
        getVideoConfig: serviceState.getVideoConfig,
      })),
    })) as unknown as () => ConfigService
  );
});

import { registerConfigRoutes } from '../config';

describe('video config routes', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    serviceState.video = { pollIntervalSeconds: 10, maxJobMinutes: 60 };
    serviceState.setSettingsBulk.mockClear();
    serviceState.getVideoConfig.mockClear();

    fastify = Fastify();
    await registerConfigRoutes(fastify);
    await fastify.ready();
  });

  afterEach(async () => {
    await fastify.close();
  });

  it('GET returns the persisted video polling settings', async () => {
    serviceState.video = { pollIntervalSeconds: 30, maxJobMinutes: 120 };

    const res = await fastify.inject({ method: 'GET', url: '/v0/management/config/video' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ pollIntervalSeconds: 30, maxJobMinutes: 120 });
  });

  it('PATCH persists both fields atomically and returns the updated config', async () => {
    const res = await fastify.inject({
      method: 'PATCH',
      url: '/v0/management/config/video',
      payload: { pollIntervalSeconds: 15, maxJobMinutes: 90 },
    });

    expect(res.statusCode).toBe(200);
    expect(serviceState.setSettingsBulk).toHaveBeenCalledWith({
      'video.pollIntervalSeconds': 15,
      'video.maxJobMinutes': 90,
    });
    expect(res.json()).toEqual({ pollIntervalSeconds: 15, maxJobMinutes: 90 });
  });

  it('PATCH with a single field only writes that field', async () => {
    const res = await fastify.inject({
      method: 'PATCH',
      url: '/v0/management/config/video',
      payload: { maxJobMinutes: 45 },
    });

    expect(res.statusCode).toBe(200);
    expect(serviceState.setSettingsBulk).toHaveBeenCalledWith({ 'video.maxJobMinutes': 45 });
  });

  it('PATCH rejects pollIntervalSeconds below the minimum without writing', async () => {
    const res = await fastify.inject({
      method: 'PATCH',
      url: '/v0/management/config/video',
      payload: { pollIntervalSeconds: 1 },
    });

    expect(res.statusCode).toBe(400);
    expect(serviceState.setSettingsBulk).not.toHaveBeenCalled();
  });

  it('PATCH rejects maxJobMinutes above the maximum without writing', async () => {
    const res = await fastify.inject({
      method: 'PATCH',
      url: '/v0/management/config/video',
      payload: { maxJobMinutes: 1441 },
    });

    expect(res.statusCode).toBe(400);
    expect(serviceState.setSettingsBulk).not.toHaveBeenCalled();
  });

  it('PATCH rejects a non-object body', async () => {
    const res = await fastify.inject({
      method: 'PATCH',
      url: '/v0/management/config/video',
      headers: { 'content-type': 'application/json' },
      payload: '[1,2]',
    });

    expect(res.statusCode).toBe(400);
    expect(serviceState.setSettingsBulk).not.toHaveBeenCalled();
  });
});
