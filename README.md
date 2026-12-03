<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Plexus: one API surface for every LLM provider, with routes from OpenAI, Anthropic, and Gemini requests to model targets.">
</p>

<p align="center">
  <a href="https://discord.com/invite/linuxchat">Discord invite</a> ·
  <a href="https://discord.com/channels/292942011261124608/1503831216095367239">Plexus chat</a> ·
  <a href="docs/openapi/openapi.yaml">API reference</a> ·
  <a href="docs/CONFIGURATION.md">Configuration</a> ·
  <a href="docs/CUSTOM_QUOTA_CHECKERS.md">Custom quota checkers</a> ·
  <a href="docs/INSTALLATION.md">Installation</a> ·
  <a href="docs/TESTING.md">Testing</a>
</p>

Plexus sits in front of your LLM providers so clients can use one consistent API while you choose how requests are translated, routed, observed, and recovered. It supports OpenAI, Anthropic, Gemini, OpenAI-compatible providers, OAuth-backed subscriptions, and streamable HTTP MCP servers.

## Why Plexus

- **Keep client code stable.** Accept OpenAI Chat Completions and Responses, Anthropic Messages, Gemini native requests, embeddings, audio, images, streaming, and tool use.
- **Route on your terms.** Map aliases to one or more targets with `random`, `in_order`, `cost`, `performance`, `latency`, `usage`, `quota`, or `e2e_performance` selection.
- **Operate with evidence.** Inspect request logs, tokens, cost, latency, live throughput, provider health, and per-key quotas from the dashboard.
- **Stay resilient.** Apply exponential cooldowns, fail over failed providers, detect stalled streams, and use vision fallthrough for non-vision targets.

<p align="center">
  <img src="./assets/readme/request-path.svg" width="100%" alt="A request through Plexus: your client, one normalized API surface, policy-aware routing, and an observable response.">
</p>

## Quick start

`ADMIN_KEY` is required for the dashboard and management API. `DATABASE_URL` is optional and defaults to SQLite at `./data/plexus.db`; use a PostgreSQL connection string for production.

### Run with Docker

```bash
docker run -p 4000:4000 \
  -v plexus-data:/app/data \
  -e ADMIN_KEY="your-admin-password" \
  -e ENCRYPTION_KEY="your-generated-hex-key" \
  ghcr.io/mcowger/plexus:latest
```

### Or use a standalone binary

