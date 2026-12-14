import cliPackage from '../package.json' with { type: 'json' };
import { encodePathPreservingSlashes, RESOURCE_COMMANDS, runResourceCommand } from './commands';
import { findRedactedPath, formatOutput, type Json, type OutputFormat, REDACTED } from './format';
import { DEFAULT_URL, HELP, renderApiHelp, renderResourceHelp } from './help';
import { paginateAll } from './pagination';
import { plexusCliSkill } from './skill';

export { formatOutput, type Json, type OutputFormat };
export { DEFAULT_URL, HELP };

const CLI_VERSION = cliPackage.version;
const OPENAPI_PATH = '/.well-known/plexus/openapi.json';
const ALLOWED_PATH = /^\/v0\/(management\/|system\/logs\/)/;
const HTTP_METHODS = new Set(['delete', 'get', 'head', 'patch', 'post', 'put']);
const RISKY_OPERATION = /delete|restore|restart|reset|clear|rotate|disable/i;
const VALUE_FLAGS = new Set([
  'limit',
  'offset',
  'provider',
  'model',
  'key',
  'quota',
  'level',
  'api-type',
]);

interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: OpenApiParameter[];
  requestBody?: { required?: boolean; content?: Record<string, unknown> };
  responses?: Record<string, { content?: Record<string, unknown> }>;
}

interface OpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  description?: string;
}

export interface Operation {
  id: string;
  method: string;
  path: string;
  operation: OpenApiOperation;
}

export interface ParsedArgs {
  positionals: string[];
  url: string;
  adminKey?: string;
  output?: OutputFormat;
  yes: boolean;
  all: boolean;
  showSecrets: boolean;
  params: Map<string, Json>;
  flags: Map<string, string>;
  body?: string;
  bodyFile?: string;
  merge?: 'deep' | 'replace';
  help: boolean;
  version: boolean;
}

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 2
  ) {
    super(message);
  }
}

export function parseJsonLiteral(value: string): Json {
  try {
    return JSON.parse(value) as Json;
  } catch {
    return value;
  }
}

export function parseArgs(argv: string[], env: Record<string, string | undefined>): ParsedArgs {
  const result: ParsedArgs = {
    positionals: [],
    url: env.PLEXUS_URL || DEFAULT_URL,
    adminKey: env.PLEXUS_ADMIN_KEY,
    yes: false,
    all: false,
    showSecrets: false,
    params: new Map(),
    flags: new Map(),
    help: false,
    version: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const rawArg = argv[index];
    if (rawArg === undefined) continue;

    let arg = rawArg;
    let inlineValue: string | undefined;
    if (rawArg.startsWith('--') && rawArg.includes('=')) {
      const eq = rawArg.indexOf('=');
      arg = rawArg.slice(0, eq);
      inlineValue = rawArg.slice(eq + 1);
    }

    const value = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[++index];
      if (next === undefined || next.startsWith('--'))
        throw new CliError(`${arg} requires a value`);
      return next;
    };

    if (arg === '--url') result.url = value();
    else if (arg === '--admin-key') result.adminKey = value();
    else if (arg === '--output' || arg === '-o') {
      const output = value();
      if (output !== 'json' && output !== 'yaml' && output !== 'table') {
        throw new CliError('--output must be json, yaml, or table');
      }
      result.output = output;
    } else if (arg === '--json') result.output = 'json';
    else if (arg === '--yaml') result.output = 'yaml';
    else if (arg === '--table') result.output = 'table';
    else if (arg === '--param') {
      const parameter = value();
      const separator = parameter.indexOf('=');
      if (separator < 1) throw new CliError('--param must use name=value');
      result.params.set(
        parameter.slice(0, separator),
        parseJsonLiteral(parameter.slice(separator + 1))
      );
    } else if (arg === '--body') result.body = value();
    else if (arg === '--body-file' || arg === '-f') result.bodyFile = value();
    else if (arg === '--merge') {
      const merge = value();
      if (merge !== 'deep' && merge !== 'replace')
        throw new CliError('--merge must be deep or replace');
      result.merge = merge;
    } else if (arg === '--yes' || arg === '-y') result.yes = true;
    else if (arg === '--all') result.all = true;
    else if (arg === '--show-secrets') result.showSecrets = true;
    else if (arg === '--version') result.version = true;
    else if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg.startsWith('--') && VALUE_FLAGS.has(arg.slice(2))) {
      result.flags.set(arg.slice(2), value());
    } else if (arg.startsWith('-')) throw new CliError(`Unknown option: ${arg}`);
    else result.positionals.push(rawArg);
  }
  if (result.body && result.bodyFile)
    throw new CliError('Use either --body or --body-file, not both');
  return result;
}

