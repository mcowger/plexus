import { encode } from 'eventsource-encoder';
import { FastifyInstance } from 'fastify';

import { gracefulShutdown } from '../../services/runtime/graceful-shutdown';
import { getRecentLogsPage, logEmitter } from '../../utils/logger';

export async function registerSystemLogRoutes(fastify: FastifyInstance) {
  fastify.get('/v0/system/logs/recent', async (request, reply) => {
    const query = request.query as { limit?: string; offset?: string; level?: string };
    const limit = Math.max(1, Math.min(parseInt(query.limit || '100', 10) || 100, 1000));
    const offset = Math.max(0, parseInt(query.offset || '0', 10) || 0);
    if (query.level !== undefined && typeof query.level !== 'string') {
      return reply.code(400).send({ error: 'Supply level only once' });
    }
    const page = getRecentLogsPage(limit, offset, query.level);

    return reply.send({
      data: page.data.map((entry) => serializeRecentLog(entry)),
      total: page.total,
      limit,
      offset,
    });
  });

  fastify.get('/v0/system/logs/stream', async (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });

    let cleanedUp = false;
    const listener = (log: any) => {
      if (reply.raw.destroyed) return;
      reply.raw.write(
        encode({
          data: JSON.stringify(log),
          event: 'syslog',
          id: String(Date.now()),
        })
      );
    };

    // Assigned below; onDrain can run its callback (and so cleanup) immediately.
    let stopDrainWatch = () => {};
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      logEmitter.off('log', listener);
      stopDrainWatch();
    };

    logEmitter.on('log', listener);

    // Cleanup on drain, forced shutdown, or client disconnect ('close' fires).
    reply.raw.on('close', cleanup);

    // Endless stream: end it cleanly when the server starts draining so the
    // dashboard reconnects to the next instance instead of holding the drain.
    // Unsubscribe first: writing after end() raises ERR_STREAM_WRITE_AFTER_END.
    stopDrainWatch = gracefulShutdown.onDrain(() => {
      cleanup();
      reply.raw.end();
    });

    while (!reply.raw.destroyed && !reply.raw.writableEnded) {
      await new Promise((resolve) => setTimeout(resolve, 10000));
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(
          encode({
            event: 'ping',
            data: 'pong',
            id: String(Date.now()),
          })
        );
      }
    }

    // Cleanup: socket destroyed (client disconnect or server shutdown)
    cleanup();
  });
}

function serializeRecentLog(entry: unknown): unknown {
  const seen = new WeakSet<object>();

  try {
    return JSON.parse(
      JSON.stringify(entry, (_key, value) => {
        if (value instanceof Error) {
          return {
            name: value.name,
            message: value.message,
            stack: value.stack,
          };
        }

        if (typeof value === 'object' && value !== null) {
          if (seen.has(value)) {
            return '[Circular]';
          }
          seen.add(value);
        }

        return value;
      })
    );
  } catch {
    const fallback = entry as Record<string, unknown> | null;
    return {
      level: fallback && typeof fallback.level === 'string' ? fallback.level : 'unknown',
      message:
        fallback && typeof fallback.message === 'string'
          ? fallback.message
          : '[unserializable log entry]',
      timestamp:
        fallback && typeof fallback.timestamp === 'string' ? fallback.timestamp : undefined,
      serialization_error: true,
    };
  }
}
