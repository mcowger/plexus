# MCP Server

Plexus exposes two MCP (Model Context Protocol) server endpoints:

1. **MCP Gateway** at `/mcp/:name` — proxies requests to configured upstream MCP servers.
2. **Plexus Management MCP** at `/mcp/plexus` — an admin-only MCP server for managing Plexus itself.

Both endpoints have independent controls. The Plexus Management MCP at `/mcp/plexus` can be disabled via the toggle on the MCP Servers page. When disabled, `/mcp/plexus` responds with HTTP 418; gateway servers (`/mcp/:name`) are unaffected.

## Authentication

### MCP Gateway (`/mcp/:name`)

The MCP Gateway requires an inference API key passed as a Bearer token or in the `x-api-key` header. Requests are authenticated against the same key store used by the Plexus inference API.

- Missing key → 401
- Invalid key → 401
- Valid key with route access → proxied to the upstream MCP server

### MCP Server Sets (`/mcp/<setName>`)

A set re-exports several configured MCP servers as one MCP server. Each member names a configured server and an optional `prefix` (defaults to the server name with `-` replaced by `_`). Set members are managed via `/v0/management/mcp-sets*`, and they use the same inference API key checks as the gateway.

- `tools/list` merges every enabled member's tools, following all pages. Each tool is exported as `<prefix>_<upstream name>`.
- A member may set `tools` to an allowlist of upstream tool names. Only those tools are listed or callable.
- Prompts and resources are merged the same way; resource URIs are not prefixed.
- A member that fails to connect or list is skipped and logged as a warning. The rest of the set still serves.
- Prefixes that would make an exported name ambiguous across members are rejected when the set is saved.
- Sessions are stateful and held in memory, so sets work on a single Plexus process only. A session is bound to the API key that created it, and is closed on `DELETE`, when its set is saved or deleted, or after 30 idle minutes. A session with an open event stream is not idle.
- Every upstream call made for a set is logged with `server_name` set to the member and `set_name` set to the set.
- Sampling, elicitation and roots requests from a member are forwarded to the client when the client declared the capability. They ride the stream of the tool call that triggered them.
- Editing or deleting a member server does not reconnect sessions that are already open. The credentials and static headers of an open session follow the new config, but its upstream URL is the one it connected with. Reconnect the client, or save the set, to pick up a changed `upstream_url`.
- A server that belongs to a set cannot be deleted until it is removed from the set.

### Plexus Management MCP (`/mcp/plexus`)

The management MCP requires the admin key. Send it in either location:

- `x-admin-key: <ADMIN_KEY>`
- `Authorization: Bearer <ADMIN_KEY>`

Only the server's `ADMIN_KEY` is accepted. An inference API key is rejected with 403, and an MCP OAuth access token carries no management access. A non-empty `x-admin-key` header takes precedence over the bearer token.

- Missing credential → 401
- Wrong credential, or an OAuth access token → 401
- Inference API key → 403
- Valid admin key → request processed

## MCP Gateway Commands

The gateway proxies all MCP protocol messages (JSON-RPC over HTTP POST, GET, DELETE) to the configured upstream server. It does not interpret or modify tool calls. Logs are recorded in the MCP usage storage and viewable in the MCP Logs page.

### Configuring Upstream Servers

Upstream MCP servers are configured on the MCP page. Each server requires:

- **Name** — slug-safe identifier used in the URL path
- **Upstream URL** — the upstream MCP server endpoint
- **Headers** — optional headers forwarded to the upstream server
- **Timeout** — request timeout in milliseconds

Plexus also supports **Local HTTP** MCP servers. For these, Plexus starts a
local process with either `bunx` or `uvx`, waits for it to listen on a local
HTTP port, then proxies `/mcp/:name` to `http://127.0.0.1:<port><path>`.
Admins select the launcher (`bunx` or `uvx`), provide a package name, package
arguments, environment variables, port, and path. Arbitrary commands are not supported.

