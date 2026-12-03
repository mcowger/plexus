/**
 * Pure parsing helpers for Antigravity (agy) Cloud Code traffic. See docs/AGY.md.
 *
 * Inference request body: `{ project, requestId, request: <Gemini body>, model, userAgent, requestType }`.
 * Streamed responses are SSE events whose `data:` payload is `{ response: <Gemini chunk>, traceId, metadata }`.
 * Unary responses use the same `{ response: ... }` wrapper.
 */
import { z } from 'zod';

const CLOUDCODE_HOST = /(^|[.-])cloudcode-pa\.googleapis\.com$/;
const INFERENCE_PATHS: Record<string, true> = {
  '/v1internal:streamGenerateContent': true,
  '/v1internal:generateContent': true,
};

const CloudCodeRequestSchema = z.object({
  model: z.string().optional(),
  requestId: z.string().optional(),
  request: z
    .looseObject({
      contents: z.array(z.unknown()).optional(),
      tools: z
        .array(z.looseObject({ functionDeclarations: z.array(z.unknown()).optional() }))
        .optional(),
      generationConfig: z.looseObject({ thinkingConfig: z.looseObject({}).optional() }).optional(),
    })
    .optional(),
});

const ResponseEnvelopeSchema = z.looseObject({ response: z.looseObject({}) });

const GeminiChunkSchema = z.looseObject({
  candidates: z
    .array(
      z.looseObject({
        finishReason: z.string().optional(),
        content: z
          .looseObject({
            parts: z.array(z.looseObject({ functionCall: z.unknown().optional() })).optional(),
          })
          .optional(),
      })
    )
    .optional(),
});

export interface CloudCodeRequest {
  model: string | null;
  clientRequestId: string | null;
  messageCount: number;
  toolsDefined: number;
  thinkingConfig: Record<string, unknown> | null;
  /** The Gemini payload found under `request`. */
  geminiBody: Record<string, unknown> | null;
}

export interface CloudCodeResponseSummary {
  toolCallsCount: number | null;
  finishReason: string | null;
}

export interface CloudCodeSseUnwrapper {
  /** Feeds raw bytes; returns the inner Gemini objects of every event completed by this chunk. */
  push(chunk: Uint8Array): Record<string, unknown>[];
  /** Ends the stream; flushes a final event that lacked its trailing blank line. */
  end(): Record<string, unknown>[];
}

/** True for `POST https://*.cloudcode-pa.googleapis.com/v1internal:(stream)?generateContent`, query ignored. */
export function isInferenceRequest(host: string, method: string, path: string): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  if (!CLOUDCODE_HOST.test(host.toLowerCase())) return false;
  const queryIndex = path.indexOf('?');
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  return INFERENCE_PATHS[pathname] === true;
}

/** Parses an agy inference request body. Returns null when the bytes are not a recognised request. */
export function parseCloudCodeRequest(bytes: Uint8Array): CloudCodeRequest | null {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  const parsed = CloudCodeRequestSchema.safeParse(json);
  if (!parsed.success) return null;

  const { model, requestId, request } = parsed.data;
  let toolsDefined = 0;
  for (const tool of request?.tools ?? []) {
    toolsDefined += tool.functionDeclarations?.length ?? 0;
  }

  return {
    model: model || null,
    clientRequestId: requestId || null,
    messageCount: request?.contents?.length ?? 0,
    toolsDefined,
    thinkingConfig: request?.generationConfig?.thinkingConfig ?? null,
    geminiBody: request ?? null,
  };
}

/** Strips the `{ response: ... }` envelope. Values without it are returned as the Gemini object. */
function unwrapEnvelope(json: unknown): Record<string, unknown> | null {
  const envelope = ResponseEnvelopeSchema.safeParse(json);
  if (envelope.success) return envelope.data.response;
  const chunk = GeminiChunkSchema.safeParse(json);
  return chunk.success ? chunk.data : null;
}

