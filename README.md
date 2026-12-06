<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Plexus: self-hosted LLM and MCP gateway translating OpenAI, Anthropic, and Gemini calls, routing model aliases across subscription and pay-as-you-go target groups, and recording TTFT, throughput, tokens, and cost.">
</p>

<p align="center">
  <a href="docs/INSTALLATION.md">Installation</a> ·
  <a href="docs/CONFIGURATION.md">Configuration</a> ·
  <a href="docs/MCP.md">MCP gateway</a> ·
  <a href="docs/AGY.md">Antigravity proxy</a> ·
  <a href="docs/CUSTOM_QUOTA_CHECKERS.md">Custom quota checkers</a> ·
  <a href="docs/openapi/openapi.yaml">API reference</a> ·
  <a href="docs/TESTING.md">Testing</a> ·
  <a href="https://discord.com/invite/linuxchat">Discord</a> ·
  <a href="https://discord.com/channels/292942011261124608/1503831216095367239">Plexus chat</a>
</p>

Plexus sits between your clients and your AI providers so every tool can speak its preferred protocol while you control translation, routing, quotas, and failover from one self-hosted binary or container. Bring direct API keys, OAuth-backed subscriptions, OpenAI-compatible endpoints, and remote or local MCP servers—without rewriting client code.

## See the control plane

Configure providers, model aliases, keys, and quotas from the embedded web UI, and inspect live throughput, token breakdowns, cost, and wire-level debug traces for every call. The UI follows your system theme, or you can pick light or dark from the top bar.

| **Dashboard**                                                                                            | **Usage analytics**                                                                                        |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| ![Dashboard with live metrics, provider alerts, and concurrency charts](docs/images/dashhome.png)        | ![Usage analytics with requests, concurrency, and token usage charts](docs/images/usage.png)               |
| **Request logs**                                                                                         | **Model aliases**                                                                                          |
| ![Request logs with model, provider, tokens, cost, TTFT, duration, and throughput](docs/images/logs.png) | ![Model aliases mapping virtual model names across ordered provider target groups](docs/images/models.png) |
| **Providers**                                                                                            | **Edit model (light)**                                                                                     |
| ![Providers list with enabled status and protocol pills](docs/images/providers.png)                      | ![Model editor with alias settings and ordered target groups](docs/images/model-editor-light.png)          |

<details>
<summary>Light theme and mobile</summary>

| **Dashboard**                                                        | **Request logs**                                      | **Providers**                                                                                                                                                                               |
| -------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ![Light dashboard with live metrics](docs/images/dashhome-light.png) | ![Light request logs](docs/images/logs-light.png)     | ![Light providers list](docs/images/providers-light.png)                                                                                                                                    |
| **Model aliases**                                                    | **Usage analytics**                                   | **Mobile**                                                                                                                                                                                  |
| ![Light model aliases](docs/images/models-light.png)                 | ![Light usage analytics](docs/images/usage-light.png) | <img src="docs/images/logs-mobile.png" width="180" alt="Request logs on a phone"> <img src="docs/images/models-mobile-light.png" width="180" alt="Model aliases on a phone in light theme"> |

</details>

## How Plexus works

<p align="center">
  <img src="./assets/readme/request-path.svg" width="100%" alt="Architecture diagram showing three paths through Plexus: LLM and media SDKs translated and routed to OAuth subscriptions and APIs, MCP clients proxied to remote or local bunx and uvx servers, and watch-only TLS inspection for Antigravity, backed by SQLite or PostgreSQL.">
</p>

- **Bidirectional protocol translation.** Accept OpenAI Chat Completions (`/v1/chat/completions`) and Responses (`/v1/responses`), Anthropic Messages (`/v1/messages`), native Gemini (`/v1beta/models/*`), embeddings, audio, and images—streaming and tool calls included—regardless of upstream provider format.
- **Ordered target groups & policy routing.** Organize alias targets into priority tiers (for example, `subscription` → `payg` → `backup`) and select healthy providers within each tier by `quota`, `e2e_performance`, `performance`, `latency`, `cost`, `usage`, `in_order`, or `random`, with optional background probing so live traffic never pays exploration latency.
- **Resilience at the provider boundary.** Quarantine failing upstreams with exponential cooldowns, detect and recover stalled streams, enforce per-key spend or token quotas, and apply vision fallthrough when non-vision targets receive images.
- **MCP gateway & encrypted storage.** Proxy upstream HTTP or managed local (`bunx` / `uvx`) MCP servers at `/mcp/:name`, merge multi-server tool sets with prefix isolation at `/mcp/<set>`, and encrypt stored API keys, OAuth tokens, and MCP headers at rest with AES-256-GCM when `ENCRYPTION_KEY` is set.

## Quick start

`ADMIN_KEY` is required for the dashboard and management API. `DATABASE_URL` is optional and defaults to SQLite at `./data/plexus.db`; pass a `postgres://` URI for PostgreSQL.

### 1. Start Plexus

**Docker:**

