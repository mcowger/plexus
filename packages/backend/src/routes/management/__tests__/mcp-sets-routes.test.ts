import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import Fastify, { type FastifyInstance } from 'fastify';

import type { McpServerConfig, McpServerSetConfig } from '../../../config';
import { ConfigRepository } from '../../../db/config-repository';
import { ConfigService } from '../../../services/configuration/config-service';
import * as mcpSets from '../../../services/mcp-sets';

const state = (() => {
  const servers = new Map<string, McpServerConfig>();
  const sets = new Map<string, McpServerSetConfig>();
  return {
    servers,
    sets,
    reset() {
      servers.clear();
      sets.clear();
    },
  };
})();

const closeCalls: string[] = [];
const events: string[] = [];

const remote = { upstream_url: 'https://upstream.example.test/mcp', enabled: true };

const fakeConfigService = {
  getRepository: () => ({
    getAllMcpServers: async () => Object.fromEntries(state.servers.entries()),
    getMcpServerDetail: (name: string) => new ConfigRepository().getMcpServerDetail(name),
    getAllMcpServerSets: async () => Object.fromEntries(state.sets.entries()),
  }),
  saveMcpServer: async (name: string, server: McpServerConfig) => {
    state.servers.set(name, server);
  },
  saveMcpServerSet: async (name: string, set: McpServerSetConfig) => {
    state.sets.set(name, set);
  },
  deleteMcpServerSet: async (name: string) => {
    state.sets.delete(name);
  },
  flush: async () => {
    events.push('flush');
  },
};

import { registerConfigRoutes } from '../config';

