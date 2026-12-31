import { describe, expect, it } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  buildRequest,
  discoverOperations,
  formatOutput,
  isRisky,
  type Json,
  type Operation,
  parseArgs,
  resolveOperation,
  run,
} from '../cli';
import { plexusCliSkill } from '../skill';

const document = {
  paths: {
    '/v0/management/keys/{id}': {
      delete: {
        operationId: 'deleteKey',
        parameters: [{ name: 'id', in: 'path', required: true }],
      },
      get: { operationId: 'getKey', tags: ['Keys'] },
    },
    '/v0/system/logs/stream': {
      get: {
        operationId: 'streamLogs',
        responses: { 200: { content: { 'text/event-stream': {} } } },
      },
    },
    '/v1/models': { get: { operationId: 'listModels' } },
  },
};

describe('dynamic OpenAPI routing', () => {
  it('limits discovery to supported non-stream operations', () => {
    expect(discoverOperations(document).map((operation) => operation.id)).toEqual([
      'deleteKey',
      'getKey',
    ]);
  });

  it('builds encoded path and query parameters', () => {
    const operation: Operation = {
      id: 'get',
      method: 'get',
      path: '/v0/management/items/{id}',
      operation: {
        parameters: [
          { name: 'id', in: 'path', required: true },
          { name: 'limit', in: 'query' },
        ],
      },
    };
    const request = buildRequest(
      operation,
      new Map([
        ['id', 'a/b' as Json],
        ['limit', 10 as Json],
      ])
    );
    expect(request.url).toBe('/v0/management/items/a%2Fb?limit=10');
  });

  it('merges path-level parameters into operations', () => {
    const operations = discoverOperations({
      paths: {
        '/v0/management/items/{id}': {
          parameters: [{ name: 'id', in: 'path', required: true }],
          get: { operationId: 'getItem' },
        },
      },
    });
    expect(buildRequest(operations[0]!, new Map([['id', 'a/b']])).url).toBe(
      '/v0/management/items/a%2Fb'
    );
  });

  it('recognizes destructive operations', () => {
    expect(isRisky(discoverOperations(document)[0]!)).toBe(true);
  });

  it('never treats safe-method operations as risky, even on name matches', () => {
    const getPresets: Operation = {
      id: 'getV0ManagementProviderPresets',
      method: 'get',
      path: '/v0/management/provider-presets',
      operation: {},
    };
    expect(isRisky(getPresets)).toBe(false);
  });

  it('resolves resource-command aliases and suggests close operation IDs', () => {
    const operations = discoverOperations({
      paths: {
        '/v0/management/providers': {
          get: { operationId: 'getV0ManagementProviders' },
        },
        '/v0/management/providers/{slug}': {
          patch: { operationId: 'patchV0ManagementProvidersByslug' },
          put: { operationId: 'putV0ManagementProvidersByslug' },
        },
        '/v0/management/providers/fetch-models': {
          post: { operationId: 'postV0ManagementProvidersFetchmodels' },
        },
        '/v0/management/pi/providers': {
          get: { operationId: 'getV0ManagementPiProviders' },
        },
        '/v0/management/config/video': {
          patch: { operationId: 'patchV0ManagementConfigVideo' },
        },
        '/v0/management/config/timeout': {
          patch: { operationId: 'patchV0ManagementConfigTimeout' },
        },
      },
    });

    expect(resolveOperation(operations, 'providers update').operation?.id).toBe(
      'patchV0ManagementProvidersByslug'
    );
    expect(resolveOperation(operations, 'providers.update').operation?.id).toBe(
      'patchV0ManagementProvidersByslug'
    );
    expect(resolveOperation(operations, 'updateProvider').operation?.id).toBe(
      'patchV0ManagementProvidersByslug'
    );
    expect(resolveOperation(operations, 'listProviders').operation?.id).toBe(
      'getV0ManagementProviders'
    );
    expect(resolveOperation(operations, 'createProvider').operation?.id).toBe(
      'putV0ManagementProvidersByslug'
    );
    expect(resolveOperation(operations, 'patchV0ManagementProvidersBySlug').operation?.id).toBe(
      'patchV0ManagementProvidersByslug'
    );
    expect(resolveOperation(operations, 'patchV0ManagementProvidersByzz').suggestions).toContain(
      'patchV0ManagementProvidersByslug'
    );

    const ambiguous = resolveOperation(operations, 'updateConfig');
    expect(ambiguous.operation).toBeUndefined();
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.suggestions).toEqual([
      'patchV0ManagementConfigTimeout',
      'patchV0ManagementConfigVideo',
    ]);
  });
});