Download a pre-built binary from [GitHub Releases](https://github.com/mcowger/plexus/releases/latest):

```bash
# macOS Apple Silicon
curl -L https://github.com/mcowger/plexus/releases/latest/download/plexus-macos -o plexus
chmod +x plexus
ADMIN_KEY="your-admin-password" ./plexus

# Linux x64
curl -L https://github.com/mcowger/plexus/releases/latest/download/plexus-linux -o plexus
chmod +x plexus
ADMIN_KEY="your-admin-password" ./plexus
```

```powershell
# Windows x64
Invoke-WebRequest -Uri "https://github.com/mcowger/plexus/releases/latest/download/plexus.exe" -OutFile "plexus.exe"
$env:ADMIN_KEY = "your-admin-password"
$env:DATABASE_URL = "sqlite://./data/plexus.db"
.\plexus.exe
```

The binary is self-contained; database migrations and the web dashboard are embedded. See [Installation](docs/INSTALLATION.md) for Docker Compose, Windows troubleshooting, source builds, and environment variables.

### Send a request

Open the dashboard at `http://localhost:4000`, then create/configure an API key and model alias. Send a request:

```bash
curl -X POST http://localhost:4000/v1/chat/completions \
  -H "Authorization: Bearer sk-plexus-my-key" \
  -H "Content-Type: application/json" \
  -d '{"model": "fast", "messages": [{"role": "user", "content": "Hello!"}]}'
```

OAuth providers are configured in the Admin UI. See [Configuration: OAuth providers](docs/CONFIGURATION.md#oauth-providers-pi-ai).

## See the control plane

The dashboard is the operating view: configure providers and aliases, investigate every request, and watch usage and quota health.

| Dashboard                                                                                              | Providers                                                                                            |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| ![Dashboard showing request volume, tokens, cost, and recent activity](docs/images/dashhome.png)       | ![Providers view showing provider status, quota indicators, and controls](docs/images/providers.png) |
| Request logs                                                                                           | Model aliases                                                                                        |
| ![Request logs with model, provider, tokens, cost, latency, and live throughput](docs/images/logs.png) | ![Model aliases with targets, selectors, and routing priorities](docs/images/models.png)             |

## Built for the edges of provider APIs

**Protocol translation** handles OpenAI, Anthropic, Gemini, and compatible formats in both directions, including streaming and tool use. **MCP proxying** isolates sessions for streamable HTTP MCP servers. **Encryption at rest** protects API keys, OAuth tokens, provider secrets, and MCP headers with AES-256-GCM when `ENCRYPTION_KEY` is set. See [Configuration](docs/CONFIGURATION.md) for the full operating model.

## Watch-only proxy for Antigravity (agy)

Some clients can't be pointed at a gateway: Google Antigravity (`agy`) signs in with your own Google account, and its gateway mode turns that sign-in off. Plexus can instead sit in the path as a transparent TLS proxy and log what passes through, with the client still talking to Google as itself.

- **Nothing is modified.** Plexus does not modify any part of a request or response. Bodies, credentials, and application headers go through as received, and Plexus doesn't translate, retry, cache, reroute, or rotate keys. agy keeps using your own OAuth session. Because it only watches, it does none of the things enforcement against key-rotation and gateway tools is aimed at, so it is built not to trigger bans.
- **Full observability.** Inference calls show up in the request log with model, token usage (including reasoning tokens), finish reason, tool counts, latency, and live throughput. With debug capture on, traces hold the exact wire request and response.
- **Off by default, opt-in.** An admin enables it in Config → Antigravity Proxy and picks the bind address and port. Plexus generates a CA (valid 5 years) that you download and trust on the client, and the CA can be rotated from the same page.
- **Limited targets.** The proxy only intercepts Google hosts (`*.googleapis.com`, `*.googleusercontent.com`, `*.run.app` on port 443). Other `CONNECT` requests get a 403 by default.
- **Optional pass-through.** agy's shell tools and remote MCP servers inherit `HTTPS_PROXY` too. An admin can let a list of client IPs or CIDR ranges relay other `CONNECT` targets, on any port, through Plexus as an opaque TCP tunnel, with no TLS termination and no recording. Link-local destinations such as cloud metadata are never relayed; loopback and private networks are.

Point the client at it:

```sh
export HTTPS_PROXY=http://<plexus-host>:<port>
cat /etc/ssl/certs/ca-certificates.crt plexus-ca.pem > bundle.pem
export SSL_CERT_FILE=$PWD/bundle.pem
agy
```

There is no proxy authentication, so anyone who can reach the port can use it; bind it to a trusted network. See [docs/AGY.md](docs/AGY.md) for the design and details.

---

## Admin CLI

Pass a subcommand as the first argument to the binary or `bun run src/index.ts`:

- `rekey` decrypts sensitive fields with the current `ENCRYPTION_KEY` and re-encrypts them with `NEW_ENCRYPTION_KEY`.

```bash
ENCRYPTION_KEY="<current-key>" NEW_ENCRYPTION_KEY="<new-key>" ./plexus rekey
```

---

## Development

```bash
bun install
bun run dev
bun test
```

The dev port is derived from the worktree directory name. Use
`mise exec -- bun run dev` when mise is not activated in your shell. For a
background stack, use `bun run dev:agent --detach` and stop it with
`bun run dev:stop` (prefix both with `mise exec --` when needed). FRP exposure
is optional: when `frpc`, `FRPC_SERVER_ADDR`, and `FRPC_AUTH_TOKEN` are
available, the dev server creates a worktree-specific tunnel and tears it down
with the server.

Tests run on Bun's built-in runner: `bun test` (no flags needed). See [Testing](docs/TESTING.md) for the mocking and isolation rules every test file must follow.

---

## License

MIT License — see [LICENSE](LICENSE).
