# Plan: Antigravity (agy) inference logging through a Plexus proxy

## Goal

Record agy inference traffic in Plexus without changing it. agy keeps signing in with the user's own Google account and talks to Google as usual. Plexus terminates TLS, forwards every request and response unchanged, and records inference calls the same way it records any other request.

No key switching, no translation, no quota enforcement. Plexus only watches.

## Why not Enterprise Gateway mode

Antigravity's [Enterprise Gateway](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/deploy-enterprise-gateway) turns off Google sign-in. The gateway has to call Google with its own credentials (a Vertex service account), billed pay-as-you-go. It can't carry a personal subscription, so it doesn't fit this use case.

## What we verified

All of this was tested against agy 1.5.22 on Bun 1.4.5, using `gemini-4-hydrogen` with `--effort low`.

- agy honors `HTTPS_PROXY` for everything, including inference. The hardcoded inference IP described in [9router#1358](https://github.com/decolua/9router/issues/1358) no longer applies.
- agy trusts a custom CA passed through `SSL_CERT_FILE`. There's no certificate pinning.
- Inference is `POST https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`, authenticated with the user's OAuth token (`Authorization: Bearer ya29…`).
- Request body keys are `project, requestId, request, model, userAgent, requestType`. The Gemini payload sits under `request`.
- Each SSE event is `{"response": {candidates, usageMetadata, modelVersion, responseId}, "traceId", "metadata"}`. Events end in CRLF (`\r\n\r\n`).
- A Bun-only prototype (described below) passed every check:
  - HTTP/2 and HTTP/1.1 through the proxy
  - gzip bytes passed through untouched
  - request bodies streamed upstream intact
  - SSE chunks sent 500 ms apart arrived 500 ms apart
  - agy ran end to end, and the observer captured `{"promptTokenCount":11673,"candidatesTokenCount":3,"totalTokenCount":11676}`

## Bun facts the design depends on

- `Bun.serve({ http2: true })` negotiates HTTP/2 over TLS through ALPN. Supported since 1.4.1 ([release notes](https://bun.com/blog/bun-v1.4.1)). Plexus pins 1.4.5.
- `Bun.serve` takes per-host SNI certs as `tls: [{ serverName, key, cert }]`, but only at startup. `server.reload()` swaps handlers only ("Passing other options … has no effect" in `bun-types` `serve.d.ts`), and there's no SNI callback.
- `server.stop()` without arguments stops accepting connections, closes idle keep-alive connections right away, and closes the rest once their in-flight response completes.
- `server.requestIP(req)` returns the peer address and port.
- `fetch` supports `decompress: false`, `redirect: 'manual'`, and `proxy: false`. Without `proxy: false`, Bun reads `HTTPS_PROXY` from the environment ([fetch docs](https://bun.com/docs/runtime/networking/fetch)).
- Bun has no X.509 generator. `@peculiar/x509` signs through `crypto.subtle`, which Bun implements natively. It pulls in about 18 packages, none native and none with install scripts.

We evaluated `mockttp` and dropped it. It's heavy (graphql, lodash, a native postinstall), and its typings don't match runtime (`getText()` vs `asText()`). `http-mitm-proxy` hasn't been published since 2023 and only speaks HTTP/1.1. We found no Fastify plugin that does forward-proxy interception.

## Design

### Listener

The proxy is optional and off by default. The admin sets the bind host and port (default `0.0.0.0:8899`). Anyone who can reach the port can use it, and that's an accepted risk. There is no proxy auth.

1. `Bun.listen` accepts plain TCP, reads the `CONNECT host:port` line, and answers `HTTP/1.1 200 Connection Established`.
2. Only these targets are intercepted: port 443 on `googleapis.com`, `*.googleapis.com`, `*.googleusercontent.com`, and `*.run.app` (matched on a dot boundary). Any other `CONNECT` gets `HTTP/1.1 403 Forbidden` and the connection closes, with no server or certificate created, unless [pass-through](#pass-through-for-non-google-https) is on and the client is allowed. This keeps the open port from working as a general forward proxy into internal networks. If agy starts using another host, add it to the allowlist (`isAllowedConnectTarget` in `proxy-service.ts`).
3. Plexus terminates TLS for every allowed host. Deciding what to keep happens at recording time.
4. Each host gets an internal `Bun.serve` on an ephemeral loopback port, with `http2: true` and a leaf cert for that host. Plexus creates it on the first `CONNECT` and caches it. The hostname is known from the `CONNECT` line before the TLS handshake starts, which works around the startup-only SNI limit.
5. The front socket and the internal server are piped in both directions, with backpressure handled through `drain`. When either side closes, queued bytes are flushed and the other side is ended too.
6. The front listener maps each loopback peer port to the original client address, so the handler can recover the real source IP through `server.requestIP(req)`.

### Pass-through for non-Google HTTPS

agy's children inherit `HTTPS_PROXY`: shell tools (`curl`, `git`, `npm`), stdio MCP servers, and remote HTTPS MCP servers all send their `CONNECT` to Plexus. With only the allowlist they get a 403. `NO_PROXY` can't fix that, because it excludes hosts one by one and every unlisted host still hits the 403 ([#1128](https://github.com/mcowger/plexus/issues/1128)).

Pass-through is off by default. When an admin turns it on, a `CONNECT` outside the allowlist becomes an opaque TCP relay: Plexus opens the connection and pipes bytes both ways. It doesn't terminate TLS, create a certificate, or record anything, and the Google path is unchanged. It's gated by these rules, checked in order:

1. **Allowed clients.** The client's source address must match an IP or CIDR in `passthroughAllowedClients` (IPv4-mapped IPv6 addresses are matched as IPv4). Enabling with an empty list is rejected, so the listener never relays for everyone, and so is a `/0` range. Anything else gets the same 403.
2. **Destination screening.** Plexus resolves the name itself, drops every address in a blocked range, and connects to the remaining IP literal, never to the name a second time, so a hostname can't be re-resolved into a blocked range. If nothing is left, the client gets 403. A name that doesn't resolve or a connect that fails gets 502. IPv4 addresses are tried first.

Blocked destination ranges: `0.0.0.0/8`, link-local (`169.254.0.0/16` and `fe80::/10`, which covers cloud metadata at `169.254.169.254`), multicast (`224.0.0.0/4`, `ff00::/8`), reserved (`240.0.0.0/4`, includes broadcast), and `::`. Three cloud metadata endpoints that sit inside otherwise reachable ranges are blocked individually: `fd00:ec2::254` (AWS IPv6, in ULA), `100.100.100.200` (Alibaba Cloud, in CGNAT), and `192.0.0.192` (Oracle Cloud). Loopback, RFC1918, CGNAT (Tailscale), and ULA addresses are otherwise deliberately reachable, because agy and its tools are often on the same host or network as Plexus. The destination port is not restricted. Someone on the allowed-client list can therefore reach any TCP service on Plexus's host and network; the allowed-client list is the control that limits who that is.

Each relay is logged at info level with the client and destination (never bodies). Refusals log at debug level. Changing the settings applies to the running listener without a restart, and open relays whose client lost access are closed. There are no per-client tunnel limits or idle timeouts; an idle timeout would cut long-lived MCP streams.

### Forwarding

The internal server's handler calls:

```ts
fetch(`https://${host}${path}${search}`, {
  method: req.method,
  headers: req.headers,
  body: requestBranch,
  decompress: false,
  redirect: 'manual',
  proxy: false,
});
```

It returns `new Response(clientBranch, { status, statusText, headers })`. Both bodies go through `tee()`: one branch goes on unchanged, the other goes to the recorder. Plexus never buffers before forwarding.

### Recording (inference only)

Only `POST …/v1internal:streamGenerateContent` and `…:generateContent` on `*cloudcode-pa.googleapis.com` get recorded. Every other request is forwarded and not recorded. That includes `loadCodeAssist`, `fetchAvailableModels`, `retrieveUserQuotaSummary`, `aicode.googleapis.com`, OAuth, and `play.googleapis.com/log`.

The proxy has its own recorder (`services/agy-proxy/recorder.ts`) that reuses the same pieces `/raw` uses: `UsageStorageService`, `DebugManager`, `DebugLoggingInspector`, and `StallInspector`. It does not share code with `routes/raw-passthrough.ts`, so the `/raw` route is unchanged. Stages: start, request captured, response head, feed chunks, finish or fail.

Field mapping for proxied inference:

| Plexus field                                                     | Source                                                                                                                           |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                                                         | `[Passthru]`                                                                                                                     |
| `sourceIp`                                                       | Original client address from the front listener                                                                                  |
| `provider` / `finalAttemptProvider`                              | Fixed slug for proxy traffic, e.g. `antigravity`                                                                                 |
| `incomingModelAlias`, `selectedModelName`, `finalAttemptModel`   | Request `model`, e.g. `gemini-3.5-flash-high`                                                                                    |
| `upstreamModel`                                                  | Response `modelVersion`                                                                                                          |
| `clientRequestId`                                                | Request `requestId`                                                                                                              |
| `incomingApiType` / `outgoingApiType`                            | `raw`                                                                                                                            |
| `isRaw`, `requestMethod`, `requestPath`                          | As the `/raw` route sets them today. The Logs row already renders `Raw POST /v1internal:…`                                       |
| `messageCount`                                                   | `request.contents.length`                                                                                                        |
| `toolsDefined`                                                   | Count of `request.tools[].functionDeclarations`                                                                                  |
| `reasoningEffort`                                                | `request.generationConfig.thinkingConfig`, through the existing reasoning log helper, or a small mapper if the shape doesn't fit |
| `isStreamed`, `ttftMs`, `durationMs`                             | As the `/raw` route does today                                                                                                   |
| `tokensInput`, `tokensOutput`, `tokensCached`, `tokensReasoning` | Last `usageMetadata`. `thoughtsTokenCount` maps to reasoning                                                                     |
| `toolCallsCount`, `finishReason`                                 | `extractResponseMetadataFromReconstructed` on the reconstructed Gemini response                                                  |
| Costs                                                            | First matching `pricing` rule (see below); 0 when none matches                                                                   |

Usage, model, finish reason, and tool-call counts come from the reconstructed response: strip the `{response: …}` wrapper from each SSE event (after normalizing CRLF), then feed the inner object to the existing `DebugLoggingInspector` Gemini reconstruction (`reconstructGemini`). That reconstruction is stored as the trace's reconstructed response (text, thought parts, function calls).

Debug traces hold wire data, not the reconstruction:

- `rawRequest` and `transformedRequest` are the request body exactly as agy sent it, including the whole Cloud Code envelope (`project`, `requestId`, `request`, `model`, `userAgent`, `requestType`).
- `rawResponse` is the response bytes exactly as Google sent them, including the `{"response": …}` wrapper and CRLF event separators. Capture stops at 10 MB and adds a truncation marker.
- A compressed body (`Content-Encoding`) is stored as `{ encoding: 'base64', data, byteLength, contentEncoding }`, the same shape the `/raw` route uses for non-text bodies, so the bytes stay exact.

Compressed responses are decoded for parsing only, never for forwarding or storage. In the prototype every `application/json` response from `daily-cloudcode-pa` was gzipped, while the SSE stream wasn't. agy hasn't been observed making unary `generateContent` calls, but the recorder handles them: it buffers a compressed body, decodes a copy (`gzip`, `zstd`), and extracts usage, model, and finish reason from it. Compressed error bodies are decoded the same way before `saveError`. An encoding it can't decode (for example `br`) still gets a row and a wire-accurate trace, but no usage. Request bodies are handled the same way if agy ever compresses them.

The rest follows existing behavior:

- Live progress. `emitStartedAsync` when the request arrives, and `registerInFlight` with a `StallInspector` fed from the observer branch, so pending rows show KB and KB/s.
- Debug capture. `DebugManager` start, request, and response metadata, with headers passed through `sanitizeHeaders`. The existing global, alias, provider, and capture-on-error policy applies, using the proxy provider slug and the model alias. The proxy has no key, so the key dimension doesn't apply.
- Errors. For status ≥ 400, `saveError` with the upstream body and headers, so Cloud Code `429 RESOURCE_EXHAUSTED` responses land in the Errors view. A client abort records `cancelled`. If the upstream `fetch` fails, the client gets a 502 and the row records `error`.
- Not applicable. Quotas, concurrency limits, retries, fallback, and translation.

Memory use matches today's `/raw` route for streams: the recorder holds the response chunks for the wire capture, up to 10 MB. Compressed responses are buffered whole for decoding. No size cap can drop usage without telling anyone.

### Pricing

`PATCH /v0/management/agy-proxy` accepts `pricing`: an ordered list of `{ pattern, pricing }`. `pattern` is a regular expression tested against the requested model name; `pricing` is the same object model config uses (`simple`, `defined`, `openrouter`, `per_request`). The first match prices the request through `calculateCosts`. Reasoning tokens bill at the output rate. No match records zero cost with `costSource: default`. Defaults use OpenRouter list prices (`source: openrouter` with a `discount`) at the effective Google AI Pro rate, 95% off for every model (see the comment in `types.ts` for the derivation) for the `gemini-4-{neon,carbon}` families, the flash aliases, and `gemini-3.5-flash-lite`. A final `.*` rule prices every other model, `gemini-4-hydrogen` included, as `google/gemini-4-hydrogen`. OpenRouter prices come from the pricing cache; a slug missing from it records zero cost.

### Certificates

- The CA is ECDSA P-256 and valid for 5 years by default. Plexus generates it on first enable and stores the PEM key and cert with `configService.setSetting`, the same store that holds `debug.captureOnError`.
- All hosts share one leaf key, and each host gets its own leaf cert signed by the CA. Key generation is the expensive part; signing is cheap.
- Leaves are valid for 30 days, and Plexus records each host's expiry. When a `CONNECT` arrives or a timer fires within 7 days of expiry, Plexus:
  1. starts a new per-host `Bun.serve` with a fresh leaf;
  2. points the host's map entry at it, so new tunnels use it;
  3. force-stops the old server (`stop(true)`) without waiting. Bun's `stop(true)` doesn't close an idle `CONNECT` tunnel, so Plexus tracks open tunnels and ends them itself. Clients reconnect through a new `CONNECT`, which lands on the new server.
- Each leaf's `notAfter` is capped at the CA's `notAfter`. Loading a stored CA within 30 days of expiry logs a warning. Plexus doesn't rotate it automatically.
- CA rotation creates a new CA, then force-stops and replaces every per-host server the same way. It doesn't wait for a graceful drain, so rotation can't hang the admin API.

### Admin UI

- Proxy settings: enabled, bind host, port.
- Pass-through: an on/off switch and the allowed-clients list (one IP or CIDR per line). The switch stays disabled until at least one client is saved.
- CA section:
  - download the CA cert chain (PEM);
  - show the fingerprint, creation date, and expiry;
  - rotate, with a warning that every client must trust the new CA before the switch, and the current CA's expiry date in the same warning.
- Client setup snippet:

  ```sh
  export HTTPS_PROXY=http://<plexus-host>:<port>
  # Go replaces the system roots with SSL_CERT_FILE, so pass a bundle.
  cat /etc/ssl/certs/ca-certificates.crt plexus-ca.pem > ~/.config/plexus-agy-bundle.pem
  export SSL_CERT_FILE=~/.config/plexus-agy-bundle.pem
  agy
  ```

  The alternative is installing the CA in the system trust store.

## Implementation steps

1. Recorder: a standalone `services/agy-proxy/recorder.ts` built from the same primitives as `/raw`, leaving `routes/raw-passthrough.ts` untouched.
2. Settings and CA storage through `configService.setSetting`, with management endpoints for read, update, CA download, and rotate. Proxy settings and CA storage use the key-value settings store, and the design needs no new columns, so no schema migration should be needed.
3. Proxy service: `Bun.listen` front, per-host `Bun.serve` terminators, leaf minting and renewal, and the loopback-port → client-IP map. It starts and stops when settings change.
4. Cloud Code adapter: inference path matching, request field mapping, response unwrapping into the Gemini reconstruction.
5. Admin UI for settings, the CA panel, and client setup. Verify with the frontend-testing skill.
6. Tests:
   - Cloud Code request and response mapping, including CRLF events and the last `usageMetadata`;
   - gzip and zstd decoding, and base64 wire storage for compressed bodies;
   - recorder rows, wire-accurate traces, and gzipped unary and error responses;
   - leaf renewal handing off to a new server;
   - SSE pass-through timing;
   - byte-identical request and response bodies through the proxy.
7. Manual check with agy (`--model gemini-4-hydrogen --effort low`) on the Bun version Plexus pins.

## Open items

- Confirm on Bun 1.4.4 (the pinned version). The prototype ran on 1.4.5.
- Bun doesn't support WebSockets or response trailers over HTTP/2. agy didn't use either during testing.
- Brotli and `deflate` responses aren't decoded for parsing. Google has sent gzip for JSON, so this hasn't mattered.
- Memory under `tee()` when a client reads slowly over a long session isn't measured yet.
- Headers go through `fetch`'s normal handling, so hop-by-hop headers get normalized. We haven't diffed headers byte for byte.
- If agy changes hosts, paths, or field names in a future release, the inference matcher and adapter need updating. Unmatched traffic still passes through; it just doesn't get recorded.