describe('arguments and output', () => {
  it('uses environment defaults and coerces JSON literal parameters', () => {
    const args = parseArgs(['api', 'call', 'getKey', '--param', 'limit=10'], {
      PLEXUS_URL: 'http://plexus',
    });
    expect(args.url).toBe('http://plexus');
    expect(args.params.get('limit')).toBe(10);
  });

  it('parses the all-pages flag', () => {
    expect(parseArgs(['api', 'call', 'getKey', '--all'], {}).all).toBe(true);
  });

  it('formats tables with deterministic columns', () => {
    expect(formatOutput([{ b: 2, a: 'one' }], 'table')).toBe('a    b\n---  -\none  2\n');
  });

  it('redacts the fields used to authenticate in every output format', () => {
    const payload = {
      openai: {
        api_key: 'sk-live-123',
        headers: { Authorization: 'Bearer abc', 'x-api-key': 'k-456', 'set-cookie': ['c=789'] },
        quota_checker: {
          type: 'zenmux',
          options: { managementApiKey: 'mk-1', apiKey: 'ok-2', authCookie: 'ac-3', session: 's-4' },
        },
        models: { m: { max_tokens: 100 } },
      },
      keys: [{ name: 'a', secret: 'plx-789' }],
      mcp: { local: { env: { TOKEN: 'env-5' } } },
      compaction: { headroom: { apiKey: 'hr-6' } },
    };
    for (const format of ['json', 'yaml', 'table'] as const) {
      const out = formatOutput(payload, format);
      for (const leaked of [
        'sk-live-123',
        'Bearer abc',
        'k-456',
        'c=789',
        'mk-1',
        'ok-2',
        'ac-3',
        's-4',
        'plx-789',
        'env-5',
        'hr-6',
      ]) {
        expect(out).not.toContain(leaked);
      }
    }
    expect(formatOutput(payload, 'json')).toContain('"max_tokens": 100');
  });

  it('keeps usage apiKey key names and unrelated token fields visible', () => {
    const out = formatOutput(
      { usage: [{ requestId: 'r1', apiKey: 'team-a', tokensInput: 5, accessTokenTtl: 60 }] },
      'json'
    );
    expect(out).toContain('"apiKey": "team-a"');
    expect(out).toContain('"accessTokenTtl": 60');
  });

  it('redacts only auth headers and keeps other header values', () => {
    const out = formatOutput(
      {
        routingContext: {
          headers: {
            'content-type': 'application/json',
            'user-agent': 'curl/8',
            'x-api-key': 'k-1',
          },
        },
      },
      'json'
    );
    expect(out).toContain('application/json');
    expect(out).toContain('curl/8');
    expect(out).not.toContain('k-1');
  });

  it('prints credentials unredacted with --show-secrets', () => {
    expect(parseArgs(['providers', 'list', '--show-secrets'], {}).showSecrets).toBe(true);
    expect(formatOutput({ api_key: 'sk-live-123' }, 'json', true)).toContain('sk-live-123');
  });
});

