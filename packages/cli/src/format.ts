export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type OutputFormat = 'json' | 'yaml' | 'table';

const MAX_TABLE_CELL_LENGTH = 60;
const PREFERRED_FIRST_COLUMNS = ['id', 'requestId', 'name', 'checkerId', 'provider', 'method'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function yaml(value: unknown, indent = ''): string {
  if (Array.isArray(value)) {
    return value.length === 0
      ? '[]'
      : value.map((item) => `${indent}- ${yaml(item, `${indent}  `)}`).join('\n');
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    return entries.length === 0
      ? '{}'
      : entries
          .map(([key, item]) =>
            item && typeof item === 'object'
              ? `${indent}${key}:\n${yaml(item, `${indent}  `)}`
              : `${indent}${key}: ${yaml(item, `${indent}  `)}`
          )
          .join('\n');
  }
  return JSON.stringify(value) ?? 'null';
}

function normalizeTableRows(value: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    return value.every(isPlainObject) ? value : null;
  }

  if (!isPlainObject(value)) return null;

  // Unwrap paginated responses like { data: [...], total, limit, offset }
  if (Array.isArray(value.data) && value.data.every(isPlainObject)) {
    return value.data;
  }

  // Convert record maps like { openrouter: { ... }, wokey: { ... } } into rows with an `id` column
  const entries = Object.entries(value);
  if (entries.length > 0 && entries.every(([, entry]) => isPlainObject(entry))) {
    return entries.map(([id, entry]) => ({ id, ...(entry as Record<string, unknown>) }));
  }

  return [value];
}

function sortColumns(records: Array<Record<string, unknown>>): string[] {
  const columns = [...new Set(records.flatMap((row) => Object.keys(row)))];
  return columns.sort((left, right) => {
    const leftPriority = PREFERRED_FIRST_COLUMNS.indexOf(left);
    const rightPriority = PREFERRED_FIRST_COLUMNS.indexOf(right);
    if (leftPriority !== -1 && rightPriority !== -1) return leftPriority - rightPriority;
    if (leftPriority !== -1) return -1;
    if (rightPriority !== -1) return 1;
    return left.localeCompare(right);
  });
}

function formatCell(value: unknown): string {
  if (value === undefined || value === null) return '';
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= MAX_TABLE_CELL_LENGTH) return singleLine;
  return `${singleLine.slice(0, MAX_TABLE_CELL_LENGTH - 1)}…`;
}

function table(value: unknown): string {
  const records = normalizeTableRows(value);
  if (!records) return JSON.stringify(value, null, 2);
  if (records.length === 0) return '(empty)';

  const columns = sortColumns(records);
  const cells = records.map((row) => columns.map((column) => formatCell(row[column])));
  const widths = columns.map((column, index) =>
    Math.max(column.length, ...cells.map((row) => (row[index] ?? '').length))
  );
  const line = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join('  ')
      .trimEnd();
  return [line(columns), line(widths.map((width) => '-'.repeat(width))), ...cells.map(line)].join(
    '\n'
  );
}

export const REDACTED = '[REDACTED]';

/** Return the dotted path of the first literal redaction sentinel in a value. */
export function findRedactedPath(value: unknown, path = ''): string | null {
  if (typeof value === 'string') {
    return value === REDACTED ? path || '(root)' : null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const hit = findRedactedPath(value[index], `${path}[${index}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      const hit = findRedactedPath(nested, path ? `${path}.${key}` : key);
      if (hit) return hit;
    }
  }
  return null;
}

// Fields the backend actually uses to authenticate (see ProviderConfigSchema, KeyConfigSchema,
// quota checker option schemas, CompactionHeadroomSchema, MCP server schemas).
const SECRET_FIELDS = new Set(['api_key', 'secret']);
// Checker/headroom options. `apiKey` is only a credential here; usage records use it for a key name.
const SECRET_OPTION_FIELDS = new Set([
  'apiKey',
  'managementApiKey',
  'session',
  'token',
  'authCookie',
  'sessionCookie',
]);
const OPTION_PARENTS = new Set(['options', 'headroom']);
// MCP local-server env values are credentials under arbitrary names, so every value is hidden.
const SECRET_ENV_FIELD = 'env';
// Same list and matching as the backend's sanitizeHeaders (utils/sanitize-headers.ts).
const SENSITIVE_HEADERS = [
  'authorization',
  'x-admin-key',
  'x-auth-token',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'cookie',
];

function redactHeaders(headers: unknown): unknown {
  if (!isPlainObject(headers)) return headers;
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      const lower = name.toLowerCase();
      return [
        name,
        SENSITIVE_HEADERS.some((h) => lower.includes(h)) ? redactStrings(value) : value,
      ];
    })
  );
}

function redactStrings(value: unknown): unknown {
  if (typeof value === 'string') return value === '' ? value : REDACTED;
  if (Array.isArray(value)) return value.map(redactStrings);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactStrings(v)]));
  }
  return value;
}

export function redactSecrets(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, parentKey));
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => {
      if (key === 'headers') return [key, redactHeaders(nested)];
      const secret =
        SECRET_FIELDS.has(key) ||
        key === SECRET_ENV_FIELD ||
        (SECRET_OPTION_FIELDS.has(key) && parentKey !== undefined && OPTION_PARENTS.has(parentKey));
      return [key, secret ? redactStrings(nested) : redactSecrets(nested, key)];
    })
  );
}

export function formatOutput(input: unknown, output: OutputFormat, showSecrets = false): string {
  const value = showSecrets ? input : redactSecrets(input);
  if (output === 'yaml') return `${yaml(value)}\n`;
  if (output === 'table') return `${table(value)}\n`;
  return `${JSON.stringify(value, null, 2)}\n`;
}
