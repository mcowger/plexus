import { describe, expect, it } from 'bun:test';

import {
  createCloudCodeSseUnwrapper,
  isInferenceRequest,
  parseCloudCodeRequest,
  summarizeCloudCodeResponse,
  unwrapUnaryCloudCodeResponse,
} from '../cloudcode';

const enc = new TextEncoder();

describe('isInferenceRequest', () => {
  const host = 'daily-cloudcode-pa.googleapis.com';

  it('matches both inference paths with a query string', () => {
    expect(isInferenceRequest(host, 'POST', '/v1internal:streamGenerateContent?alt=sse')).toBe(
      true
    );
    expect(isInferenceRequest(host, 'POST', '/v1internal:generateContent')).toBe(true);
  });

  it('rejects non-inference agy traffic and other hosts', () => {
    expect(isInferenceRequest(host, 'POST', '/v1internal:loadCodeAssist')).toBe(false);
    expect(isInferenceRequest(host, 'POST', '/v1internal:fetchAvailableModels')).toBe(false);
    expect(isInferenceRequest(host, 'GET', '/v1internal:streamGenerateContent?alt=sse')).toBe(
      false
    );
    expect(isInferenceRequest('aicode.googleapis.com', 'POST', '/v1internal:generateContent')).toBe(
      false
    );
    expect(
      isInferenceRequest(
        'cloudcode-pa.googleapis.com.evil.example',
        'POST',
        '/v1internal:generateContent'
      )
    ).toBe(false);
  });
});

describe('parseCloudCodeRequest', () => {
  it('extracts model, client request id, message count, tools, and thinking config', () => {
    const body = {
      project: 'p',
      requestId: 'agent/123',
      model: 'gemini-3.5-flash-high',
      userAgent: 'antigravity',
      requestType: 'agent',
      request: {
        contents: [{ role: 'user' }, { role: 'model' }, { role: 'user' }],
        tools: [
          { functionDeclarations: [{ name: 'a' }, { name: 'b' }] },
          { functionDeclarations: [{ name: 'c' }] },
        ],
        generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } },
      },
    };

    const parsed = parseCloudCodeRequest(enc.encode(JSON.stringify(body)));

    expect(parsed).not.toBeNull();
    expect(parsed?.model).toBe('gemini-3.5-flash-high');
    expect(parsed?.clientRequestId).toBe('agent/123');
    expect(parsed?.messageCount).toBe(3);
    expect(parsed?.toolsDefined).toBe(3);
    expect(parsed?.thinkingConfig).toEqual({ thinkingLevel: 'HIGH', includeThoughts: true });
    expect(parsed?.geminiBody).toEqual(body.request);
  });

  it('returns null for bodies that are not JSON', () => {
    expect(parseCloudCodeRequest(enc.encode('not json'))).toBeNull();
  });
});

describe('createCloudCodeSseUnwrapper', () => {
  const event = (response: unknown) =>
    `data: ${JSON.stringify({ response, traceId: 't', metadata: {} })}\r\n\r\n`;

  it('unwraps CRLF events delivered split at arbitrary byte boundaries', () => {
    const stream = enc.encode(
      event({ candidates: [{ content: { parts: [{ text: 'héllo' }] } }] }) +
        event({ usageMetadata: { promptTokenCount: 5 } }) +
        'data: [DONE]\r\n\r\n'
    );

    // Every split point: the unwrapper must produce the same events regardless of chunking.
    for (let split = 1; split < stream.length; split++) {
      const unwrapper = createCloudCodeSseUnwrapper();
      const out = [
        ...unwrapper.push(stream.slice(0, split)),
        ...unwrapper.push(stream.slice(split)),
      ];
      out.push(...unwrapper.end());
      expect(out).toEqual([
        { candidates: [{ content: { parts: [{ text: 'héllo' }] } }] },
        { usageMetadata: { promptTokenCount: 5 } },
      ]);
    }
  });

  it('flushes a final event that lacks its trailing blank line', () => {
    const unwrapper = createCloudCodeSseUnwrapper();
    const body = `data: ${JSON.stringify({ response: { usageMetadata: { totalTokenCount: 9 } } })}`;
    expect(unwrapper.push(enc.encode(body))).toEqual([]);
    expect(unwrapper.end()).toEqual([{ usageMetadata: { totalTokenCount: 9 } }]);
  });
});

describe('unwrapUnaryCloudCodeResponse', () => {
  it('returns the inner Gemini object from the response envelope', () => {
    const body = { response: { candidates: [], modelVersion: 'gemini-3.5-flash' }, traceId: 'x' };
    expect(unwrapUnaryCloudCodeResponse(enc.encode(JSON.stringify(body)))).toEqual({
      candidates: [],
      modelVersion: 'gemini-3.5-flash',
    });
  });
});

describe('summarizeCloudCodeResponse', () => {
  it('reports tool calls and marks a tool-calling stop as tool_calls', () => {
    const summary = summarizeCloudCodeResponse({
      candidates: [
        {
          finishReason: 'STOP',
          content: { parts: [{ text: 'thinking' }, { functionCall: { name: 'read' } }] },
        },
      ],
    });
    expect(summary).toEqual({ toolCallsCount: 1, finishReason: 'tool_calls' });
  });

  it('keeps a plain stop as stop with no tool calls', () => {
    expect(
      summarizeCloudCodeResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'hi' }] } }],
      })
    ).toEqual({ toolCallsCount: null, finishReason: 'stop' });
  });

  it('returns nulls when there is no candidate', () => {
    expect(summarizeCloudCodeResponse({ usageMetadata: {} })).toEqual({
      toolCallsCount: null,
      finishReason: null,
    });
  });
});