describe('execution', () => {
  it('prints the bundled skill without discovering a server', async () => {
    let stdout = '';
    const exitCode = await run(
      ['skill'],
      {},
      {
        fetch: async () => {
          throw new Error('skill should not fetch a server');
        },
        stdin: async () => '',
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => {},
        isTTY: false,
        confirm: async () => false,
      }
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('name: plexus-cli');
  });

  it('prints the CLI version', async () => {
    let stdout = '';
    const exitCode = await run(
      ['--version'],
      {},
      {
        fetch: async () => {
          throw new Error('--version should not fetch a server');
        },
        stdin: async () => '',
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => {},
        isTTY: false,
        confirm: async () => false,
      }
    );
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/^plexus-cli \d+\.\d+\.\d+\n$/);
  });

  it('prints per-command help with body fields and merge rules', async () => {
    const runHelp = async (argv: string[]): Promise<string> => {
      let stdout = '';
      const exitCode = await run(
        [...argv, '--help'],
        {},
        {
          fetch: async () => {
            throw new Error('help should not fetch a server');
          },
          stdin: async () => '',
          stdout: (text) => {
            stdout += text;
          },
          stderr: () => {},
          isTTY: false,
          confirm: async () => false,
        }
      );
      expect(exitCode).toBe(0);
      return stdout;
    };

    const providerUpdate = await runHelp(['providers', 'update']);
    expect(providerUpdate).toContain('Usage: plexus-cli providers update <id>');
    expect(providerUpdate).toContain('api_key');
    expect(providerUpdate).toContain('A null value removes that field or map entry');
    expect(providerUpdate).toContain('--merge replace');

    const providerResource = await runHelp(['providers']);
    expect(providerResource).toContain('add-model');
    expect(providerResource).toContain('remove-model');

    const aliasCreate = await runHelp(['aliases', 'create']);
    expect(aliasCreate).toContain('target_groups');
    expect(aliasCreate).toContain('additional_aliases');
  });

  it('directs agents to the bundled skill in help output', async () => {
    let stdout = '';
    await run(
      ['--help'],
      {},
      {
        fetch: async () => new Response(),
        stdin: async () => '',
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => {},
        isTTY: false,
        confirm: async () => false,
      }
    );
    expect(stdout).toContain('AGENTS: Run `plexus-cli skill`');
  });

  it('fetches the schema without caching and uses JSON for non-TTY output', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    let stdout = '';
    const exitCode = await run(
      ['api', 'call', 'getKey'],
      {},
      {
        fetch: async (url, init) => {
          requests.push({ url: String(url), init });
          return requests.length === 1
            ? new Response(JSON.stringify(document))
            : new Response(JSON.stringify({ value: true }));
        },
        stdin: async () => '',
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => {},
        isTTY: false,
        confirm: async () => false,
      }
    );
    expect(exitCode).toBe(0);
    expect(requests[0]).toMatchObject({
      url: 'http://localhost:4000/.well-known/plexus/openapi.json',
      init: { cache: 'no-store' },
    });
    expect(stdout).toBe('{\n  "value": true\n}\n');
  });

  it('sends the management credential with x-admin-key', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const exitCode = await run(
      ['api', 'call', 'getKey', '--admin-key', 'secret'],
      {},
      {
        fetch: async (url, init) => {
          requests.push({ url: String(url), init });
          return requests.length === 1
            ? new Response(JSON.stringify(document))
            : new Response(JSON.stringify({ value: true }));
        },
        stdin: async () => '',
        stdout: () => {},
        stderr: () => {},
        isTTY: false,
        confirm: async () => false,
      }
    );
    expect(exitCode).toBe(0);
    expect(new Headers(requests[1]?.init?.headers).get('x-admin-key')).toBe('secret');
  });

  it('resolves api describe aliases and reports suggestions', async () => {
    const aliasDocument = {
      paths: {
        '/v0/management/providers/{slug}': {
          patch: {
            operationId: 'patchV0ManagementProvidersByslug',
            parameters: [{ name: 'slug', in: 'path', required: true }],
          },
        },
      },
    };
    let stdout = '';
    let stderr = '';
    const runtime = {
      fetch: async () => Response.json(aliasDocument),
      stdin: async () => '',
      stdout: (text: string) => {
        if (text) stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      isTTY: false,
      confirm: async () => false,
    };

    const describeCode = await run(['api', 'describe', 'updateProvider', '--json'], {}, runtime);
    expect(describeCode).toBe(0);
    expect(JSON.parse(stdout).id).toBe('patchV0ManagementProvidersByslug');

    stdout = '';
    const multiWordCode = await run(
      ['api', 'describe', 'providers', 'update', '--json'],
      {},
      runtime
    );
    expect(multiWordCode).toBe(0);
    expect(JSON.parse(stdout).id).toBe('patchV0ManagementProvidersByslug');

    stdout = '';
    const unknownCode = await run(
      ['api', 'describe', 'patchV0ManagementProvidersByzz', '--json'],
      {},
      runtime
    );
    expect(unknownCode).toBe(2);
    expect(stderr).toContain('Did you mean: patchV0ManagementProvidersByslug?');
  });

  it('retrieves all standardized pages', async () => {
    const paginatedDocument = {
      paths: {
        '/v0/management/items': {
          get: {
            operationId: 'listItems',
            parameters: [
              { name: 'limit', in: 'query' },
              { name: 'offset', in: 'query' },
            ],
          },
        },
      },
    };
    let stdout = '';
    const exitCode = await run(
      ['api', 'call', 'listItems', '--all', '--param', 'limit=5'],
      {},
      {
        fetch: async (url) => {
          if (String(url).includes('openapi.json'))
            return new Response(JSON.stringify(paginatedDocument));
          return String(url).includes('offset=2')
            ? new Response(JSON.stringify({ data: [3], total: 3, limit: 2, offset: 2 }))
            : new Response(JSON.stringify({ data: [1, 2], total: 3, limit: 2, offset: 0 }));
        },
        stdin: async () => '',
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => {},
        isTTY: false,
        confirm: async () => true,
      }
    );
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ data: [1, 2, 3], total: 3 });
  });

  it('rejects --all for mutating operations', async () => {
    let stderr = '';
    const exitCode = await run(
      ['api', 'call', 'deleteItems', '--all', '--yes'],
      {},
      {
        fetch: async () =>
          new Response(
            JSON.stringify({
              paths: {
                '/v0/management/items': {
                  delete: {
                    operationId: 'deleteItems',
                    parameters: [
                      { name: 'limit', in: 'query' },
                      { name: 'offset', in: 'query' },
                    ],
                  },
                },
              },
            })
          ),
        stdin: async () => '',
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
        },
        isTTY: false,
        confirm: async () => true,
      }
    );
    expect(exitCode).toBe(2);
    expect(stderr).toContain('--all can only be used with GET operations');
  });

  it('filters api list and includes requestBody in api describe', async () => {
    const richDoc = {
      paths: {
        '/v0/management/providers': {
          get: { operationId: 'listProviders', tags: ['Providers'], summary: 'List providers' },
          post: {
            operationId: 'createProvider',
            tags: ['Providers'],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { url: { type: 'string' } } },
                },
              },
            },
          },
        },
        '/v0/management/keys': {
          get: { operationId: 'listKeys', tags: ['Keys'], summary: 'List keys' },
        },
      },
    };

    let listOut = '';
    const listCode = await run(
      ['api', 'list', 'keys', '--json'],
      {},
      {
        fetch: async () => Response.json(richDoc),
        stdin: async () => '',
        stdout: (t) => {
          listOut += t;
        },
        stderr: () => {},
        isTTY: true,
        confirm: async () => true,
      }
    );
    expect(listCode).toBe(0);
    expect(JSON.parse(listOut).map((o: { id: string }) => o.id)).toEqual(['listKeys']);

    let descOut = '';
    const descCode = await run(
      ['api', 'describe', 'createProvider', '--json'],
      {},
      {
        fetch: async () => Response.json(richDoc),
        stdin: async () => '',
        stdout: (t) => {
          descOut += t;
        },
        stderr: () => {},
        isTTY: true,
        confirm: async () => true,
      }
    );
    expect(descCode).toBe(0);
    expect(JSON.parse(descOut).requestBody).toMatchObject({
      required: true,
      content: { 'application/json': { schema: { type: 'object' } } },
    });
  });
});

