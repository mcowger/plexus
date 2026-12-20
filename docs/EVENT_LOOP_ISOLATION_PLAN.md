# Proposal: isolate CPU work from the Plexus gateway event loop

Keep one gateway in charge of requests and provider state. Bound the work we do per request first. If large requests still delay unrelated streams, move the expensive CPU work to a small pool of persistent Bun workers.

Status: proposed for Bun 1.5.0, the version pinned in the [Dockerfile](../Dockerfile). The code paths below explain how one request can delay others. We haven't profiled the reported stalls or measured the benefit of workers yet.

## What we're trying to protect

Suppose a provider sends a large error body while 20 healthy streams are forwarding tokens. If Plexus spends 300 ms processing that error synchronously, all 20 streams can pause for 300 ms. The gateway also can't run disconnect handlers, timeout callbacks or health checks during that interval. Wrapping the work in an async function doesn't change that.

The [stall inspector](../packages/backend/src/services/inspectors/stall-inspector.ts) measures upstream progress as observed by Plexus. Its timers run on the same event loop as the parser. A gap in observed progress alone can't tell us whether the provider stopped sending or Plexus stopped reading. Measure local delay separately before attributing stalls to providers.

The primary success metric is the gap between tokens on **unrelated healthy streams**. A large request can take slightly longer if it no longer pauses everyone else.

## Where to measure

- **Ingress.** [Fastify accepts bodies up to 30 MiB](../packages/backend/src/index.ts). Its default JSON parser buffers and parses the body before the [chat handler](../packages/backend/src/routes/inference/chat.ts) runs. Timing only the handler misses that work. A [passthrough path](../packages/backend/src/services/dispatch/request-payload-builder.ts) deep-copies the original body with a JSON round trip. [Upstream execution](../packages/backend/src/services/dispatch/upstream-execution.ts) serializes the payload again.
- **Provider errors.** The [standard attempt](../packages/backend/src/services/dispatch/standard-attempt-request.ts) reads the whole non-2xx body as text. The [dispatcher](../packages/backend/src/services/dispatch/dispatcher.ts) can turn an entire error string into an array of code points to produce a 500-character summary. [Error storage](../packages/backend/src/services/observability/usage-storage.ts) can serialize the provider response and then serialize the enclosing record. A short client message doesn't bound the cost of producing it.
- **HTTP 200 with an SSE error.** The [stream probe](../packages/backend/src/services/probes/stream-probe.ts) holds lifecycle events such as `response.created` so a subsequent `response.failed` can trigger failover before client-visible output. Rechecking the accumulated buffer on each read can turn a long prelude into quadratic work. Parse incrementally and bound the retained bytes and wait time. Preserve the distinction between a retryable prelude and a committed response.
- **Stream completion.** The [debug inspector](../packages/backend/src/services/inspectors/debug-logging.ts) can capture up to 10 MiB per tap, with both raw and transformed taps. It joins chunks and reconstructs responses before forwarding terminal events. Clients can disconnect immediately after `[DONE]` or `response.completed`. Usage accounting needs the snapshot even when we don't persist the full debug body.
- **SQLite.** The [database client](../packages/backend/src/db/client.ts) uses synchronous `bun:sqlite` with a 5-second busy timeout. Lock waits can block the gateway independently of JSON processing. Time serialization separately from the insert.

## What crosses the worker boundary

The gateway owns Fastify, auth, routing, quota decisions, provider admission, upstream connections, stream backpressure, aborts and timeouts. Keep ordinary SSE forwarding there. Passing every token through a queue adds latency and complicates ordering and cancellation.

Workers run bounded computations. Send only the data needed for that job. Return a compact result or bytes the gateway can forward without parsing again.

| Candidate job             | Input                                       | Result                                           |
| ------------------------- | ------------------------------------------- | ------------------------------------------------ |
| Classify a provider error | Bounded error text and provider type        | Reason, short message and retry hints            |
| Reconstruct a response    | Bounded captured SSE text and dialect       | Usage fields and serialized snapshot             |
| Prepare a large payload   | Serialized input and transformation options | Routing metadata and serialized provider payload |

