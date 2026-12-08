import type { FastifyRequest } from 'fastify';

import type { VideoIngressFile } from '../../transformers/videos/ingress';

/**
 * `@fastify/multipart` entry: `MultipartFile` (`type: 'file'`, `toBuffer()`, `_buf`)
 * or `MultipartValue` (`type: 'field'`, `value`).
 */
export type MultipartEntry = {
  type?: string;
  fieldname?: string;
  filename?: string;
  mimetype?: string;
  value?: unknown;
  toBuffer?: () => Promise<Buffer>;
  _buf?: unknown;
};

/** Fields collapsed to strings (first occurrence wins) and files with their buffers. */
export type MultipartUpload = {
  fields: Record<string, string>;
  files: VideoIngressFile[];
};

/** Repeated field names arrive as arrays (`MultipartFields`); the first entry wins. */
export function firstMultipartEntry(raw: unknown): unknown {
  return Array.isArray(raw) ? raw[0] : raw;
}

export function isMultipartFileEntry(entry: unknown): entry is MultipartEntry {
  return (
    !!entry &&
    typeof entry === 'object' &&
    ((entry as MultipartEntry).type === 'file' ||
      typeof (entry as MultipartEntry).toBuffer === 'function')
  );
}

export function isMultipartValueEntry(entry: unknown): entry is MultipartEntry {
  return (
    !!entry &&
    typeof entry === 'object' &&
    ((entry as MultipartEntry).type === 'field' || 'value' in entry)
  );
}

/**
 * `@fastify/multipart` is registered with `attachFieldsToBody: true`, so its
 * preValidation hook drains the request and hangs the parsed parts off
 * `request.body` (a `MultipartFields` record) before the route handler runs.
 * Detect that shape so handlers read the upload from the body instead of an
 * already-exhausted `request.parts()` iterator.
 */
export function hasAttachedMultipartFields(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return Object.values(body).some((raw) => {
    const entry = firstMultipartEntry(raw);
    return isMultipartFileEntry(entry) || isMultipartValueEntry(entry);
  });
}

/**
 * `MultipartFile.toBuffer()` caches into `_buf`; the attach hook already awaited
 * it, so this resolves from cache rather than re-reading the `file` stream.
 */
export async function readMultipartFileBuffer(entry: MultipartEntry): Promise<Buffer | undefined> {
  if (typeof entry.toBuffer === 'function') return await entry.toBuffer();
  if (Buffer.isBuffer(entry._buf)) return entry._buf;
  return undefined;
}

/**
 * Collapse either multipart ingress shape (fields attached to the body, or the
 * streaming `request.parts()` iterator) into one record of fields and files.
 */
export async function collectMultipartUpload(request: FastifyRequest): Promise<MultipartUpload> {
  const upload: MultipartUpload = { fields: {}, files: [] };

  const addFile = async (fieldname: string, entry: MultipartEntry) => {
    const data = await readMultipartFileBuffer(entry);
    if (!data) return;
    upload.files.push({
      fieldname,
      filename: entry.filename,
      mimeType: entry.mimetype ?? 'application/octet-stream',
      data,
    });
  };

  if (hasAttachedMultipartFields(request.body)) {
    for (const [name, raw] of Object.entries(request.body as Record<string, unknown>)) {
      const entries = Array.isArray(raw) ? raw : [raw];
      for (const entry of entries) {
        if (isMultipartFileEntry(entry)) {
          await addFile(entry.fieldname ?? name, entry);
        } else if (isMultipartValueEntry(entry)) {
          upload.fields[entry.fieldname ?? name] ??= String(entry.value);
        }
      }
    }
    return upload;
  }

  const parts = (request as FastifyRequest & { parts?: () => AsyncIterable<MultipartEntry> }).parts;
  if (typeof parts !== 'function') return upload;

  for await (const part of parts.call(request)) {
    if (part.type === 'file' && part.fieldname !== undefined) {
      // Every file stream has to be drained for busboy to keep emitting parts.
      await addFile(part.fieldname, part);
    } else if (part.fieldname !== undefined) {
      upload.fields[part.fieldname] ??= String(part.value);
    }
  }

  return upload;
}
