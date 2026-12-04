import type { Json } from './format';

export interface PaginatedPage {
  data: Json[];
  total: number;
}

export function getPaginatedData(value: unknown): PaginatedPage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.data) || typeof record.total !== 'number') return undefined;
  return { data: record.data as Json[], total: record.total };
}

export async function paginateAll(options: {
  initialOffset: number;
  initialLimit?: number;
  fetchPage: (offset: number) => Promise<unknown>;
  createError: (message: string, exitCode?: number) => Error;
}): Promise<{ data: Json[]; total: number; limit: number; offset: number }> {
  const allData: Json[] = [];
  let offset =
    Number.isFinite(options.initialOffset) && options.initialOffset >= 0
      ? options.initialOffset
      : 0;
  let total: number | undefined;
  let limit =
    options.initialLimit !== undefined && Number.isFinite(options.initialLimit)
      ? options.initialLimit
      : undefined;

  while (total === undefined || allData.length < total) {
    const raw = await options.fetchPage(offset);
    const page = getPaginatedData(raw);
    if (!page) {
      throw options.createError('--all requires a paginated { data, total } response', 2);
    }
    total = page.total;
    limit ??= page.data.length;
    if (!limit || page.data.length === 0) break;
    allData.push(...page.data);
    offset += page.data.length;
  }

  return { data: allData, total: total ?? allData.length, limit: limit ?? 0, offset: 0 };
}