Each local server receives a stable, server-specific directory through the
`MCP_DATA_DIR` environment variable. Plexus creates the directory before
starting the process with owner-only (`0700`) permissions. Its location is
`$MCP_SERVERS_DATA_DIR/<opaque-server-id>`; when that variable is unset, the
root defaults to `$DATA_DIR/mcp-servers` (or `/app/data/mcp-servers` if
`DATA_DIR` is unset). The environment variable is managed by Plexus and cannot
be overridden in the server's configured environment. The directory contents
survive process and Plexus restarts as long as the root is on durable storage.
The root can be overridden with `MCP_SERVERS_DATA_DIR`; an unset or empty value
uses the `$DATA_DIR/mcp-servers` default. For Docker Compose, the default
`./data:/app/data` bind mount persists the server directories along with Plexus
data. Deleting a local MCP server also deletes its data directory; recreating a
server with the same name starts with a fresh directory.

This provides path separation and private permissions for each server's data
directory; it is not an operating-system sandbox for local MCP packages.
Processes launched by Plexus run with Plexus's OS identity and may access other
files that identity can read. Only run trusted local MCP packages.

Server names must match `[a-z0-9][a-z0-9-_]{1,62}`. The name `plexus` is reserved for the management MCP server and cannot be used as a gateway server name.

### Upstream OAuth

Plexus can sign in to a remote HTTP MCP server and refresh the upstream credentials. Clients still authenticate to Plexus. Plexus does not pass their credentials to the OAuth server or the MCP endpoint.

1. Open the MCP page over HTTPS. Add the remote MCP URL, select **OAuth**, and save the server.
2. Click **Connect**. Plexus discovers the issuer and registers a client if supported. If the issuer requires a pre-registered client, Plexus shows the callback URL and asks for the client ID and secret. It reuses that registration for other servers on the same issuer after sign-in succeeds.
3. Sign in at the issuer. Plexus stores the grant and encrypts it at rest when `ENCRYPTION_KEY` is configured. **Disconnect** clears the grant in Plexus without revoking access at the issuer. Grants and client credentials are not included in portable backups.

