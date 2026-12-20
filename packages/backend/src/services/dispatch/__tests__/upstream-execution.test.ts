import { expect, test } from 'bun:test';

import { executeUpstreamRequest } from '../upstream-execution';

const events = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n';

test('decodes compressed provider events and rejects a truncated gzip even with valid HTTP framing', async () => {
  const compressed = Bun.gzipSync(events);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const truncated = new URL(request.url).pathname === '/truncated';
      return new Response(truncated ? compressed.subarray(0, -18) : compressed, {
        status: 206,
        headers: {
          'content-type': 'text/event-stream',
          'content-encoding': 'gzip',
          'retry-after': '10',
        },
      });
    },
  });
  try {
    const response = await executeUpstreamRequest(server.url.href, {}, {});
    expect(response.status).toBe(206);
    expect(response.headers.get('retry-after')).toBe('10');
    expect(response.headers.has('content-encoding')).toBe(false);
    expect(response.headers.has('content-length')).toBe(false);
    expect(await response.text()).toBe(events);

    const truncated = await executeUpstreamRequest(`${server.url.origin}/truncated`, {}, {});
    await expect(truncated.text()).rejects.toThrow();
  } finally {
    await server.stop(true);
  }
});