/** Parses a unary (non-SSE) agy response body and returns the inner Gemini object, or null. */
export function unwrapUnaryCloudCodeResponse(bytes: Uint8Array): Record<string, unknown> | null {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  return unwrapEnvelope(json);
}

function parseSseEvent(block: string): Record<string, unknown> | null {
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join('\n').trim();
  if (!payload || payload === '[DONE]') return null;
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return null;
  }
  return unwrapEnvelope(json);
}

/**
 * Incremental SSE unwrapper. Handles CRLF line endings, events split across chunks
 * (including a CR at the end of one chunk and its LF at the start of the next), and
 * multi-byte UTF-8 sequences split across chunks.
 */
export function createCloudCodeSseUnwrapper(): CloudCodeSseUnwrapper {
  const decoder = new TextDecoder();
  let pending = '';

  const drain = (out: Record<string, unknown>[]): void => {
    let boundary = pending.indexOf('\n\n');
    while (boundary !== -1) {
      const inner = parseSseEvent(pending.slice(0, boundary));
      if (inner) out.push(inner);
      pending = pending.slice(boundary + 2);
      boundary = pending.indexOf('\n\n');
    }
  };

  return {
    push(chunk) {
      pending = (pending + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
      const out: Record<string, unknown>[] = [];
      drain(out);
      return out;
    },
    end() {
      pending = (pending + decoder.decode()).replace(/\r\n/g, '\n');
      const out: Record<string, unknown>[] = [];
      drain(out);
      const rest = parseSseEvent(pending);
      pending = '';
      if (rest) out.push(rest);
      return out;
    },
  };
}

/**
 * Tool-call count and normalized finish reason from a reconstructed Gemini response
 * (first candidate). Finish reasons are lowercased; a tool call turns `stop` into `tool_calls`.
 */
export function summarizeCloudCodeResponse(reconstructed: unknown): CloudCodeResponseSummary {
  const chunk = GeminiChunkSchema.safeParse(reconstructed);
  const candidate = chunk.success ? chunk.data.candidates?.[0] : undefined;
  if (!candidate) return { toolCallsCount: null, finishReason: null };

  const toolCalls = (candidate.content?.parts ?? []).filter(
    (part) => part.functionCall !== undefined
  ).length;

  let finishReason = candidate.finishReason ? candidate.finishReason.toLowerCase() : null;
  if (toolCalls > 0 && (finishReason === null || finishReason === 'stop')) {
    finishReason = 'tool_calls';
  }

  return { toolCallsCount: toolCalls > 0 ? toolCalls : null, finishReason };
}

/**
 * Decodes a Content-Encoding for parsing only. Returns null for an unknown encoding or
 * undecodable (e.g. truncated) data, so callers keep the wire bytes untouched.
 */
export function decodeContentEncoding(
  bytes: Uint8Array,
  encoding: string | null
): Uint8Array | null {
  const name = encoding?.trim().toLowerCase();
  if (!name || name === 'identity') return bytes;
  try {
    switch (name) {
      case 'gzip':
      case 'x-gzip':
        return Bun.gunzipSync(Uint8Array.from(bytes));
      case 'zstd':
        return Bun.zstdDecompressSync(Uint8Array.from(bytes));
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export interface EncodedWireBody {
  encoding: 'base64';
  data: string;
  byteLength: number;
  contentEncoding: string;
}

/**
 * Debug-trace form of a wire body. Plain bodies are stored as UTF-8 text. Compressed bodies
 * are stored as exact base64 bytes, the same shape raw passthrough uses for non-text bodies.
 */
export function formatWireBody(
  bytes: Uint8Array,
  contentEncoding: string | null
): string | EncodedWireBody {
  const name = contentEncoding?.trim().toLowerCase();
  if (!name || name === 'identity') return Buffer.from(bytes).toString('utf8');
  return {
    encoding: 'base64',
    data: Buffer.from(bytes).toString('base64'),
    byteLength: bytes.byteLength,
    contentEncoding: name,
  };
}
