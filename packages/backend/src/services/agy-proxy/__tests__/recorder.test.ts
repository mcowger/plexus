import { afterEach, beforeEach, describe, expect, it, type Mock, mock, spyOn } from 'bun:test';

import type { UsageRecord } from '../../../types/usage';
import { DebugManager } from '../../observability/debug-manager';
import { UsageStorageService } from '../../observability/usage-storage';
import { createInferenceRecorder } from '../recorder';
import type { ProxiedRequestInfo, RequestRecording } from '../types';

const HOST = 'daily-cloudcode-pa.googleapis.com';
const STREAM_PATH = '/v1internal:streamGenerateContent?alt=sse';
const UNARY_PATH = '/v1internal:generateContent';

const enc = new TextEncoder();

const requestEnvelope = {
  project: 'proj-1',
  requestId: 'agent/42',
  model: 'gemini-3.5-flash-high',
  userAgent: 'antigravity',
  requestType: 'agent',
  request: {
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } },
  },
};
const requestText = JSON.stringify(requestEnvelope);

const streamEvents = [
  {
    response: {
      candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }],
      usageMetadata: { promptTokenCount: 999, candidatesTokenCount: 1 },
      modelVersion: 'gemini-3.5-flash-high-001',
    },
  },
  {
    response: {
      candidates: [{ content: { role: 'model', parts: [{ text: 'lo' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 100,
        cachedContentTokenCount: 20,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 7,
        totalTokenCount: 112,
      },
      modelVersion: 'gemini-3.5-flash-high-001',
    },
  },
];

/** Wire SSE text: CRLF line endings, `{"response": ...}` envelope on every event. */
const sseWire = streamEvents.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join('');

const unaryResponse = {
  response: {
    candidates: [
      { content: { role: 'model', parts: [{ text: 'hi there' }] }, finishReason: 'STOP' },
    ],
    usageMetadata: {
      promptTokenCount: 50,
      candidatesTokenCount: 3,
      thoughtsTokenCount: 2,
      totalTokenCount: 55,
    },
    modelVersion: 'gemini-3.5-flash-high-001',
  },
};
const unaryText = JSON.stringify(unaryResponse);

function info(path: string, headers: Record<string, string> = {}): ProxiedRequestInfo {
  return {
    host: HOST,
    method: 'POST',
    path,
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    sourceIp: '10.0.0.5',
  };
}

function splitBytes(text: string, size: number): Uint8Array[] {
  const bytes = enc.encode(text);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.byteLength; i += size) {
    chunks.push(bytes.subarray(i, i + size));
  }
  return chunks;
}

function startRecording(
  storage: UsageStorageService,
  path: string,
  headers: Record<string, string> = {}
): RequestRecording {
  const recording = createInferenceRecorder(storage)(info(path, headers));
  if (!recording) throw new Error('expected a recording for inference traffic');
  return recording;
}

describe('createInferenceRecorder', () => {
  let storage: UsageStorageService;
  let emitStartedAsync: Mock<UsageStorageService['emitStartedAsync']>;
  let registerInFlight: Mock<UsageStorageService['registerInFlight']>;
  let saveRequest: Mock<UsageStorageService['saveRequest']>;
  let saveError: Mock<UsageStorageService['saveError']>;
  let saveDebugLog: Mock<UsageStorageService['saveDebugLog']>;

  beforeEach(() => {
    storage = new UsageStorageService();
    emitStartedAsync = spyOn(storage, 'emitStartedAsync').mockImplementation(() => {});
    spyOn(storage, 'emitUpdatedAsync').mockImplementation(() => {});
    registerInFlight = spyOn(storage, 'registerInFlight').mockImplementation(() => {});
    spyOn(storage, 'deregisterInFlight').mockImplementation(() => {});
    saveRequest = spyOn(storage, 'saveRequest').mockImplementation(async () => {});
    saveError = spyOn(storage, 'saveError').mockImplementation(async () => {});
    saveDebugLog = spyOn(storage, 'saveDebugLog').mockImplementation(async () => {});
    DebugManager.getInstance().setStorage(storage);
  });

  afterEach(() => {
    DebugManager.getInstance().setEnabled(false);
    DebugManager.getInstance().resetForTesting();
    mock.restore();
  });

  function savedRecord(): UsageRecord {
    expect(saveRequest).toHaveBeenCalledTimes(1);
    return saveRequest.mock.calls[0]?.[0] as UsageRecord;
  }

  function savedDebugLog(): Record<string, unknown> {
    expect(saveDebugLog).toHaveBeenCalledTimes(1);
    return saveDebugLog.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
  }

  it('records a streamed SSE response with usage, model, and zero costs', async () => {
    const recording = startRecording(storage, STREAM_PATH);
    recording.onRequestBody(enc.encode(requestText));
    recording.onResponseHead(200, new Headers({ 'content-type': 'text/event-stream' }));
    for (const chunk of splitBytes(sseWire, 37)) recording.onResponseChunk(chunk);
    await recording.finish();

    const record = savedRecord();
    expect(record.apiKey).toBe('[Passthru]');
    expect(record.provider).toBe('antigravity');
    expect(record.isStreamed).toBe(true);
    expect(record.requestPath).toBe(STREAM_PATH);
    expect(record.selectedModelName).toBe('gemini-3.5-flash-high');
    expect(record.incomingModelAlias).toBe('gemini-3.5-flash-high');
    expect(record.reasoningEffort).toBe('high');
    expect(record.upstreamModel).toBe('gemini-3.5-flash-high-001');
    expect(record.finishReason).toBe('stop');
    expect(record.responseStatus).toBe('success');

    // Usage comes from the last usageMetadata: input = prompt - cached, reasoning = thoughts.
    expect(record.tokensInput).toBe(80);
    expect(record.tokensOutput).toBe(5);
    expect(record.tokensCached).toBe(20);
    expect(record.tokensReasoning).toBe(7);

    expect(record.costInput).toBe(0);
    expect(record.costOutput).toBe(0);
    expect(record.costCached).toBe(0);
    expect(record.costCacheWrite).toBe(0);
    expect(record.costTotal).toBe(0);
    const expectedBytes = enc.encode(sseWire).byteLength;
    expect(record.responseBytes).toBe(expectedBytes);
    expect(record.semanticBytes).toBe(expectedBytes);
    expect(registerInFlight).toHaveBeenCalledWith(
      record.requestId,
      expect.any(Object),
      null,
      true,
      {
        provider: 'antigravity',
        model: null,
        incomingApiType: 'raw',
        outgoingApiType: 'raw',
        isPassthrough: false,
      }
    );
    expect(saveError).not.toHaveBeenCalled();
  });

  it('extracts usage, model, and finish reason from a gzipped unary response', async () => {
    const recording = startRecording(storage, UNARY_PATH);
    recording.onRequestBody(enc.encode(requestText));
    recording.onResponseHead(200, new Headers({ 'content-encoding': 'gzip' }));
    recording.onResponseChunk(Bun.gzipSync(enc.encode(unaryText)));
    await recording.finish();

    const record = savedRecord();
    expect(record.isStreamed).toBe(false);
    expect(record.selectedModelName).toBe('gemini-3.5-flash-high');
    expect(record.upstreamModel).toBe('gemini-3.5-flash-high-001');
    expect(record.finishReason).toBe('stop');
    expect(record.tokensInput).toBe(50);
    expect(record.tokensOutput).toBe(3);
    expect(record.tokensReasoning).toBe(2);
    expect(record.responseStatus).toBe('success');
  });

  it('captures the wire request and base64 gzipped unary response when debug capture is enabled', async () => {
    DebugManager.getInstance().setEnabled(true);
    const gzipped = Bun.gzipSync(enc.encode(unaryText));
    const recording = startRecording(storage, UNARY_PATH);
    recording.onRequestBody(enc.encode(requestText));
    recording.onResponseHead(200, new Headers({ 'content-encoding': 'gzip' }));
    recording.onResponseChunk(gzipped);
    await recording.finish();

    const log = savedDebugLog();
    expect(log.rawRequest).toBe(requestText);
    expect(log.transformedRequest).toBe(requestText);
    expect(log.rawResponse).toEqual({
      encoding: 'base64',
      data: Buffer.from(gzipped).toString('base64'),
      byteLength: gzipped.byteLength,
      contentEncoding: 'gzip',
    });
    expect(savedRecord().tokensInput).toBe(50);
  });

  it('captures the exact streamed wire text, including the response envelope and CRLF', async () => {
    DebugManager.getInstance().setEnabled(true);
    const recording = startRecording(storage, STREAM_PATH);
    recording.onRequestBody(enc.encode(requestText));
    recording.onResponseHead(200, new Headers({ 'content-type': 'text/event-stream' }));
    for (const chunk of splitBytes(sseWire, 53)) recording.onResponseChunk(chunk);
    await recording.finish();

    const log = savedDebugLog();
    expect(log.rawResponse).toBe(sseWire);
    expect(sseWire).toContain('data: {"response":{');
    expect(sseWire).toContain('\r\n\r\n');
    expect(savedRecord().tokensReasoning).toBe(7);
  });

  it('returns null for non-inference traffic so it is forwarded unrecorded', () => {
    const begin = createInferenceRecorder(storage);
    expect(begin(info('/v1internal:loadCodeAssist'))).toBeNull();
    expect(begin({ ...info(STREAM_PATH), method: 'GET' })).toBeNull();
    expect(emitStartedAsync).not.toHaveBeenCalled();
  });

  it('saves the decoded provider error body for a gzipped 429 response', async () => {
    const errorBody = {
      error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' },
    };
    const recording = startRecording(storage, UNARY_PATH);
    recording.onRequestBody(enc.encode(requestText));
    recording.onResponseHead(
      429,
      new Headers({ 'content-type': 'application/json', 'content-encoding': 'gzip' })
    );
    recording.onResponseChunk(Bun.gzipSync(enc.encode(JSON.stringify(errorBody))));
    await recording.finish();

    expect(saveError).toHaveBeenCalledTimes(1);
    const [requestId, error, details] = saveError.mock.calls[0] ?? [];
    expect(requestId).toBe(savedRecord().requestId);
    expect((error as Error).message).toBe('Upstream HTTP 429');
    expect(details).toMatchObject({
      apiType: 'raw',
      provider: 'antigravity',
      path: UNARY_PATH,
      statusCode: 429,
      providerResponse: errorBody,
    });
    expect(savedRecord().responseStatus).toBe('HTTP 429');
  });

  it('marks a client abort as cancelled without saving an error', async () => {
    const recording = startRecording(storage, STREAM_PATH);
    recording.onRequestBody(enc.encode(requestText));
    recording.onResponseHead(200, new Headers({ 'content-type': 'text/event-stream' }));
    const chunk = enc.encode(`data: ${JSON.stringify(streamEvents[0])}\r\n\r\n`);
    recording.onResponseChunk(chunk);
    await recording.fail('cancelled');

    const record = savedRecord();
    expect(record.responseStatus).toBe('cancelled');
    expect(record.responseBytes).toBe(chunk.byteLength);
    expect(record.semanticBytes).toBe(chunk.byteLength);
    expect(saveError).not.toHaveBeenCalled();
  });
});