export function discoverOperations(document: {
  paths?: Record<string, Record<string, unknown>>;
}): Operation[] {
  const candidates: Operation[] = [];
  for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
    if (!ALLOWED_PATH.test(path)) continue;
    const pathParameters = Array.isArray(pathItem.parameters)
      ? (pathItem.parameters as OpenApiParameter[])
      : [];
    for (const [method, value] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(method) || !value || typeof value !== 'object') continue;
      const operation = value as OpenApiOperation;
      if (isStreamOperation(operation)) continue;
      const parameters = new Map(
        pathParameters.map((parameter) => [`${parameter.in}:${parameter.name}`, parameter])
      );
      for (const parameter of operation.parameters ?? []) {
        parameters.set(`${parameter.in}:${parameter.name}`, parameter);
      }
      candidates.push({
        id: operation.operationId ?? fallbackId(method, path, operation.tags),
        method,
        path,
        operation: { ...operation, parameters: [...parameters.values()] },
      });
    }
  }
  const counts = new Map<string, number>();
  for (const candidate of candidates) counts.set(candidate.id, (counts.get(candidate.id) ?? 0) + 1);
  return candidates
    .map((candidate) =>
      counts.get(candidate.id) === 1
        ? candidate
        : {
            ...candidate,
            id: fallbackId(candidate.method, candidate.path, candidate.operation.tags),
          }
    )
    .sort((left, right) => left.id.localeCompare(right.id));
}

