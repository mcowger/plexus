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

export function formatOutput(value: unknown, output: OutputFormat): string {
  if (output === 'yaml') return `${yaml(value)}\n`;
  if (output === 'table') return `${table(value)}\n`;
  return `${JSON.stringify(value, null, 2)}\n`;
}