```bash
docker run -p 4000:4000 \
  -v plexus-data:/app/data \
  -e ADMIN_KEY="your-admin-password" \
  -e ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  ghcr.io/mcowger/plexus:latest
```

**Standalone binary** (self-contained with embedded migrations and web UI from [GitHub Releases](https://github.com/mcowger/plexus/releases/latest)):

```bash
# macOS (Apple Silicon)
curl -fL https://github.com/mcowger/plexus/releases/latest/download/plexus-macos -o plexus
chmod +x plexus
ADMIN_KEY="your-admin-password" ./plexus

# Linux x64 (use plexus-linux-arm64 on ARM64)
curl -fL https://github.com/mcowger/plexus/releases/latest/download/plexus-linux-amd64 -o plexus
chmod +x plexus
ADMIN_KEY="your-admin-password" ./plexus
```

<details>
<summary>Windows x64 (PowerShell)</summary>

```powershell
Invoke-WebRequest -Uri "https://github.com/mcowger/plexus/releases/latest/download/plexus.exe" -OutFile "plexus.exe"
$env:ADMIN_KEY = "your-admin-password"
$env:DATABASE_URL = "sqlite://./data/plexus.db"
.\plexus.exe
```

</details>

See [Installation](docs/INSTALLATION.md) for Docker Compose, graceful `SIGUSR1` request draining, source builds, and Windows troubleshooting.

### 2. Configure & send a request

Open `http://localhost:4000`, add a provider (or sign in to an [OAuth provider](docs/CONFIGURATION.md#oauth-providers)), create a client API key, and map a model alias such as `fast`. Then point any OpenAI-, Anthropic-, or Gemini-compatible client at Plexus:

```bash
curl -X POST http://localhost:4000/v1/chat/completions \
  -H "Authorization: Bearer sk-plexus-my-key" \
  -H "Content-Type: application/json" \
  -d '{"model": "fast", "messages": [{"role": "user", "content": "Hello!"}]}'
```

All runtime settings live in the database and can be managed from the **Admin UI**, the `/v0/management/*` REST endpoints, the `/mcp/plexus` management MCP server, or [`@mcowger/plexus-cli`](packages/cli/README.md) (`bunx @mcowger/plexus-cli api list`). See [Configuration](docs/CONFIGURATION.md) for the full operating model.

## Watch-only proxy for Antigravity (agy)

Some clients cannot be pointed at a gateway: Google Antigravity (`agy`) signs in with your own Google account, and its gateway mode turns that sign-in off. Plexus can instead sit in the path as a transparent TLS proxy and log what passes through while the client continues talking directly to Google as itself.

- **Nothing is modified.** Request and response bodies, credentials, and application headers pass through untouched. Plexus does not translate, retry, cache, reroute, or rotate keys, so `agy` keeps using your own OAuth session without triggering enforcement aimed at gateway or key-rotation tools.
- **Full observability.** Inference calls appear in the request log with model, token usage (including reasoning tokens), finish reason, tool counts, latency, and live throughput. With debug capture enabled, traces retain the exact wire request and response.
- **Off by default, opt-in.** Enable it in **Config → Antigravity Proxy** to choose the bind address and port, download the generated 5-year CA certificate to trust on the client, and rotate the CA whenever needed.
- **Scoped interception with optional TCP pass-through.** By default, only Google hosts (`*.googleapis.com`, `*.googleusercontent.com`, `*.run.app` on port 443) are intercepted and other `CONNECT` requests return `403`. Because `agy` shell tools and remote MCP servers inherit `HTTPS_PROXY`, admins can allowlist client IPs or CIDRs to relay non-Google `CONNECT` targets as opaque TCP tunnels with no TLS termination or recording (link-local destinations such as cloud metadata are never relayed).

```sh
export HTTPS_PROXY=http://<plexus-host>:<port>
cat /etc/ssl/certs/ca-certificates.crt plexus-ca.pem > bundle.pem
export SSL_CERT_FILE=$PWD/bundle.pem
agy
```

The proxy has no authentication, so bind it only to a trusted network. See [Antigravity Proxy](docs/AGY.md) for architecture and setup details.

## Operations & development

### Rekey encrypted secrets

Rotate `ENCRYPTION_KEY` across stored provider credentials, OAuth tokens, and MCP headers:

```bash
ENCRYPTION_KEY="<current-key>" NEW_ENCRYPTION_KEY="<new-key>" ./plexus rekey
```

### Local development

```bash
bun install
bun run dev
bun test
```

The dev port is derived automatically from the git worktree directory name (prefix commands with `mise exec --` when `mise` is not activated in your shell). For a background stack, run `bun run dev:agent --detach` and stop it with `bun run dev:stop`. When `frpc`, `FRPC_SERVER_ADDR`, and `FRPC_AUTH_TOKEN` are present, the dev server provisions a worktree-specific tunnel automatically.

See [Contributing](CONTRIBUTING.md) for development workflows and [Testing](docs/TESTING.md) for the mocking and isolation rules required across Bun test files.

## License

MIT License — see [LICENSE](LICENSE).