function fallbackId(method: string, path: string, tags?: string[]): string {
  const tag = tags?.[0]?.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');
  const route = path
    .replace(/^\/v0\//, '')
    .replace(/[{}]/g, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '');
  return [tag, method, route].filter(Boolean).join('-').toLowerCase();
}

export function isStreamOperation(operation: OpenApiOperation): boolean {
  return Object.values(operation.responses ?? {}).some((response) =>
    Object.keys(response.content ?? {}).some(
      (contentType) => contentType.toLowerCase() === 'text/event-stream'
    )
  );
}

export function isRisky(operation: Operation): boolean {
  // GET/HEAD are safe methods — the name heuristic below only guards
  // state-changing calls (its substrings also match harmless words like
  // the "reset" in "provider-presets").
  if (operation.method === 'get' || operation.method === 'head') return false;
  return operation.method === 'delete' || RISKY_OPERATION.test(`${operation.id} ${operation.path}`);
}

const OPERATION_VERBS: Record<string, readonly string[]> = {
  list: ['get'],
  get: ['get'],
  show: ['get'],
  read: ['get'],
  describe: ['get'],
  fetch: ['get'],
  create: ['put', 'post'],
  add: ['put', 'post'],
  put: ['put'],
  register: ['put', 'post'],
  update: ['patch', 'put'],
  patch: ['patch'],
  edit: ['patch'],
  merge: ['patch'],
  set: ['patch', 'put'],
  delete: ['delete'],
  remove: ['delete'],
  destroy: ['delete'],
};

const OPERATION_STOPWORDS: Record<string, true> = {
  v0: true,
  v1: true,
  management: true,
  by: true,
  api: true,
};

export interface OperationResolution {
  operation?: Operation;
  suggestions: string[];
  ambiguous: boolean;
}

function splitOperationWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

function normalizeOperationName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function levenshtein(left: string, right: string): number {
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitution =
        previous[rightIndex - 1]! + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1);
      current[rightIndex] = Math.min(
        previous[rightIndex]! + 1,
        current[rightIndex - 1]! + 1,
        substitution
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

function suggestOperations(
  operations: Operation[],
  normalized: string,
  resourceWords: readonly string[]
): string[] {
  const maxDistance = Math.max(3, Math.ceil(normalized.length / 4));
  const byDistance = operations
    .map((operation) => ({
      id: operation.id,
      distance: levenshtein(normalized, normalizeOperationName(operation.id)),
    }))
    .filter(({ distance }) => distance <= maxDistance)
    .sort((left, right) => left.distance - right.distance || left.id.localeCompare(right.id))
    .slice(0, 3)
    .map(({ id }) => id);
  if (byDistance.length > 0) return byDistance;

  return operations
    .filter((operation) => {
      const target = normalizeOperationName(`${operation.id} ${operation.path}`);
      return resourceWords.length > 0 && resourceWords.every((word) => target.includes(word));
    })
    .slice(0, 5)
    .map(({ id }) => id);
}

/**
 * Resolve an operation by exact ID, case-insensitive ID, or a resource-command
 * alias such as `providers update`, `providers.update`, or `updateProvider`.
 */
export function resolveOperation(operations: Operation[], token: string): OperationResolution {
  const exact = operations.find((operation) => operation.id === token);
  if (exact) return { operation: exact, suggestions: [], ambiguous: false };

  const normalized = normalizeOperationName(token);
  const sameNormalized = operations.filter(
    (operation) => normalizeOperationName(operation.id) === normalized
  );
  if (sameNormalized.length === 1) {
    return { operation: sameNormalized[0]!, suggestions: [], ambiguous: false };
  }
  if (sameNormalized.length > 1) {
    return { suggestions: sameNormalized.map(({ id }) => id), ambiguous: true };
  }

  const words = splitOperationWords(token);
  const verbIndex = words.findIndex((word) => OPERATION_VERBS[word] !== undefined);
  const verb = verbIndex >= 0 ? words[verbIndex] : undefined;
  const methods = verb ? OPERATION_VERBS[verb] : undefined;
  const rawResourceWords = (
    verbIndex >= 0 ? [...words.slice(0, verbIndex), ...words.slice(verbIndex + 1)] : words
  ).filter((word) => !OPERATION_STOPWORDS[word]);
  const resourceWords = rawResourceWords.map((word) =>
    word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word
  );

  const candidates =
    resourceWords.length === 0
      ? []
      : operations.filter((operation) => {
          if (methods && !methods.includes(operation.method)) return false;
          const target = normalizeOperationName(
            `${operation.id} ${operation.path} ${(operation.operation.tags ?? []).join(' ')}`
          );
          return resourceWords.every((word) => target.includes(word));
        });

  if (candidates.length === 0) {
    return {
      suggestions: suggestOperations(operations, normalized, resourceWords),
      ambiguous: false,
    };
  }

  const prefersCollection =
    verb === 'list' ||
    (verb === 'get' && rawResourceWords.some((word) => word.endsWith('s') && !word.endsWith('ss')));
  const scored = candidates
    .map((operation) => {
      const parameters = (operation.path.match(/\{[^}]+\}/g) ?? []).length;
      const methodRank = methods ? methods.indexOf(operation.method) : 0;
      const pathRank = prefersCollection ? parameters : Math.abs(parameters - 1);
      // Prefer the resource directly under /v0/management over a nested one
      // (`/providers` before `/pi/providers`). Path length is still not a
      // tie-breaker: candidates that differ only by their last segment (for
      // example several PATCH /config/* operations) must stay ambiguous.
      const firstSegment =
        operation.path.replace(/^\/v[01]\/management\/?/, '').split('/')[0] ?? '';
      const canonicalRank = resourceWords.some((word) =>
        normalizeOperationName(firstSegment).includes(word)
      )
        ? 0
        : 1;
      return {
        operation,
        score: methodRank * 1000 + pathRank * 100 + canonicalRank,
      };
    })
    .sort(
      (left, right) =>
        left.score - right.score || left.operation.id.localeCompare(right.operation.id)
    );
  const best = scored.filter(({ score }) => score === scored[0]!.score);
  if (best.length === 1) {
    return { operation: best[0]!.operation, suggestions: [], ambiguous: false };
  }
  return { suggestions: best.map(({ operation }) => operation.id), ambiguous: true };
}

export function unknownOperationMessage(token: string, resolution: OperationResolution): string {
  if (resolution.ambiguous) {
    return `Ambiguous operation: ${token}. Matches: ${resolution.suggestions.join(', ')}.\nUse the full operation ID.`;
  }
  const suggestion =
    resolution.suggestions.length > 0 ? ` Did you mean: ${resolution.suggestions.join(', ')}?` : '';
  return `Unknown or unsupported operation: ${token}.${suggestion}\nRun 'plexus-cli api list' to see available operations.`;
}

export function buildRequest(
  operation: Operation,
  params: Map<string, Json>
): { url: string; headers: Headers } {
  let path = operation.path;
  const query = new URLSearchParams();
  const headers = new Headers();
  const parameters = operation.operation.parameters ?? [];
  for (const parameter of parameters) {
    const value = params.get(parameter.name);
    if (value === undefined) {
      if (parameter.required)
        throw new CliError(`Missing required --param ${parameter.name}=value`);
      continue;
    }
    const encoded = typeof value === 'string' ? value : JSON.stringify(value);
    if (parameter.in === 'path') {
      const replacement =
        parameter.name === '*' ? encodePathPreservingSlashes(encoded) : encodeURIComponent(encoded);
      path = path.replace(`{${parameter.name}}`, replacement);
    }
    if (parameter.in === 'query') query.set(parameter.name, encoded);
    if (parameter.in === 'header') headers.set(parameter.name, encoded);
  }
  for (const name of params.keys()) {
    if (!parameters.some((parameter) => parameter.name === name))
      throw new CliError(`Unknown parameter: ${name}`);
  }
  return { url: `${path}${query.size ? `?${query}` : ''}`, headers };
}

async function fetchAllPages(
  baseUrl: string,
  operation: Operation,
  params: Map<string, Json>,
  headers: Headers,
  fetcher: Runtime['fetch']
): Promise<Json> {
  const parameterNames = new Set(
    (operation.operation.parameters ?? []).map((parameter) => parameter.name)
  );
  if (!parameterNames.has('limit') || !parameterNames.has('offset')) {
    throw new CliError('--all requires documented limit and offset parameters');
  }
  return paginateAll({
    initialOffset: typeof params.get('offset') === 'number' ? (params.get('offset') as number) : 0,
    initialLimit:
      typeof params.get('limit') === 'number' ? (params.get('limit') as number) : undefined,
    createError: (message, exitCode = 2) => new CliError(message, exitCode),
    fetchPage: async (offset) => {
      const pageParams = new Map(params);
      pageParams.set('offset', offset);
      const request = buildRequest(operation, pageParams);
      const response = await fetcher(`${baseUrl}${request.url}`, {
        method: operation.method.toUpperCase(),
        headers,
      });
      const text = await response.text();
      if (!response.ok) throw new CliError(`HTTP ${response.status}: ${text}`, 1);
      return JSON.parse(text) as Json;
    },
  });
}

export interface Runtime {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  stdin: () => Promise<string>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
  confirm: (message: string) => Promise<boolean>;
}

async function readJsonBody(
  args: ParsedArgs,
  runtime: Runtime,
  required: boolean
): Promise<string | undefined> {
  let body = args.body;
  if (args.bodyFile) body = await Bun.file(args.bodyFile).text();
  if (body === '-') body = await runtime.stdin();
  if (!body && !runtime.isTTY) body = (await runtime.stdin()).trim() || undefined;
  if (required && !body) {
    throw new CliError('This operation requires --body, --body-file, or JSON on stdin');
  }
  if (body) {
    const parsed = JSON.parse(body) as unknown;
    const redactedPath = findRedactedPath(parsed);
    if (redactedPath) {
      throw new CliError(
        `Refusing to send ${REDACTED} at '${redactedPath}': this value was redacted on GET, so writing it back would overwrite the real secret.\n` +
          'Omit the field in a partial update (updates deep-merge), or re-fetch with --show-secrets to get the real value.'
      );
    }
  }
  return body;
}

export async function run(
  argv: string[],
  env: Record<string, string | undefined>,
  runtime: Runtime
): Promise<number> {
  try {
    const args = parseArgs(argv, env);
    if (args.version) {
      runtime.stdout(`plexus-cli ${CLI_VERSION}\n`);
      return 0;
    }
    if (args.help) {
      const [group, action] = args.positionals;
      if (group === 'test-model') {
        runtime.stdout(renderResourceHelp('test-model', 'test-model') ?? HELP);
      } else if (group && RESOURCE_COMMANDS.has(group)) {
        runtime.stdout(renderResourceHelp(group, action) ?? HELP);
      } else if (group === 'api') {
        runtime.stdout(
          renderApiHelp(
            action === 'list' || action === 'describe' || action === 'call' ? action : undefined
          )
        );
      } else {
        runtime.stdout(HELP);
      }
      return 0;
    }
    if (args.positionals.length === 0) {
      runtime.stdout(HELP);
      return 0;
    }
    if (args.positionals.length === 1 && args.positionals[0] === 'skill') {
      runtime.stdout(plexusCliSkill);
      return 0;
    }

    const baseUrl = args.url.replace(/\/$/, '');
    const output = args.output ?? (runtime.isTTY ? 'table' : 'json');
    const [group, action, identifier] = args.positionals;

    if (group && RESOURCE_COMMANDS.has(group)) {
      return await runResourceCommand({
        baseUrl,
        args,
        output,
        runtime,
        createError: (message, exitCode = 2) => new CliError(message, exitCode),
        readBody: (required) => readJsonBody(args, runtime, required),
      });
    }

    if (args.merge) {
      throw new CliError(
        'Option --merge is only supported by resource update commands; use --param merge=deep with api call'
      );
    }
    for (const flag of args.flags.keys()) {
      throw new CliError(
        `Option --${flag} is not supported with api commands (use --param ${flag}=value)`
      );
    }

    const specResponse = await runtime.fetch(`${baseUrl}${OPENAPI_PATH}`, { cache: 'no-store' });
    if (!specResponse.ok)
      throw new CliError(`OpenAPI fetch failed: HTTP ${specResponse.status}`, 1);
    const operations = discoverOperations(
      (await specResponse.json()) as { paths?: Record<string, Record<string, unknown>> }
    );

    if (group === 'api' && action === 'list') {
      const needle = identifier?.toLowerCase();
      const filtered = needle
        ? operations.filter(({ id, path, operation }) => {
            const haystack = [id, path, operation.summary ?? '', ...(operation.tags ?? [])]
              .join(' ')
              .toLowerCase();
            return haystack.includes(needle);
          })
        : operations;
      runtime.stdout(
        formatOutput(
          filtered.map(({ id, method, path, operation }) => ({
            id,
            method: method.toUpperCase(),
            path,
            tags: operation.tags ?? [],
            summary: operation.summary ?? '',
          })),
          output
        )
      );
      return 0;
    }

    if (group === 'api' && (action === 'describe' || action === 'call') && !identifier) {
      throw new CliError(`Usage: plexus-cli api ${action} <operation>`);
    }
    const requestedOperation =
      group === 'api'
        ? action === 'describe' || action === 'call'
          ? args.positionals.slice(2).join(' ')
          : (identifier ?? '')
        : (group ?? '');
    const resolution = resolveOperation(operations, requestedOperation);
    const operation = resolution.operation;
    if (!operation) throw new CliError(unknownOperationMessage(requestedOperation, resolution));
    if (group === 'api' && action === 'describe') {
      runtime.stdout(
        formatOutput(
          {
            id: operation.id,
            method: operation.method.toUpperCase(),
            path: operation.path,
            description: operation.operation.description ?? operation.operation.summary ?? '',
            parameters: operation.operation.parameters ?? [],
            requiresBody: Boolean(operation.operation.requestBody?.required),
            ...(operation.operation.requestBody
              ? { requestBody: operation.operation.requestBody }
              : {}),
          },
          output
        )
      );
      return 0;
    }
    if (group === 'api' && action !== 'call')
      throw new CliError(
        'Use: api list [filter], api describe <operation>, or api call <operation>'
      );
    if (
      isRisky(operation) &&
      !args.yes &&
      !(await runtime.confirm(`Run risky ${operation.method.toUpperCase()} ${operation.path}?`))
    ) {
      throw new CliError('Operation cancelled');
    }
    const body = await readJsonBody(
      args,
      runtime,
      Boolean(operation.operation.requestBody?.required)
    );
    const request = buildRequest(operation, args.params);
    if (args.adminKey) request.headers.set('x-admin-key', args.adminKey);
    if (body) request.headers.set('content-type', 'application/json');
    if (args.all) {
      if (operation.method !== 'get')
        throw new CliError('--all can only be used with GET operations');
      if (body) throw new CliError('--all cannot be used with a request body');
      runtime.stdout(
        formatOutput(
          await fetchAllPages(baseUrl, operation, args.params, request.headers, runtime.fetch),
          output,
          args.showSecrets
        )
      );
      return 0;
    }
    const response = await runtime.fetch(`${baseUrl}${request.url}`, {
      method: operation.method.toUpperCase(),
      headers: request.headers,
      body,
    });
    const responseText = await response.text();
    if (!response.ok) {
      runtime.stderr(`HTTP ${response.status}: ${responseText}\n`);
      return 1;
    }
    if (!responseText) return 0;
    try {
      runtime.stdout(formatOutput(JSON.parse(responseText) as Json, output, args.showSecrets));
    } catch {
      runtime.stdout(`${responseText}\n`);
    }
    return 0;
  } catch (error) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError(error instanceof Error ? error.message : String(error), 1);
    runtime.stderr(`${cliError.message}\n`);
    return cliError.exitCode;
  }
}