For [Google Workspace](https://developers.google.com/workspace/guides/configure-mcp-servers#quick-setup), add a public URL such as `https://gmailmcp.googleapis.com/mcp/v1`. When **Connect** asks for credentials, create a Google Web application client marked **Use this client for an AI-powered agent**, register the callback URL shown in Plexus, then enter the client ID and secret. Leave scopes blank to use the read-only defaults.

## Plexus Management MCP Tools

The management MCP server at `/mcp/plexus` provides domain-oriented tools for inspecting and managing Plexus configuration. Most tools use an `operation` argument to select the action. `plexus_test_route` takes dedicated arguments instead.

### Input Shape

```json
{
  "operation": "list | get | ...",
  "id": "optional-resource-id",
  "category": "optional-settings-category",
  "query": {},
  "body": {},
  "destructive": "acknowledged"
}
```

### Tool results and downloads

Tool results contain one text item with compact JSON (`ok`, `operation`, and `data` or `error`); they do not include `structuredContent`. If the serialized MCP result exceeds 128 KiB, the text instead contains `reason`, `instructions`, and `download` with `url`, the original JSON size in `bytes`, `expiresAt`, and `contentType`. The original result's `isError` is preserved.

The URL contains a credential for that result, so no admin key is needed to download it:

```sh
curl -fsS "$DOWNLOAD_URL" -o result.json
```

Downloads expire after 15 minutes, are held in process memory, and are lost on restart. Storage is capped at 256 MiB; older results may be evicted sooner. A single result larger than 256 MiB returns a `result_too_large` error instead. Anyone with the URL can download the result until it expires or is evicted, so treat the URL as a secret and avoid logging or sharing it. Downloads return 404 for missing, invalid, expired, or evicted credentials. This limit applies only to the Plexus management MCP, not gateway servers.

Plexus omits query strings from its request log. Reverse proxies and other intermediaries may still log the full URL; configure them to suppress or redact query strings on `/mcp/plexus/results/`.

The MCP resource `plexus://management/log-formats` documents debug traces and inference errors, including fields that contain nested JSON strings and sensitive content.

### Destructive Operations

Destructive or high-impact operations (delete, restore, restart, rotate, etc.) require `"destructive": "acknowledged"`. If omitted, the tool call is rejected with a `confirmation_required` error.

### Secret Redaction

All normal responses redact sensitive fields (API keys, secrets, tokens, cookies, sessions, passwords). Secrets are replaced with `[REDACTED]`.

### Available Tools

| Tool                   | Operations                                                                                                               | Description                                                                                                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plexus_config`        | `get`, `export`, `status`                                                                                                | Inspect full Plexus configuration or summary status.                                                                                                                                                                                                                                                  |
| `plexus_provider`      | `list`, `get`, `put`, `create`, `update`, `delete`, `fetch_models`                                                       | Inspect and manage providers and routing configuration.                                                                                                                                                                                                                                               |
| `plexus_pi_catalog`    | `providers`, `models`, `validate_config`                                                                                 | Read pi-ai provider/model IDs and validate configured `pi_ai_provider` / `pi_ai_model_id` references against the merged catalog. `validate_config` reports model IDs that lack a provider mapping as invalid. `models` takes the pi-ai provider ID in `id` and supports an optional `query.q` search. |
| `plexus_model_alias`   | `list`, `get`, `put`, `create`, `update`, `delete`, `delete_all`                                                         | Inspect and manage model aliases, targets, and target groups.                                                                                                                                                                                                                                         |
| `plexus_test_route`    | —                                                                                                                        | Preview route selection for an alias and configured key name without making an inference request.                                                                                                                                                                                                     |
| `plexus_key`           | `list`, `get`, `put`, `create`, `update`, `delete`                                                                       | Inspect and manage inference keys (secrets redacted).                                                                                                                                                                                                                                                 |
| `plexus_quota`         | `list`, `get`, `put`, `create`, `update`, `delete`                                                                       | Inspect and manage user quota definitions.                                                                                                                                                                                                                                                            |
| `plexus_quota_checker` | `types`, `list`, `get`                                                                                                   | Inspect upstream quota checker configuration.                                                                                                                                                                                                                                                         |
| `plexus_usage`         | `list`, `summary`, `delete`, `delete_all`                                                                                | Review request logs and usage summaries; delete individual or bulk usage logs.                                                                                                                                                                                                                        |
| `plexus_debug`         | `state`, `update`, `logs`, `get_log`, `delete_log`, `delete_all_logs`                                                    | Inspect and manage in-memory debug tracing targets (`enabled`, `keys`, `aliases`, `providers`) and stored debug logs.                                                                                                                                                                                 |
| `plexus_mcp_gateway`   | `servers_list`, `list`, `get`, `put`, `create`, `update`, `delete`                                                       | Inspect and manage upstream MCP gateway server configuration.                                                                                                                                                                                                                                         |
| `plexus_settings`      | `get`                                                                                                                    | Get settings by category (failover, cooldown, timeout, stall, exploration, etc.)                                                                                                                                                                                                                      |
| `plexus_system_logs`   | `recent`, `level`, `set_level`, `reset_level`                                                                            | Inspect recent in-memory Plexus system logs from the bounded ring buffer and control the runtime logging level.                                                                                                                                                                                       |
| `plexus_operations`    | `backup`, `restore`, `restart`, `refresh_metadata`, `refresh_catalog`, `list_cooldowns`, `clear_cooldowns`, `reset_logs` | High-impact operational actions, backups/restores, catalog refreshes, cooldown inspection, and log resets. `restart` drains in-flight requests first; pass `body: { "force": true }` to close them immediately.                                                                                       |

### Testing a route

Call `plexus_test_route` with `slug` (the model alias), `keyName` (the configured Plexus key name, not its secret), and optional `apiType` (defaults to `chat`). The result contains `slug`, `keyName`, `apiType`, `selected` (`provider` and `model`), and an ordered `candidates` array including the selected target. Denied or unavailable routes return a tool error. This is a live snapshot; random selection may differ on a later request.

### Prompt Resource

The management MCP server registers a `plexus_management_guide` prompt that MCP clients can request. It describes Plexus, the tool design, destructive acknowledgement, secret redaction, and recommended workflows.

## Enabling / Disabling

The Plexus Management MCP can be toggled from the **MCP Servers** page. The "Plexus Management MCP" row at the top of the server list provides the toggle. When disabled, only `/mcp/plexus` responds with:

```
HTTP 418 I'm a teapot
{
  "error": {
    "message": "Plexus Management MCP is disabled. Enable it on the MCP Servers page.",
    "type": "mcp_disabled"
  }
}
```

The default state is **enabled**.