describe('management MCP set and server routes', () => {
  let fastify: FastifyInstance;

  beforeEach(async () => {
    state.reset();
    spyOn(ConfigService, 'getInstance').mockImplementation(
      () => fakeConfigService as unknown as ConfigService
    );
    closeCalls.length = 0;
    spyOn(mcpSets, 'closeMcpSetSessions').mockImplementation(async (name: string) => {
      closeCalls.push(name);
      events.push('close');
    });
    state.servers.set('alpha', remote);
    state.servers.set('beta', remote);
    state.servers.set('gamma', remote);

    fastify = Fastify();
    await registerConfigRoutes(fastify);
    await fastify.ready();
  });

  afterEach(async () => {
    await fastify.close();
  });

  it('returns the same detail fields across modes and reveals credentials only on request', async () => {
    const repo = new ConfigRepository();
    const url = '/v0/management/mcp-servers/detail-test';
    const oauth = { client: 'saved-client', scopes: ['read'] };
    try {
      await repo.saveMcpServer('detail-test', { ...remote, oauth });
      const upstream = (await fastify.inject(url)).json();
      expect(upstream).toMatchObject({
        name: 'detail-test',
        mode: 'remote_http',
        ...remote,
        oauth,
        upstream_oauth: oauth,
        upstream_oauth_revision: expect.any(String),
        created_at: expect.any(Number),
        updated_at: expect.any(Number),
        launcher: null,
        package_name: null,
        args: null,
        env: null,
        port: null,
        path: null,
        startup_timeout_ms: null,
        headers: null,
      });
      const headers = { 'X-Custom': 'private' };
      const env = { TOKEN: 'private' };
      await repo.saveMcpServer('detail-test', {
        enabled: true,
        mode: 'local_http',
        launcher: 'bunx',
        package: 'example',
        args: ['serve'],
        port: 8888,
        path: '/mcp',
        startup_timeout_ms: 30000,
        headers,
        env,
      });
      const local = (await fastify.inject(url)).json();
      expect(Object.keys(local).sort()).toEqual(Object.keys(upstream).sort());
      expect(local).toMatchObject({
        mode: 'local_http',
        package: 'example',
        package_name: 'example',
        args: ['serve'],
        upstream_url: 'http://127.0.0.1:8888/mcp',
        upstream_oauth: null,
        oauth: null,
        headers: { 'X-Custom': '[REDACTED]' },
        env: { TOKEN: '[REDACTED]' },
      });
      expect((await fastify.inject(`${url}?show_secrets=true`)).json()).toMatchObject({
        headers,
        env,
      });
    } finally {
      await repo.deleteMcpServer('detail-test');
    }
    expect((await fastify.inject(url)).statusCode).toBe(404);
  });

  const putSet = (name: string, body: object) =>
    fastify.inject({ method: 'PUT', url: `/v0/management/mcp-sets/${name}`, payload: body });

  describe('PUT /v0/management/mcp-sets/:name', () => {
    it('saves a valid set and closes its live sessions', async () => {
      const res = await putSet('home', {
        enabled: true,
        members: [
          { server: 'alpha', prefix: 'a' },
          { server: 'beta', tools: ['search'] },
        ],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ success: true, name: 'home' });
      expect(state.sets.get('home')?.members).toEqual([
        { server: 'alpha', prefix: 'a' },
        { server: 'beta', tools: ['search'] },
      ]);
      expect(closeCalls).toContain('home');
    });

    it('rejects an empty member list with 400', async () => {
      const res = await putSet('home', { enabled: true, members: [] });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'Validation failed' });
      expect(state.sets.size).toBe(0);
    });

    it('rejects a duplicate member server with 400', async () => {
      const res = await putSet('home', {
        enabled: true,
        members: [{ server: 'alpha' }, { server: 'alpha', prefix: 'other' }],
      });

      expect(res.statusCode).toBe(400);
      expect(state.sets.size).toBe(0);
    });

    it('rejects conflicting prefixes with 400', async () => {
      const res = await putSet('home', {
        enabled: true,
        members: [
          { server: 'alpha', prefix: 'home' },
          { server: 'beta', prefix: 'home_assistant' },
        ],
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'Validation failed' });
      expect(state.sets.size).toBe(0);
    });

    it('rejects an unknown member server with 400', async () => {
      const res = await putSet('home', { enabled: true, members: [{ server: 'ghost' }] });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Unknown MCP server(s): ghost' });
      expect(state.sets.size).toBe(0);
      expect(closeCalls).toEqual([]);
    });

    it('rejects a set name equal to an existing server name with 409', async () => {
      const res = await putSet('alpha', { enabled: true, members: [{ server: 'beta' }] });

      expect(res.statusCode).toBe(409);
      expect(state.sets.size).toBe(0);
    });

    it('rejects the reserved name plexus with 400', async () => {
      const res = await putSet('plexus', { enabled: true, members: [{ server: 'alpha' }] });

      expect(res.statusCode).toBe(400);
      expect(state.sets.size).toBe(0);
    });
  });

  describe('DELETE /v0/management/mcp-sets/:name', () => {
    it('deletes the set, keeps its member servers, and closes its sessions', async () => {
      state.sets.set('home', { enabled: true, members: [{ server: 'alpha' }] });

      const res = await fastify.inject({ method: 'DELETE', url: '/v0/management/mcp-sets/home' });

      expect(res.statusCode).toBe(200);
      expect(state.sets.has('home')).toBe(false);
      expect(state.servers.has('alpha')).toBe(true);
      expect(closeCalls).toContain('home');
    });

    it('returns 404 for an unknown set without closing sessions', async () => {
      const res = await fastify.inject({ method: 'DELETE', url: '/v0/management/mcp-sets/nope' });

      expect(res.statusCode).toBe(404);
      expect(closeCalls).toEqual([]);
    });
  });

  describe('overwrite and membership guards', () => {
    beforeEach(() => {
      state.sets.set('home', { enabled: true, members: [{ server: 'alpha' }] });
    });

    it('refuses to create a set over an existing one, but still allows a plain update', async () => {
      const body = { enabled: true, members: [{ server: 'beta' }] };

      const created = await fastify.inject({
        method: 'PUT',
        url: '/v0/management/mcp-sets/home?create=true',
        payload: body,
      });
      expect(created.statusCode).toBe(409);
      expect(state.sets.get('home')?.members[0]?.server).toBe('alpha');

      const updated = await putSet('home', body);
      expect(updated.statusCode).toBe(200);
      expect(state.sets.get('home')?.members[0]?.server).toBe('beta');
    });

    it('flushes the config cache before closing sessions on save and delete', async () => {
      events.length = 0;
      await putSet('home', { enabled: true, members: [{ server: 'beta' }] });
      await fastify.inject({ method: 'DELETE', url: '/v0/management/mcp-sets/home' });

      expect(events).toEqual(['flush', 'close', 'flush', 'close']);
    });

    it('refuses to delete a server that is a member of a set', async () => {
      const res = await fastify.inject({
        method: 'DELETE',
        url: '/v0/management/mcp-servers/alpha',
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain('home');
      expect(state.servers.has('alpha')).toBe(true);
    });
  });

  describe('server name collisions with sets', () => {
    beforeEach(() => {
      state.sets.set('home', { enabled: true, members: [{ server: 'alpha' }] });
    });

    it('PUT /mcp-servers/:name rejects a name equal to an existing set with 409', async () => {
      const res = await fastify.inject({
        method: 'PUT',
        url: '/v0/management/mcp-servers/home',
        payload: remote,
      });

      expect(res.statusCode).toBe(409);
      expect(state.servers.get('home')).toBeUndefined();
    });

    it('PATCH /mcp-servers/:name rejects a name equal to an existing set with 409', async () => {
      const res = await fastify.inject({
        method: 'PATCH',
        url: '/v0/management/mcp-servers/home',
        payload: { enabled: false },
      });

      expect(res.statusCode).toBe(409);
    });

    it('PATCH /mcp-servers/:name on a real server still succeeds', async () => {
      const res = await fastify.inject({
        method: 'PATCH',
        url: '/v0/management/mcp-servers/alpha',
        payload: { enabled: false },
      });

      expect(res.statusCode).toBe(200);
      expect(state.servers.get('alpha')?.enabled).toBe(false);
    });

    it('rejects the reserved server name plexus with 400', async () => {
      const res = await fastify.inject({
        method: 'PUT',
        url: '/v0/management/mcp-servers/plexus',
        payload: remote,
      });

      expect(res.statusCode).toBe(400);
    });
  });
});
