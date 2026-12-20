import { beforeEach, describe, expect, it, spyOn, test } from 'bun:test';

import { asFetch, registerSpy } from '../../../../test/test-utils';
import { setConfigForTesting } from '../../../config';
import { mcpProcessManager } from '../../mcp-local/mcp-process-manager';
import * as upstreamOAuth from '../../mcp-upstream-oauth/oauth';
import {
  clampNonPositiveToolsListTtl,
  extractJsonRpcMethod,
  extractJsonRpcMethods,
  filterClientAuthHeaders,
  filterHopByHopHeaders,
  getEffectiveUpstreamUrl,
  getMcpServerConfig,
  injectMcpKeyAuth,
  mergeUpstreamHeaders,
  proxyMcpRequest,
  redactSensitiveHeaders,
  requestsToolsList,
  sanitizeToolsListTtlStream,
  selectMcpKeyRoundRobin,
  validateServerName,
} from '../mcp-proxy-service';

describe('MCP Proxy Service', () => {
  describe('validateServerName', () => {
    test('should accept valid slug names', () => {
      expect(validateServerName('test')).toBe(true);
      expect(validateServerName('test-server')).toBe(true);
      expect(validateServerName('test_server')).toBe(true); // underscores are allowed
      expect(validateServerName('test123')).toBe(true);
    });

    test('should reject names starting with hyphen', () => {
      expect(validateServerName('-test')).toBe(false);
      expect(validateServerName('_test')).toBe(false); // can't start with underscore (requires [a-z0-9] first)
    });

    test('should reject names that are too short', () => {
      expect(validateServerName('a')).toBe(false); // needs at least 2 chars (1 + 1-62 = 2-63 total)
      expect(validateServerName('')).toBe(false);
    });

    test('should reject names with uppercase letters', () => {
      expect(validateServerName('Test')).toBe(false);
      expect(validateServerName('TEST')).toBe(false);
      expect(validateServerName('Test-Server')).toBe(false);
    });

    test('should reject names with special characters', () => {
      expect(validateServerName('test@server')).toBe(false);
      expect(validateServerName('test.server')).toBe(false);
      expect(validateServerName('test server')).toBe(false);
    });
  });

  describe('filterHopByHopHeaders', () => {
    test('should filter out hop-by-hop headers', () => {
      const headers = {
        'content-type': 'application/json',
        connection: 'keep-alive',
        'transfer-encoding': 'chunked',
        upgrade: 'http/2',
        'x-custom-header': 'value',
      };

      const filtered = filterHopByHopHeaders(headers);

      expect(filtered['content-type']).toBe('application/json');
      expect(filtered['x-custom-header']).toBe('value');
      expect(filtered['connection']).toBeUndefined();
      expect(filtered['transfer-encoding']).toBeUndefined();
      expect(filtered['upgrade']).toBeUndefined();
    });

    test('should handle case-insensitive header names', () => {
      const headers = {
        'Content-Type': 'application/json',
        Connection: 'keep-alive',
        'MCP-Protocol-Version': '2025-03-26',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'github_search_code',
        'Mcp-Param-owner': 'octocat',
      };

      const filtered = filterHopByHopHeaders(headers);

      expect(filtered['Content-Type']).toBe('application/json');
      expect(filtered['MCP-Protocol-Version']).toBe('2025-03-26');
      expect(filtered['Mcp-Method']).toBe('tools/call');
      expect(filtered['Mcp-Name']).toBe('github_search_code');
      expect(filtered['Mcp-Param-owner']).toBe('octocat');
      expect(filtered['connection']).toBeUndefined();
    });

    test('should handle array values', () => {
      const headers = {
        'x-array-header': ['value1', 'value2'],
        accept: ['application/json', 'text/event-stream'],
        cookie: ['a=1', 'b=2'],
        'x-string-header': 'singlevalue',
      };

      const filtered = filterHopByHopHeaders(headers);

      expect(filtered['x-array-header']).toBe('value1, value2');
      expect(filtered.accept).toBe('application/json, text/event-stream');
      expect(filtered.cookie).toBe('a=1; b=2');
      expect(filtered['x-string-header']).toBe('singlevalue');
    });

    test('should handle undefined and null values', () => {
      const headers = {
        'x-defined': 'value',
        'x-undefined': undefined,
        'x-null': null as any,
      };

      const filtered = filterHopByHopHeaders(headers);

      expect(filtered['x-defined']).toBe('value');
      expect(filtered['x-undefined']).toBeUndefined();
      expect(filtered['x-null']).toBeUndefined();
    });
  });

  describe('filterClientAuthHeaders', () => {
    test('should filter out authorization headers', () => {
      const headers = {
        'content-type': 'application/json',
        authorization: 'Bearer token123',
        'x-api-key': 'secret-key',
        'x-custom-header': 'value',
      };

      const filtered = filterClientAuthHeaders(headers);

      expect(filtered['content-type']).toBe('application/json');
      expect(filtered['x-custom-header']).toBe('value');
      expect(filtered['authorization']).toBeUndefined();
      expect(filtered['x-api-key']).toBeUndefined();
    });

    test('should handle case-insensitive header names', () => {
      const headers = {
        Authorization: 'Bearer token',
        'X-Api-Key': 'secret',
      };

      const filtered = filterClientAuthHeaders(headers);

      expect(filtered['Authorization']).toBeUndefined();
      expect(filtered['X-Api-Key']).toBeUndefined();
    });
  });

  describe('mergeUpstreamHeaders', () => {
    test('should merge client headers with static headers', () => {
      const clientHeaders = {
        accept: 'application/json',
        'x-client-header': 'client-value',
      };

      const staticHeaders = {
        'x-static-header': 'static-value',
        authorization: 'Bearer upstream-token',
      };

      const merged = mergeUpstreamHeaders(clientHeaders, staticHeaders);

      expect(merged['accept']).toBe('application/json');
      expect(merged['x-client-header']).toBe('client-value');
      expect(merged['x-static-header']).toBe('static-value');
      expect(merged['authorization']).toBe('Bearer upstream-token');
    });

    test('should prioritize static headers over client headers', () => {
      const clientHeaders = {
        'x-custom': 'client',
      };

      const staticHeaders = {
        'x-custom': 'static',
      };

      const merged = mergeUpstreamHeaders(clientHeaders, staticHeaders);

      expect(merged['x-custom']).toBe('static');
    });

    test('should handle undefined static headers', () => {
      const clientHeaders = {
        'x-custom': 'value',
      };

      const merged = mergeUpstreamHeaders(clientHeaders);

      expect(merged['x-custom']).toBe('value');
    });
  });

  describe('MCP key authentication', () => {
    test('rotates keys round robin per server', () => {
      const keys = [
        { id: 101, key: 'first' },
        { id: 102, key: 'second' },
      ];

      expect(selectMcpKeyRoundRobin(99, keys)?.key).toBe('first');
      expect(selectMcpKeyRoundRobin(99, keys)?.key).toBe('second');
      expect(selectMcpKeyRoundRobin(99, keys)?.key).toBe('first');
    });

    test('injects the selected key using the configured auth header', () => {
      expect(
        injectMcpKeyAuth({ 'X-Api-Key': 'old', accept: 'application/json' }, 'x-api-key', 'new')
      ).toEqual({
        accept: 'application/json',
        'x-api-key': 'new',
      });
    });
  });

  describe('redactSensitiveHeaders', () => {
    test('should redact sensitive headers', () => {
      const headers = {
        'content-type': 'application/json',
        authorization: 'Bearer secret',
        cookie: 'session=abc123',
        'x-api-key': 'secret-key',
      };

      const redacted = redactSensitiveHeaders(headers);

      expect(redacted['content-type']).toBe('application/json');
      expect(redacted['authorization']).toBe('[REDACTED]');
      expect(redacted['cookie']).toBe('[REDACTED]');
      expect(redacted['x-api-key']).toBe('[REDACTED]');
    });
  });

  describe('extractJsonRpcMethod', () => {
    test('should extract method from JSON-RPC body', () => {
      const body = {
        jsonrpc: '2.0',
        method: 'tools/list',
        params: {},
        id: 1,
      };

      expect(extractJsonRpcMethod(body)).toBe('tools/list');
    });

    test('should return null for invalid body', () => {
      expect(extractJsonRpcMethod(null)).toBeNull();
      expect(extractJsonRpcMethod(undefined)).toBeNull();
      expect(extractJsonRpcMethod('string')).toBeNull();
      expect(extractJsonRpcMethod({})).toBeNull();
      expect(extractJsonRpcMethod({ jsonrpc: '2.0' })).toBeNull();
    });

    test('should handle nested objects', () => {
      const body = {
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
        },
      };

      expect(extractJsonRpcMethod(body)).toBe('initialize');
    });

    test('should inspect every request in a JSON-RPC batch', () => {
      const body = [
        { jsonrpc: '2.0', method: 'tools/list', id: 1 },
        { jsonrpc: '2.0', method: 'tools/call', id: 2 },
      ];

      expect(extractJsonRpcMethods(body)).toEqual(['tools/list', 'tools/call']);
      expect(extractJsonRpcMethod(body)).toBe('tools/list');
    });
  });

  describe('getMcpServerConfig', () => {
    beforeEach(() => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [429, 500, 502, 503, 504],
          retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
        },
        quotas: [],
        mcpServers: {
          'test-server': {
            upstream_url: 'http://localhost:3000/mcp',
            enabled: true,
            headers: {
              'x-upstream-header': 'value',
            },
          },
          'disabled-server': {
            upstream_url: 'http://localhost:3001/mcp',
            enabled: false,
          },
          'local-server': {
            mode: 'local_http',
            enabled: true,
            launcher: 'bunx',
            package: '@example/mcp-server',
            args: ['--port', '{{PORT}}'],
            env: { API_KEY: 'test-key' },
            port: 7345,
            path: '/mcp',
          },
        },
      });
    });

    test('should return config for enabled server', () => {
      const config = getMcpServerConfig('test-server');

      expect(config).not.toBeNull();
      expect(config?.mode).not.toBe('local_http');
      if (config?.mode === 'local_http') throw new Error('Expected remote HTTP config');
      expect(config?.upstream_url).toBe('http://localhost:3000/mcp');
      expect(config?.enabled).toBe(true);
      expect(config?.headers).toEqual({ 'x-upstream-header': 'value' });
    });

    test('should return config and effective URL for local HTTP server', () => {
      const config = getMcpServerConfig('local-server');

      expect(config).not.toBeNull();
      expect(config?.mode).toBe('local_http');
      if (config?.mode !== 'local_http') throw new Error('Expected local HTTP config');
      expect(config.launcher).toBe('bunx');
      expect(config.package).toBe('@example/mcp-server');
      expect(config.env).toEqual({ API_KEY: 'test-key' });
      expect(getEffectiveUpstreamUrl(config)).toBe('http://127.0.0.1:7345/mcp');
    });

    test('should return null for disabled server', () => {
      const config = getMcpServerConfig('disabled-server');

      expect(config).toBeNull();
    });

    test('should return null for non-existent server', () => {
      const config = getMcpServerConfig('non-existent');

      expect(config).toBeNull();
    });

    test('should return null when mcpServers is not defined', () => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [429, 500, 502, 503, 504],
          retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
        },
        quotas: [],
      });

      const config = getMcpServerConfig('test-server');

      expect(config).toBeNull();
    });
  });

  describe('upstream response streaming', () => {
    beforeEach(() => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        failover: {
          enabled: false,
          retryableStatusCodes: [429, 500, 502, 503, 504],
          retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
        },
        quotas: [],
        mcpServers: {
          'local-server': {
            mode: 'local_http',
            enabled: true,
            launcher: 'bunx',
            package: '@example/mcp-server',
            port: 7345,
            path: '/mcp',
          },
        },
      });
      registerSpy(mcpProcessManager, 'ensureRunning').mockResolvedValue(undefined);
    });

    test.each([
      ['application/json', 'gzip'],
      ['text/event-stream', 'gzip'],
      ['application/json', 'x-gzip'],
      ['application/json', 'zstd'],
      ['application/json', 'identity, gzip'],
      ['application/json', 'gzip, identity'],
    ])('relays a decompressed %s response encoded as %s', async (contentType, encoding) => {
      const payload = '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}';
      const upstreamBody = contentType === 'text/event-stream' ? `data: ${payload}\n\n` : payload;
      const compressed =
        encoding === 'zstd' ? Bun.zstdCompressSync(upstreamBody) : Bun.gzipSync(upstreamBody);
      const server = Bun.serve({
        port: 0,
        fetch: () =>
          new Response(new Uint8Array(compressed), {
            headers: {
              'content-type': contentType,
              'content-encoding': encoding,
              'content-length': String(compressed.byteLength),
            },
          }),
      });
      try {
        setConfigForTesting({
          providers: {},
          models: {},
          keys: {},
          failover: {
            enabled: false,
            retryableStatusCodes: [429, 500, 502, 503, 504],
            retryableErrors: ['ECONNREFUSED', 'ETIMEDOUT'],
          },
          quotas: [],
          mcpServers: {
            'local-server': {
              mode: 'local_http',
              enabled: true,
              launcher: 'bunx',
              package: '@example/mcp-server',
              port: server.port!,
              path: '/mcp',
            },
          },
        });
        const result = await proxyMcpRequest('local-server', 'GET', {
          'accept-encoding': encoding,
        });
        expect(result.status).toBe(200);
        expect(result.headers['content-encoding']).toBeUndefined();
        expect(result.headers['content-length']).toBeUndefined();
        expect(result.headers['content-type']).toBe(contentType);
        if (contentType === 'text/event-stream') {
          expect(await new Response(result.stream).text()).toBe(upstreamBody);
        } else {
          expect(result.body).toEqual(JSON.parse(payload));
        }
      } finally {
        await server.stop(true);
      }
    });

    test.each(['identity', 'gzip, br', 'gzip, unknown'])(
      'preserves content encoding %s when fetch does not decode it',
      async (encoding) => {
        spyOn(globalThis, 'fetch').mockResolvedValue(
          new Response('data: example\n\n', {
            headers: { 'content-type': 'text/event-stream', 'content-encoding': encoding },
          })
        );
        const result = await proxyMcpRequest('local-server', 'GET', {});
        expect(result.headers['content-encoding']).toBe(encoding);
        expect(await new Response(result.stream).text()).toBe('data: example\n\n');
      }
    );

    test.each(['text/event-stream', 'TEXT/EVENT-STREAM;charset=utf-8'])(
      'returns an SSE response body as a stream for %s',
      async (contentType) => {
        const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
          new Response('data: {"jsonrpc":"2.0"}\n\n', {
            status: 200,
            headers: { 'content-type': contentType },
          })
        );

        const result = await proxyMcpRequest(
          'local-server',
          'POST',
          { accept: 'application/json, text/event-stream' },
          { jsonrpc: '2.0', method: 'tools/list', id: 1 }
        );

        expect(result.stream).toBeDefined();
        expect(result.body).toBeUndefined();
        await expect(new Response(result.stream).text()).resolves.toContain('jsonrpc');
      }
    );

    test('buffers a JSON GET response instead of treating it as SSE', async () => {
      const body = {
        jsonrpc: '2.0',
        id: 1,
        result: {
          tools: [
            {
              name: 'github_search_code',
              inputSchema: {
                type: 'object',
                properties: {
                  owner: { type: 'string', 'x-mcp-header': 'owner' },
                },
              },
            },
          ],
        },
      };
      const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );

      const result = await proxyMcpRequest('local-server', 'GET', {
        accept: 'application/json, text/event-stream',
      });

      expect(result.stream).toBeUndefined();
      expect(result.body).toEqual(body);
    });

    test('clamps a non-positive ttlMs in buffered tools/list JSON responses', async () => {
      const body = {
        jsonrpc: '2.0',
        id: 1,
        result: { ttlMs: 0, cacheScope: 'public', tools: [{ name: 'example_tool' }] },
      };
      const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );

      const result = await proxyMcpRequest(
        'local-server',
        'POST',
        { accept: 'application/json, text/event-stream' },
        { jsonrpc: '2.0', method: 'tools/list', id: 1 }
      );

      expect(result.stream).toBeUndefined();
      expect(result.body).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: { ttlMs: 60000, cacheScope: 'public', tools: [{ name: 'example_tool' }] },
      });
      // The rewritten body no longer matches upstream's content-length, so
      // the forwarded header must be dropped or the response may hang.
      expect(result.headers['content-length']).toBeUndefined();
    });

    test('leaves ttlMs untouched on buffered non-tools/list JSON responses', async () => {
      const body = {
        jsonrpc: '2.0',
        id: 1,
        result: { ttlMs: 0, tools: [{ name: 'example_tool' }] },
      };
      const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );

      const result = await proxyMcpRequest(
        'local-server',
        'POST',
        { accept: 'application/json, text/event-stream' },
        { jsonrpc: '2.0', method: 'tools/call', id: 1 }
      );

      expect(result.body).toEqual(body);
    });

    test('clamps a non-positive ttlMs from tools/list results on SSE streams', async () => {
      const sse =
        'event: message\n' +
        'data: {"jsonrpc":"2.0","id":1,"result":{"ttlMs":0,"cacheScope":"public","tools":[{"name":"example_tool"}]}}\n\n';
      const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      );

      const result = await proxyMcpRequest(
        'local-server',
        'POST',
        { accept: 'application/json, text/event-stream' },
        { jsonrpc: '2.0', method: 'tools/list', id: 1 }
      );

      expect(result.stream).toBeDefined();
      const text = await new Response(result.stream).text();
      const dataLine = text.split('\n').find((line: string) => line.startsWith('data: '));
      const data = JSON.parse(dataLine!.slice(6));
      expect(data.result.ttlMs).toBe(60000);
      expect(data.result.cacheScope).toBe('public');
      expect(data.result.tools).toEqual([{ name: 'example_tool' }]);
    });

    test('passes SSE events through byte-identically for non-tools/list requests', async () => {
      const sse =
        'event: message\n' +
        'data: {"jsonrpc":"2.0","id":1,"result":{"ttlMs":0,"tools":[{"name":"example_tool"}]}}\n\n';
      const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      );

      const result = await proxyMcpRequest(
        'local-server',
        'POST',
        { accept: 'application/json, text/event-stream' },
        { jsonrpc: '2.0', method: 'initialize', id: 1 }
      );

      expect(result.stream).toBeDefined();
      const text = await new Response(result.stream).text();
      expect(text).toBe(sse);
    });
  });

  describe('upstream OAuth', () => {
    const upstreamUrl = 'https://workspace.example/mcp';
    let outgoing: Request | undefined;
    let response: Response;

    beforeEach(() => {
      setConfigForTesting({
        providers: {},
        models: {},
        keys: {},
        failover: { enabled: false, retryableStatusCodes: [], retryableErrors: [] },
        quotas: [],
        mcpServers: { workspace: { upstream_url: upstreamUrl, oauth: {}, enabled: true } },
      });
      outgoing = undefined;
      response = Response.json({ jsonrpc: '2.0', result: {} });
      spyOn(upstreamOAuth, 'getUpstreamMcpAccessToken').mockResolvedValue('upstream-token');
      spyOn(upstreamOAuth, 'markUpstreamMcpTokenRejected').mockResolvedValue(undefined);
      spyOn(globalThis, 'fetch').mockImplementation(
        asFetch(async (url, init) => {
          outgoing = new Request(url, init);
          return response;
        })
      );
    });

    test('replaces downstream credentials without losing transport headers or query parameters', async () => {
      const result = await proxyMcpRequest(
        'workspace',
        'GET',
        {
          Authorization: 'Bearer plexus-token',
          'X-Goog-Api-Key': 'plexus-key',
          'X-Api-Key': 'plexus-key',
          Cookie: 'session=private',
          'MCP-Protocol-Version': '2026-07-28',
          'Last-Event-ID': '42',
        },
        undefined,
        { key: 'plexus-query-key', access_token: 'other-token', cursor: 'next' }
      );

      expect(result.status).toBe(200);
      expect(outgoing?.url).toBe(`${upstreamUrl}?cursor=next`);
      expect(outgoing?.headers.get('authorization')).toBe('Bearer upstream-token');
      expect(outgoing?.headers.has('x-goog-api-key')).toBe(false);
      expect(outgoing?.headers.has('x-api-key')).toBe(false);
      expect(outgoing?.headers.has('cookie')).toBe(false);
      expect(outgoing?.headers.get('mcp-protocol-version')).toBe('2026-07-28');
      expect(outgoing?.headers.get('last-event-id')).toBe('42');
    });

    test('reports a rejected upstream token without challenging the client or replaying a tool call', async () => {
      response = new Response(null, {
        status: 401,
        headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://issuer.example"' },
      });
      const result = await proxyMcpRequest(
        'workspace',
        'POST',
        {},
        {
          jsonrpc: '2.0',
          method: 'tools/call',
          id: 1,
          params: { name: 'send_message' },
        }
      );

      expect(result.status).toBe(502);
      expect(result.headers['www-authenticate']).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('tools/list ttl sanitization', () => {
    test('requestsToolsList detects tools/list in single and batch requests', () => {
      expect(requestsToolsList({ jsonrpc: '2.0', method: 'tools/list', id: 1 })).toBe(true);
      expect(
        requestsToolsList([
          { jsonrpc: '2.0', method: 'initialize', id: 1 },
          { jsonrpc: '2.0', method: 'tools/list', id: 2 },
        ])
      ).toBe(true);
      expect(requestsToolsList({ jsonrpc: '2.0', method: 'tools/call', id: 1 })).toBe(false);
      expect(requestsToolsList(undefined)).toBe(false);
    });

    test('requestsToolsList parses raw string bodies', () => {
      expect(requestsToolsList('{"jsonrpc":"2.0","method":"tools/list","id":1}')).toBe(true);
      expect(requestsToolsList('{"jsonrpc":"2.0","method":"tools/call","id":1}')).toBe(false);
      expect(requestsToolsList('not json')).toBe(false);
    });

    test('clamps a zero ttlMs to one minute on tools/list results', () => {
      const payload = {
        jsonrpc: '2.0',
        id: 1,
        result: { ttlMs: 0, cacheScope: 'public', tools: [] },
      };

      expect(clampNonPositiveToolsListTtl(payload)).toBe(true);
      expect(payload.result).toEqual({ ttlMs: 60000, cacheScope: 'public', tools: [] });
    });

    test('clamps a negative ttlMs to one minute on tools/list results', () => {
      const payload = { jsonrpc: '2.0', id: 1, result: { ttlMs: -1, tools: [] } };

      expect(clampNonPositiveToolsListTtl(payload)).toBe(true);
      expect(payload.result).toEqual({ ttlMs: 60000, tools: [] });
    });

    test('keeps a positive ttlMs on tools/list results', () => {
      const payload = { jsonrpc: '2.0', id: 1, result: { ttlMs: 60000, tools: [] } };

      expect(clampNonPositiveToolsListTtl(payload)).toBe(false);
      expect(payload.result).toEqual({ ttlMs: 60000, tools: [] });
    });

    test('ignores non-tools/list results and malformed payloads', () => {
      const callResult = { jsonrpc: '2.0', id: 1, result: { ttlMs: 0, content: [] } };

      expect(clampNonPositiveToolsListTtl(callResult)).toBe(false);
      expect(callResult.result).toEqual({ ttlMs: 0, content: [] });
      expect(clampNonPositiveToolsListTtl('not an object')).toBe(false);
      expect(clampNonPositiveToolsListTtl(null)).toBe(false);
      expect(clampNonPositiveToolsListTtl(undefined)).toBe(false);
    });

    test('handles JSON-RPC batches', () => {
      const payload = [
        { jsonrpc: '2.0', id: 1, result: { ttlMs: 60000, tools: [] } },
        { jsonrpc: '2.0', id: 2, result: { ttlMs: 0, tools: [] } },
      ];

      expect(clampNonPositiveToolsListTtl(payload)).toBe(true);
      expect(payload[0]!.result).toEqual({ ttlMs: 60000, tools: [] });
      expect(payload[1]!.result).toEqual({ ttlMs: 60000, tools: [] });
    });

    test('sanitizeToolsListTtlStream passes non-JSON events through unchanged', async () => {
      const sse = ': keep-alive comment\nevent: ping\ndata: not json at all\n\n';
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse));
          controller.close();
        },
      });

      const text = await new Response(sanitizeToolsListTtlStream(stream)).text();
      expect(text).toBe(sse);
    });

    test('sanitizeToolsListTtlStream handles events split across chunks', async () => {
      const data = 'data: {"jsonrpc":"2.0","id":1,"result":{"ttlMs":0,"tools":[]}}';
      const encoder = new TextEncoder();
      const first = encoder.encode('event: message\n' + data.slice(0, 20));
      const second = encoder.encode(data.slice(20) + '\n\n');
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(first);
          controller.enqueue(second);
          controller.close();
        },
      });

      const text = await new Response(sanitizeToolsListTtlStream(stream)).text();
      const dataLine = text.split('\n').find((line: string) => line.startsWith('data: '));
      expect(JSON.parse(dataLine!.slice(6)).result).toEqual({ ttlMs: 60000, tools: [] });
    });
  });
});