describe('table formatting and flags', () => {
  it('unwraps paginated { data, total } responses in table mode', () => {
    const out = formatOutput(
      {
        data: [
          { requestId: 'r1', status: 200 },
          { requestId: 'r2', status: 500 },
        ],
        total: 2,
      },
      'table'
    );
    expect(out).toContain('requestId  status');
    expect(out).toContain('r1         200');
    expect(out).toContain('r2         500');
  });

  it('converts record maps into rows with id first and truncates long cells in table mode', () => {
    const longUrl = `https://example.com/${'a'.repeat(80)}`;
    const out = formatOutput(
      {
        openrouter: { enabled: true, url: longUrl },
        wokey: { enabled: false, url: 'https://wokey.test' },
      },
      'table'
    );
    expect(out.split('\n')[0]).toStartWith('id');
    expect(out).toContain('openrouter');
    expect(out).toContain('wokey');
    expect(out).toContain('…');
    // JSON remains untruncated
    expect(formatOutput({ openrouter: { url: longUrl } }, 'json')).toContain(longUrl);
  });

  it('supports shorthand flags and --flag=value syntax', () => {
    const args = parseArgs(
      [
        'usage',
        'list',
        '--json',
        '-y',
        '--limit=25',
        '--provider=wokey',
        '--key',
        'dev',
        '--url=http://plexus.local',
      ],
      {}
    );
    expect(args.output).toBe('json');
    expect(args.yes).toBe(true);
    expect(args.url).toBe('http://plexus.local');
    expect(args.flags.get('limit')).toBe('25');
    expect(args.flags.get('provider')).toBe('wokey');
    expect(args.flags.get('key')).toBe('dev');
  });
});