[Bun workers](https://bun.com/docs/runtime/workers) have separate JS heaps and fast message paths for strings and flat objects containing primitives. Nested objects use structured cloning. Sending a 20 MiB string to a worker for `JSON.parse()` and returning the whole object graph could move much of the cost back to the gateway. Include input preparation, message passing and result handling in timings.

[Bun 1.4](https://bun.com/blog/release-notes/bun-v1.4.0) expanded `node:worker_threads` support and reports that Piscina runs. Bun still flags worker termination as experimental. Reuse workers rather than copying the [custom quota checker's](../packages/backend/src/services/quota/custom-checker-runtime.ts) per-call lifecycle. Test the compiled binary as well as source execution.

Workers share the process's CPU and memory budget. They don't protect against process-wide OOM or guarantee spare CPU in a constrained container.

## Queue and failure handling

- Start with one warm worker. Compare two under the same container CPU and memory limits. Account for a separate heap in each worker.
- Cap job count and retained bytes, including in-flight inputs. Enforce limits before posting messages so the runtime's own queue can't grow unchecked.
- Prioritize request-critical jobs over optional trace processing. Drop optional diagnostics first and count drops. If required work can't fit before its deadline, return an explicit overload error before committing the response. Never run the expensive job inline just because the queue is full.
- Include queue wait in the deadline. Remove queued work on disconnect unless accounting still needs it. A cancellation message can't interrupt a synchronous parse. Ignore stale results and keep counting the worker as busy until it finishes or exits.
- On worker failure, settle affected jobs once, release admission slots once and replace the worker. Keep accounting separate from disposable trace work. Drain required writes on shutdown.
- Don't move terminal reconstruction until completion, disconnect and timeout paths agree on who finalizes usage. A missing debug body is acceptable under overload. Missing or duplicate usage is not.

## Why not run several gateways?

[Provider admission](../packages/backend/src/services/runtime/provider-admission.ts) relies on process-local concurrency tracking. Four independent gateways could admit 16 requests against a provider configured for four. [Cooldowns](../packages/backend/src/services/runtime/cooldown-manager.ts), [configuration](../packages/backend/src/services/configuration/config-service.ts) and sticky routing also have local state. Each instance starts background jobs, and management streams only see local events. A shared Postgres database doesn't coordinate those decisions. Horizontal scaling needs a separate design.

## Rollout and decision points

1. Bound error reads and probe work. Remove avoidable copies. Add [event-loop delay sampling](https://bun.com/reference/node/perf_hooks/monitorEventLoopDelay) at 10 ms resolution and report p50, p95, p99 and max in milliseconds. Record stage durations and bytes for the paths above. Use Bun CPU and heap profiles to identify the remaining costs. If healthy streams meet the targets below, stop here.
2. If a CPU-heavy stage still delays healthy streams, pilot one persistent worker for that stage. Track queue depth, retained bytes, queue wait, execution time, rejected jobs and worker restarts. Compare with the bounded single-threaded version. Keep the pool only if it improves healthy-stream latency within the memory budget.
3. Move reconstruction next if terminal frames still correlate with pauses. If ingress dominates instead, intercept large bodies before Fastify's default parser. Preserve auth ordering, body limits, JSON validation and error responses. Keep small requests inline. Choose a size threshold from measured end-to-end costs.
4. If SQLite calls account for the remaining pauses, evaluate a dedicated database owner with explicit write ordering and shutdown draining. Don't give each compute worker its own competing writer. Measure Postgres and PGlite separately.

## Mixed-load acceptance test

Use a controlled provider and a client outside the gateway process. Run 20 healthy streams emitting one token every 50 ms and poll a lightweight management endpoint every 100 ms. Record the healthy-only baseline, then introduce each workload separately and in bursts:

- 1, 5, 15 and 30 MiB requests, plus an over-limit request.
- Large HTML and JSON errors, simultaneous provider failures and long SSE preludes ending in failure.
- Large responses completing together, with debug persistence on and off.
- Queue saturation, client disconnects, worker failure and shutdown with outstanding writes.

Compare the original gateway, bounded parsing alone and bounded parsing with workers under identical resource limits. Measure token arrival at the client and provider emission independently. Check that failover never replays committed output.

Initial targets, not benchmark results:

| Measure                                                    | Target                                                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Event-loop delay                                           | p99 below 25 ms, max below 100 ms                                                      |
| Healthy-stream inter-token gap                             | p99 increase below 50 ms vs. healthy-only baseline                                     |
| Lightweight management endpoint                            | p99 below 100 ms                                                                       |
| False upstream stalls from local delay                     | Zero                                                                                   |
| Missing or duplicate usage records, leaked admission slots | Zero                                                                                   |
| Sustained overload                                         | Queue stays within both caps and process memory stabilizes within the container budget |