describe('first-class resource commands', () => {
  function createMockRuntime(
    handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
    options: { isTTY?: boolean; confirm?: boolean; stdin?: () => Promise<string> } = {}
  ) {
    let stdout = '';
    let stderr = '';
    const calls: Array<{ url: string; method: string; body?: string; headers: Headers }> = [];
    return {
      runtime: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          calls.push({
            url,
            method: (init?.method ?? 'GET').toUpperCase(),
            body: typeof init?.body === 'string' ? init.body : undefined,
            headers: new Headers(init?.headers),
          });
          return handler(url, init);
        },
        stdin: options.stdin ?? (async () => ''),
        stdout: (t: string) => {
          stdout += t;
        },
        stderr: (t: string) => {
          stderr += t;
        },
        isTTY: options.isTTY ?? false,
        confirm: async () => options.confirm ?? false,
      },
      get stdout() {
        return stdout;
      },
      get stderr() {
        return stderr;
      },
      calls,
    };
  }

  it('runs providers update with merge=deep and fetch-models without fetching OpenAPI', async () => {
    const mock = createMockRuntime(() => Response.json({ ok: true }));

    const updateCode = await run(
      ['providers', 'update', 'org/wokey', '--body', '{"enabled":true}'],
      { PLEXUS_ADMIN_KEY: 'secret' },
      mock.runtime
    );
    expect(updateCode).toBe(0);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toMatchObject({
      method: 'PATCH',
      url: 'http://localhost:4000/v0/management/providers/org/wokey?merge=deep',
      body: '{"enabled":true}',
    });
    expect(mock.calls[0]?.headers.get('x-admin-key')).toBe('secret');

    const fetchCode = await run(['providers', 'fetch-models', 'wokey'], {}, mock.runtime);
    expect(fetchCode).toBe(0);
    expect(mock.calls[1]).toMatchObject({
      method: 'POST',
      url: 'http://localhost:4000/v0/management/providers/fetch-models',
      body: JSON.stringify({ provider: 'wokey' }),
    });
  });

  it('does not read stdin for optional bodies on a non-TTY', async () => {
    const mock = createMockRuntime(() => Response.json({ ok: true }), {
      stdin: async () => {
        throw new Error('stdin should not be read');
      },
    });

    const code = await run(['providers', 'fetch-models', 'wokey'], {}, mock.runtime);

    expect(code).toBe(0);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://localhost:4000/v0/management/providers/fetch-models',
      body: JSON.stringify({ provider: 'wokey' }),
    });
  });

  it('still reads explicit --body - stdin for optional bodies', async () => {
    const mock = createMockRuntime(() => Response.json({ ok: true }), {
      stdin: async () => '{"provider":"from-stdin"}',
    });

    const code = await run(['providers', 'fetch-models', '--body', '-'], {}, mock.runtime);

    expect(code).toBe(0);
    expect(mock.calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://localhost:4000/v0/management/providers/fetch-models',
      body: '{"provider":"from-stdin"}',
    });
  });

  it('fails instead of blocking on stdin when a required body is omitted', async () => {
    const mock = createMockRuntime(() => Response.json({ ok: true }), {
      stdin: async () => {
        throw new Error('stdin should not be read');
      },
    });

    const code = await run(['providers', 'update', 'wokey'], {}, mock.runtime);

    expect(code).toBe(2);
    expect(mock.stderr).toContain('requires --body');
    expect(mock.calls).toHaveLength(0);
  });

  it('previews a route with the configured key name and optional API type', async () => {
    const result = {
      slug: 'my-alias',
      keyName: 'team',
      apiType: 'messages',
      selected: { provider: 'one', model: 'a' },
      candidates: [
        { provider: 'one', model: 'a' },
        { provider: 'two', model: 'b' },
      ],
    };
    const mock = createMockRuntime(() => Response.json(result));
    expect(
      await run(
        ['test-route', 'my-alias', '--key', 'team', '--api-type', 'messages'],
        {},
        mock.runtime
      )
    ).toBe(0);
    expect(mock.calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://localhost:4000/v0/management/test-route',
    });
    expect(JSON.parse(mock.calls[0]?.body ?? '')).toEqual({
      slug: 'my-alias',
      keyName: 'team',
      apiType: 'messages',
    });
    expect(JSON.parse(mock.stdout)).toEqual(result);

    expect(await run(['test-route', 'my-alias', '--key', 'team'], {}, mock.runtime)).toBe(0);
    expect(JSON.parse(mock.calls[1]?.body ?? '')).toEqual({ slug: 'my-alias', keyName: 'team' });
  });

  it('rejects missing key names and extra route arguments before sending a request', async () => {
    const mock = createMockRuntime(() => Response.json({}));
    expect(await run(['test-route', 'alias'], {}, mock.runtime)).toBe(2);
    expect(await run(['test-route', 'alias', '--key', '  '], {}, mock.runtime)).toBe(2);
    expect(await run(['test-route', 'alias', 'extra', '--key', 'team'], {}, mock.runtime)).toBe(2);
    expect(mock.calls).toHaveLength(0);
  });

  it('reports route failures and provides help without contacting the server', async () => {
    const mock = createMockRuntime(() => Response.json({ error: 'denied' }, { status: 403 }));
    expect(await run(['test-route', 'alias', '--key', 'team'], {}, mock.runtime)).toBe(1);
    expect(mock.stderr).toContain('denied');
    expect(await run(['test-route', 'alias', '--help'], {}, mock.runtime)).toBe(0);
    expect(mock.stdout).toContain('not its secret');
    expect(mock.calls).toHaveLength(1);
  });

  it('runs test-model against an alias and a direct provider/model', async () => {
    const mock = createMockRuntime((_url, init) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        provider?: string;
        model: string;
        apiType: string;
      };
      const mode = body.provider ? 'direct' : 'alias';
      const target = body.provider ? `direct/${body.provider}/${body.model}` : body.model;
      return Response.json({
        success: true,
        durationMs: 12,
        apiType: body.apiType,
        response: 'ok',
        mode,
        target,
      });
    });

    const aliasCode = await run(
      ['test-model', 'my-alias', '--api-type', 'messages'],
      {},
      mock.runtime
    );
    expect(aliasCode).toBe(0);
    expect(mock.calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://localhost:4000/v0/management/test',
    });
    expect(JSON.parse(mock.calls[0]?.body ?? '')).toEqual({
      model: 'my-alias',
      apiType: 'messages',
    });
    expect(mock.stdout).toContain('"mode": "alias"');
    expect(mock.stdout).toContain('"target": "my-alias"');

    const directCode = await run(
      ['test-model', 'gpt-4o', '--provider', 'openai', '--api-type', 'responses'],
      {},
      mock.runtime
    );
    expect(directCode).toBe(0);
    expect(JSON.parse(mock.calls[1]?.body ?? '')).toEqual({
      model: 'gpt-4o',
      apiType: 'responses',
      provider: 'openai',
    });
    expect(mock.stdout).toContain('"mode": "direct"');
    expect(mock.stdout).toContain('"target": "direct/openai/gpt-4o"');
  });

  it('returns 1 when the model test reports failure', async () => {
    const mock = createMockRuntime(() =>
      Response.json({ success: false, error: 'upstream down', durationMs: 5, apiType: 'chat' })
    );

    const code = await run(['test-model', 'my-alias'], {}, mock.runtime);
    expect(code).toBe(1);
    expect(mock.stdout).toContain('upstream down');
  });

  it('rejects an invalid test-model api type', async () => {
    const mock = createMockRuntime(() => Response.json({}));

    const code = await run(
      ['test-model', 'my-alias', '--provider', 'openai', '--api-type', 'bogus'],
      {},
      mock.runtime
    );
    expect(code).toBe(2);
    expect(mock.stderr).toContain('Invalid API type');
    expect(mock.calls).toHaveLength(0);
  });

  it('rejects extra test-model positional arguments', async () => {
    const mock = createMockRuntime(() => Response.json({}));

    const code = await run(['test-model', 'gpt-4o', 'openai'], {}, mock.runtime);
    expect(code).toBe(2);
    expect(mock.stderr).toContain('Unexpected argument');
    expect(mock.calls).toHaveLength(0);
  });

  it('rejects a blank --provider for test-model', async () => {
    const mock = createMockRuntime(() => Response.json({}));

    const code = await run(['test-model', 'gpt-4o', '--provider', '   '], {}, mock.runtime);
    expect(code).toBe(2);
    expect(mock.stderr).toContain('--provider must be a non-empty string');
    expect(mock.calls).toHaveLength(0);
  });

  it('shows test-model details with --help after a model slug', async () => {
    const mock = createMockRuntime(() => Response.json({}));

    const code = await run(['test-model', 'my-alias', '--help'], {}, mock.runtime);
    expect(code).toBe(0);
    expect(mock.stdout).toContain('Exit status is 1');
    expect(mock.calls).toHaveLength(0);
  });

  it('adds and removes a single provider model while preserving the rest', async () => {
    const mock = createMockRuntime((url, init) =>
      (init?.method ?? 'GET').toUpperCase() === 'GET'
        ? Response.json({ models: { 'model-a': {} } })
        : Response.json({ ok: true })
    );

    const addCode = await run(
      [
        'providers',
        'add-model',
        'org/wokey',
        'bison-1',
        '--body',
        '{"type":"decisions","access_via":["systemone"]}',
      ],
      {},
      mock.runtime
    );
    expect(addCode).toBe(0);
    expect(mock.calls.filter((call) => call.method === 'PATCH')[0]).toMatchObject({
      url: 'http://localhost:4000/v0/management/providers/org/wokey?merge=deep',
      body: JSON.stringify({
        models: { 'bison-1': { type: 'decisions', access_via: ['systemone'] } },
      }),
    });
    expect(mock.calls[0]).toMatchObject({
      method: 'GET',
      url: 'http://localhost:4000/v0/management/providers/org/wokey',
    });

    const addDefaultCode = await run(
      ['providers', 'add-model', 'org/wokey', 'plain'],
      {},
      mock.runtime
    );
    expect(addDefaultCode).toBe(0);
    expect(mock.calls.filter((call) => call.method === 'PATCH')[1]?.body).toBe(
      JSON.stringify({ models: { plain: {} } })
    );

    const removeCode = await run(
      ['providers', 'remove-model', 'org/wokey', 'bison-1'],
      {},
      mock.runtime
    );
    expect(removeCode).toBe(0);
    expect(mock.calls.filter((call) => call.method === 'PATCH')[2]).toMatchObject({
      url: 'http://localhost:4000/v0/management/providers/org/wokey?merge=deep',
      body: JSON.stringify({ models: { 'bison-1': null } }),
    });

    const replaceCode = await run(
      ['providers', 'add-model', 'org/wokey', 'x', '--merge', 'replace'],
      {},
      mock.runtime
    );
    expect(replaceCode).toBe(2);
    expect(mock.stderr).toContain('requires deep merge');
  });

  it('preserves string[] provider models when adding one model', async () => {
    const mock = createMockRuntime((_url, init) =>
      (init?.method ?? 'GET').toUpperCase() === 'GET'
        ? Response.json({ models: ['model-a', 'model-b'] })
        : Response.json({ ok: true })
    );

    const code = await run(
      ['providers', 'add-model', 'wokey', 'bison-1', '--body', '{"type":"decisions"}'],
      {},
      mock.runtime
    );
    expect(code).toBe(0);
    expect(mock.calls[1]?.body).toBe(
      JSON.stringify({ models: { 'model-a': {}, 'model-b': {}, 'bison-1': { type: 'decisions' } } })
    );

    const removeCode = await run(
      ['providers', 'remove-model', 'wokey', 'model-a'],
      {},
      mock.runtime
    );
    expect(removeCode).toBe(0);
    expect(mock.calls.filter((call) => call.method === 'PATCH')[1]?.body).toBe(
      JSON.stringify({ models: ['model-b'] })
    );
  });

  it('honors --merge replace for updates and rejects it outside update commands', async () => {
    const mock = createMockRuntime(() => Response.json({ ok: true }));

    const updateCode = await run(
      ['providers', 'update', 'wokey', '--body', '{"models":{}}', '--merge', 'replace'],
      {},
      mock.runtime
    );
    expect(updateCode).toBe(0);
    expect(mock.calls[0]?.url).toBe('http://localhost:4000/v0/management/providers/wokey');

    const listCode = await run(['providers', 'list', '--merge', 'deep'], {}, mock.runtime);
    expect(listCode).toBe(2);
    expect(mock.stderr).toContain('only supported for update commands');
  });

  it('refuses to write a redacted placeholder back to the server', async () => {
    const mock = createMockRuntime(() => Response.json({ ok: true }));

    const code = await run(
      ['providers', 'update', 'wokey', '--body', '{"api_key":"[REDACTED]"}'],
      {},
      mock.runtime
    );
    expect(code).toBe(2);
    expect(mock.calls).toHaveLength(0);
    expect(mock.stderr).toContain('api_key');
    expect(mock.stderr).toContain('--show-secrets');
  });

  it('fetches status in parallel across config, cooldowns, and debug', async () => {
    const mock = createMockRuntime((url) => {
      if (url.endsWith('/config/status')) return Response.json({ providerCount: 2 });
      if (url.endsWith('/cooldowns')) return Response.json([]);
      if (url.endsWith('/debug')) return Response.json({ enabled: false });
      return new Response('not found', { status: 404 });
    });

    const code = await run(['status', '--json'], {}, mock.runtime);
    expect(code).toBe(0);
    expect(JSON.parse(mock.stdout)).toEqual({
      config: { providerCount: 2 },
      cooldowns: [],
      debug: { enabled: false },
    });
  });

  it('handles quotas clear/recompute and cooldowns clear with slash provider', async () => {
    const mock = createMockRuntime(() => Response.json({ ok: true }));

    const clearCode = await run(
      ['quotas', 'clear', 'dev-key', '--quota', 'daily', '-y'],
      {},
      mock.runtime
    );
    expect(clearCode).toBe(0);
    expect(mock.calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://localhost:4000/v0/management/quota/clear',
      body: JSON.stringify({ key: 'dev-key', quota: 'daily' }),
    });

    const recomputeCode = await run(
      ['quotas', 'recompute', 'dev-key', '--quota', 'daily'],
      {},
      mock.runtime
    );
    expect(recomputeCode).toBe(0);
    expect(mock.calls[1]).toMatchObject({
      method: 'POST',
      url: 'http://localhost:4000/v0/management/quota/recompute',
      body: JSON.stringify({ key: 'dev-key', quota: 'daily' }),
    });

    const cooldownCode = await run(
      ['cooldowns', 'clear', 'org/wokey', '--model', 'gpt-5', '-y'],
      {},
      mock.runtime
    );
    expect(cooldownCode).toBe(0);
    expect(mock.calls[2]).toMatchObject({
      method: 'DELETE',
      url: 'http://localhost:4000/v0/management/cooldowns/org/wokey?model=gpt-5',
    });
  });

  it('streams SSE events for logs tail', async () => {
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"timestamp":"2026-12-04T00:00:00Z","level":"info","message":"hello"}\n\n'
          )
        );
        controller.close();
      },
    });
    const mock = createMockRuntime(
      () =>
        new Response(sseBody, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      { isTTY: true }
    );

    const code = await run(['logs', 'tail'], {}, mock.runtime);
    expect(code).toBe(0);
    expect(mock.stdout).toBe('[2026-12-04T00:00:00Z] INFO: hello\n');
  });

  it('supports settings get exploration_rate and reports valid categories on 404', async () => {
    const mock = createMockRuntime(() => Response.json({ rate: 0.1 }));

    const okCode = await run(['settings', 'get', 'exploration_rate'], {}, mock.runtime);
    expect(okCode).toBe(0);
    expect(mock.calls[0]?.url).toBe('http://localhost:4000/v0/management/config/exploration-rate');

    const badCode = await run(['settings', 'get', 'bogus'], {}, mock.runtime);
    expect(badCode).toBe(2);
    expect(mock.stderr).toContain("Unknown settings category 'bogus'");
    expect(mock.stderr).toContain('exploration_rate');
  });

  it('adds an api list hint when a resource command receives 404 or 405', async () => {
    const mock = createMockRuntime(() => new Response('Not Found', { status: 404 }));

    const code = await run(['providers', 'list'], {}, mock.runtime);
    expect(code).toBe(1);
    expect(mock.stderr).toContain('HTTP 404: Not Found');
    expect(mock.stderr).toContain("run 'plexus-cli api list'");
  });

  it('maps usage --model to incomingModelAlias and passes logs recent --level to the server', async () => {
    const usageMock = createMockRuntime(() => Response.json({ data: [], total: 0 }));
    const usageCode = await run(
      ['usage', 'list', '--model', 'gpt-5', '--json'],
      {},
      usageMock.runtime
    );
    expect(usageCode).toBe(0);
    expect(usageMock.calls[0]?.url).toContain('incomingModelAlias=gpt-5');
    expect(usageMock.calls[0]?.url).not.toContain('model=');

    const filteredPayload = { data: [{ level: 'error', message: 'boom' }], total: 1 };
    const logsMock = createMockRuntime(() => Response.json(filteredPayload));
    const logsCode = await run(
      ['logs', 'recent', '--level', 'error', '--json'],
      {},
      logsMock.runtime
    );
    expect(logsCode).toBe(0);
    expect(new URL(logsMock.calls[0]?.url ?? '').searchParams.get('level')).toBe('error');
    expect(JSON.parse(logsMock.stdout)).toEqual(filteredPayload);
  });

  it('rejects unsupported stream parameters without opening a stream', async () => {
    const mock = createMockRuntime(() => Response.json({}));
    expect(await run(['logs', 'tail', '--param', 'level=error'], {}, mock.runtime)).toBe(2);
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses mixed levels from an older server before printing any page', async () => {
    const mock = createMockRuntime((url) => {
      const query = new URL(url).searchParams;
      const level = query.get('offset') === '0' ? 'error' : 'info';
      return Response.json({ data: [{ level, message: 'sensitive' }], total: 2 });
    });
    expect(
      await run(
        ['logs', 'recent', '--level', 'ERROR', '--param', 'limit=1', '--all'],
        {},
        mock.runtime
      )
    ).toBe(1);
    expect(mock.calls).toHaveLength(2);
    expect(mock.stdout).toBe('');
    expect(mock.stderr).toContain('outside the requested level');
  });

  it('passes usage summary --key to the summary endpoint as apiKey', async () => {
    const mock = createMockRuntime(() => Response.json({ stats: { totalCost: 3.38 } }));
    const code = await run(
      ['usage', 'summary', '--key', 'IrPainter', '--model', 'gpt-5'],
      {},
      mock.runtime
    );
    expect(code).toBe(0);
    const url = new URL(mock.calls[0]?.url ?? '');
    expect(url.pathname).toBe('/v0/management/usage/summary');
    expect(url.searchParams.get('apiKey')).toBe('IrPainter');
    expect(url.searchParams.get('incomingModelAlias')).toBe('gpt-5');
  });

  it('rejects --limit and --all on usage summary and --all on non-paginated commands', async () => {
    const summaryLimit = createMockRuntime(() => Response.json({}));
    expect(await run(['usage', 'summary', '--limit', '5'], {}, summaryLimit.runtime)).toBe(2);
    expect(summaryLimit.stderr).toContain("Option --limit is not supported for 'usage summary'");
    expect(summaryLimit.calls).toHaveLength(0);

    const summaryAll = createMockRuntime(() => Response.json({}));
    expect(await run(['usage', 'summary', '--all'], {}, summaryAll.runtime)).toBe(2);
    expect(summaryAll.stderr).toContain('Option --all is only supported');
    expect(summaryAll.calls).toHaveLength(0);

    const providersAll = createMockRuntime(() => Response.json({}));
    expect(await run(['providers', 'list', '--all'], {}, providersAll.runtime)).toBe(2);
    expect(providersAll.stderr).toContain('Option --all is only supported');
    expect(providersAll.calls).toHaveLength(0);
  });

  it('forwards --param query parameters on resource commands without duplicating flag params', async () => {
    const providersMock = createMockRuntime(() => Response.json({}));
    expect(await run(['providers', 'list', '--param', 'foo=bar'], {}, providersMock.runtime)).toBe(
      0
    );
    expect(new URL(providersMock.calls[0]?.url ?? '').searchParams.get('foo')).toBe('bar');

    const summaryMock = createMockRuntime(() => Response.json({}));
    expect(
      await run(
        [
          'usage',
          'summary',
          '--param',
          'range=week',
          '--param',
          'breakdownLimit=25',
          '--param',
          'provider=param-prov',
          '--provider',
          'flag-prov',
        ],
        {},
        summaryMock.runtime
      )
    ).toBe(0);
    const query = new URL(summaryMock.calls[0]?.url ?? '').searchParams;
    expect(query.get('range')).toBe('week');
    expect(query.get('breakdownLimit')).toBe('25');
    expect(query.get('limit')).toBeNull();
    expect(query.getAll('provider')).toEqual(['flag-prov']);
  });

  it('rejects unsupported value flags on resource commands and api commands', async () => {
    const mock = createMockRuntime(() => Response.json({}));

    const resCode = await run(['providers', 'list', '--limit', '5'], {}, mock.runtime);
    expect(resCode).toBe(2);
    expect(mock.stderr).toContain("Option --limit is not supported for 'providers list'");

    const apiMock = createMockRuntime(() => Response.json(document));
    const apiCode = await run(['api', 'call', 'getKey', '--limit', '5'], {}, apiMock.runtime);
    expect(apiCode).toBe(2);
    expect(apiMock.stderr).toContain('Option --limit is not supported with api commands');
  });

  it('requests unmasked MCP server credentials only with --show-secrets', async () => {
    for (const reveal of [false, true]) {
      const mock = createMockRuntime((url) =>
        Response.json({
          env: { TOKEN: url.endsWith('?show_secrets=true') ? 'private' : '[REDACTED]' },
        })
      );
      const args = ['mcp-servers', 'get', 'docs', '--json'];
      if (reveal) args.push('--show-secrets');
      expect(await run(args, {}, mock.runtime)).toBe(0);
      expect(mock.stdout).toContain(reveal ? 'private' : '[REDACTED]');
      expect(mock.calls[0]?.url.includes('show_secrets')).toBe(reveal);
    }
  });
  it('requires confirmation for mcp-servers stop and restart unless --yes is passed', async () => {
    const mock = createMockRuntime(() => Response.json({ ok: true }), { confirm: false });

    const stopCancelled = await run(['mcp-servers', 'stop', 'docs'], {}, mock.runtime);
    expect(stopCancelled).toBe(2);
    expect(mock.calls).toHaveLength(0);

    const restartCancelled = await run(['mcp-servers', 'restart', 'docs'], {}, mock.runtime);
    expect(restartCancelled).toBe(2);
    expect(mock.calls).toHaveLength(0);

    const restartYes = await run(['mcp-servers', 'restart', 'docs', '-y'], {}, mock.runtime);
    expect(restartYes).toBe(0);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.url).toBe('http://localhost:4000/v0/management/mcp-servers/docs/restart');
  });
});

describe('bundled skill freshness', () => {
  it('matches .agents/skills/plexus-cli/SKILL.md and packages/cli/skills/plexus-cli/SKILL.md', async () => {
    const repoRoot = join(import.meta.dir, '../../../..');
    const sourceSkill = await readFile(
      join(repoRoot, '.agents/skills/plexus-cli/SKILL.md'),
      'utf8'
    );
    const packagedSkill = await readFile(
      join(repoRoot, 'packages/cli/skills/plexus-cli/SKILL.md'),
      'utf8'
    );
    expect(packagedSkill).toBe(sourceSkill);
    expect(plexusCliSkill).toBe(sourceSkill);
  });
});
