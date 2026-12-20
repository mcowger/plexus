---
name: plexus-cli
description: >-
  Use this skill to inspect or administer a running Plexus instance. Prefer
  Plexus MCP tools when available; they are more efficient than CLI or REST
  calls. Fall back to `bun run plexus-cli` or `plexus-cli`, then plexus-rest-api,
  for live request/debug-trace/error/system-log review and runtime configuration.
---

# Plexus Management CLI

Prefer Plexus MCP tools to call the Management API. When MCP is unavailable
for the target instance or required operation, use `plexus-cli`. The CLI
discovers the running server's public OpenAPI document on each invocation,
so use `api list` and `api describe` when an operation ID is uncertain.

## Preference

1. Use the available Plexus MCP tools first. Confirm they target the intended
   instance and support the required operation. Discover their tool schemas
   rather than guessing tool names or arguments. Do not run CLI commands or
   raw REST calls for an operation MCP can perform.
2. Fall back to the CLI when MCP is unavailable for the target instance or
   does not support the required operation, and either `bun run plexus-cli --help`
   or `plexus-cli --help` succeeds.
3. Use `plexus-rest-api` only when neither MCP nor the CLI is available for
   the required operation, such as SSE streaming unsupported by both.

The setup and command examples below apply to the CLI fallback. With MCP,
use its configured connection; the same secret-handling and runtime-change
precautions apply. Do not switch interfaces to bypass authentication,
validation, or permission errors.

With any interface, never print supplied keys and avoid broad key/config
reads unless the user requested them. Run delete, restore, restart, reset,
clear, rotate, or disable operations only when the user explicitly requested
that action; do not rely on MCP tools to prompt for confirmation.

## Installing or Running `plexus-cli`

Outside a Plexus repo checkout, install or run `@mcowger/plexus-cli` using Bun or npm:

```bash
# Install globally
npm install -g @mcowger/plexus-cli
bun install -g @mcowger/plexus-cli

# Or run on demand without installing
npx @mcowger/plexus-cli --help
bunx @mcowger/plexus-cli --help
```

## Local Dev Setup

Get the active worktree server port; do not derive it manually:

```bash
PORT=$(bun run dev:get:port)
export PLEXUS_URL="http://localhost:$PORT"
```

The standard local dev stack uses `password` as its admin key. This is for
local development only; never assume it for staging or production.

```bash
export PLEXUS_ADMIN_KEY=password
```

Run the checkout-local CLI:

```bash
PLEXUSCLI='bun run plexus-cli'
```

After installation, use `PLEXUSCLI=plexus-cli` instead. Verify access before
making a change:

```bash
$PLEXUSCLI api call getV0ManagementAuthVerify
```

For a remote instance, require `PLEXUS_URL` and `PLEXUS_ADMIN_KEY` from the
user. Never print a supplied key. The CLI redacts the fields Plexus uses to authenticate (`api_key`, key `secret`,
quota-checker credentials, auth header values, and MCP `env` values) unless `--show-secrets` is passed, but
still avoid broad key/config reads unless the user requested them.

## CLI Conventions

Prefer the first-class resource commands for common inspection and edit tasks — they call `/v0/management/*` directly without an extra OpenAPI fetch, and `update` commands automatically send `?merge=deep` so you can pass minimal JSON deltas.

Run `$PLEXUSCLI --version` when reporting a problem. Run
`$PLEXUSCLI <command> --help` or `$PLEXUSCLI <command> <action> --help` for the
request-body fields, required values, and merge behavior of that command.

- `status` — config counts, active cooldowns, and debug state
- `test-model <model_slug> [--provider ID] [--api-type TYPE]` — run the admin UI model test. Omit `--provider` to resolve the slug as an alias through normal routing; pass it to use the direct inference path (`direct/<provider>/<model_slug>`). `--api-type` defaults to `chat` and accepts `messages`, `gemini`, `responses`, `embeddings`, `images`, `decisions`, `speech`, or `oauth`. Output includes `mode` (`direct`/`alias`) and `target` (the exact routing target).
- `test-route <slug> --key NAME [--api-type TYPE]` — preview routing for a configured key name (not its secret), without inference. Results are a live snapshot; random selection can differ on a later request.
- `providers list | get <id> | put|create|update <id> | add-model|remove-model <id> <model> | delete <id> | fetch-models <id>`
- `aliases list | get <id> | put|create|update <id> | delete <id> | delete-all`
- `keys list | get <id> | put|create|update <id> | disable <id> | delete <id>`
- `quotas list | get|put|create|update|delete <id> | status <key> | clear <key> [--quota <q>] | recompute <key> --quota <q>`
- `usage list | summary | delete <requestId>` (supports `--limit`, `--offset`, `--provider`, `--model`, `--key`, `--all`)
- `errors list` (supports `--limit`, `--offset`, `--all`)
- `debug state | on | off | update | logs | get <requestId> | delete <requestId> | clear`
- `logs recent | tail | level [debug|info|warn|error|verbose|silly|reset]` (`tail` streams live SSE logs)
- `cooldowns list | clear [provider] [--model <m>]`
- `mcp-servers list | get|put|create|update|delete|status|start|stop|restart|logs|tools <id>`
- `settings get [category]`

OpenAPI fallback for any other management endpoint:

- `api list [filter]` prints matching management operations (filter matches id, path, summary, or tags).
- `api describe <operationId>` shows parameters and the `requestBody` schema.
  It also accepts command-style aliases: `providers update`, `providers.update`,
  or `updateProvider` resolve to the generated operation ID. Unknown names
  return the closest IDs as suggestions.
- `api call <operationId>` invokes an operation. An operation ID alone is a shorthand for `api call`.

Common flags:

- `--body '{...}'`, `-f / --body-file payload.json`, or JSON on stdin (`--body -`) for writes.
- `--param name=value` for arbitrary query/path parameters (JSON literals are coerced).
- `-o / --output json|yaml|table`, or shorthands `--json`, `--yaml`, `--table`. Non-interactive output defaults to JSON; interactive output defaults to a table (automatically unwrapping `{ data }` lists and `{ [id]: obj }` maps).
- `--all` retrieves every page from paginated list endpoints.
- `--show-secrets` prints credential fields unredacted; use only when the user explicitly needs a secret value.
- `-y / --yes` skips risky-operation confirmation; use only when the user explicitly requested that action.

### Config write semantics

- `put`/`create` sends `PUT` and replaces the whole record. Omit nothing you
  want to keep.
- `update` sends `PATCH ?merge=deep` by default. Object and map fields merge
  key-by-key, so you can send only what changes. Arrays and scalars replace
  wholesale; `null` removes that field or map entry.
- `providers add-model <id> <model> [--body '{...}']` is the safe way to add one
  provider model. It sends `PATCH ?merge=deep` with
  `{"models":{"<model>": <definition>}}`; the body is the model definition only
  and defaults to `{}`. The provider is read first, so a legacy `string[]`
  models list is converted to a map with every existing id preserved.
- `providers remove-model <id> <model>` sends `PATCH ?merge=deep` with
  `{"models":{"<model>":null}}`. A legacy `string[]` models list is read first
  and sent back filtered, preserving every other model in both forms.
- `--merge replace` switches an `update` to a plain `PATCH` (nested maps are
  replaced). `add-model` and `remove-model` require deep merge.

`providers get` and other reads redact credential fields as `"[REDACTED]"`
unless `--show-secrets` is passed. A write body containing that literal is
rejected before the request is sent; omit the field in a deep-merge update, or
re-fetch with `--show-secrets` when you need a full-record round trip.

Example — add a Decisions model and alias without touching existing entries:

```bash
$PLEXUSCLI providers add-model neuralwatt bison-1 \
  --body '{"type":"decisions","access_via":["systemone"]}'

$PLEXUSCLI aliases create bison-1 \
  --body '{"type":"decisions","target_groups":[{"name":"default","selector":"in_order","targets":[{"provider":"neuralwatt","model":"bison-1"}]}]}'
```

### Decisions ingress shape (`POST /v1/decisions`)

The request body is `{model, state, questions}`. `state` is a string, object,
or array. Each question id maps to one of:

- `{type:"noul", instructions}`; optional `criteria` must be
  `{true: <structured>, false: <structured>}`.
- `{type:"choice", instructions, criteria}`; `criteria` is a required map of
  option name to structured prompt or `null` (1–255 options).
- `{type:"score", instructions, criteria}`; `criteria` is a required array of
  2–10 structured prompts.

`instructions` and each criterion are a string, object, or array. There is no
`choices` field — sending it leaves `criteria` missing. `stream` is rejected;
Decisions is buffered-only. Validation errors name the offending field path,
for example `questions.cause.criteria: Invalid input: expected record,
received undefined`.

## Common Read Workflows

### Preview routing for an inference key

To find out where Plexus would send a new request, use `plexus_test_route`
with `{"slug":"support","keyName":"mobile-app","apiType":"messages"}`.
If MCP is unavailable, run:

```bash
$PLEXUSCLI test-route support --key mobile-app --api-type messages --json
```

Use admin credentials and the configured inference key name, never its secret.
Match the client's API type (default `chat`). Unlike `test-model`, this sends
no inference request and consumes no quota.

Report `selected.provider` and `selected.model`. `candidates` lists the first
choice followed by eligible fallbacks under current key policy, quotas,
cooldowns and capacity. Random selection or changing conditions can change
that order. For a past request, check usage by request ID instead.

### Inspect Available Operations

```bash
$PLEXUSCLI api list --output table
$PLEXUSCLI api describe getV0ManagementDebugLogs --output yaml
```

### Review Debug Trace Configuration

Debug capture configuration is in memory and resets when Plexus restarts.
Capture is inclusive: global capture, key targets, alias targets, and provider
targets each independently cause a trace to be captured.

```bash
$PLEXUSCLI api call getV0ManagementDebug
```

### Review Recent Debug Traces

List newest traces, then request the full trace by ID:

```bash
$PLEXUSCLI api call getV0ManagementDebugLogs --param limit=50

$PLEXUSCLI api call getV0ManagementDebugLogsByrequestId \
  --param requestId='<request-id>' \
  --output json
```

Trace payloads and headers can contain customer data or secrets. Report only
the specific redacted fields needed to diagnose the issue.

### Review Inference Errors

```bash
$PLEXUSCLI api call getV0ManagementErrors --param limit=50

# Retrieve every documented error page only when the user needs the full set.
$PLEXUSCLI api call getV0ManagementErrors --all --param limit=100
```

### Review Recent System Logs

```bash
$PLEXUSCLI api call getV0SystemLogsRecent --param limit=100

$PLEXUSCLI api call getV0SystemLogsRecent --all --param limit=100
```

The recent-log endpoint is bounded in memory. It is not a persistent audit
log, and `--all` can only retrieve entries the server still retains.

## Runtime Configuration Workflows

Inspect the current state before changing it. State the intended change to the
user, then send the smallest PATCH/PUT body that satisfies the API.

### Adjust Debug Trace Capture

Enable temporary global capture:

```bash
$PLEXUSCLI api call patchV0ManagementDebug --body '{"enabled":true}'
```

Capture only selected request dimensions while global capture stays off:

```bash
$PLEXUSCLI api call patchV0ManagementDebug \
  --body '{"enabled":false,"keys":["mobile-app"],"aliases":["support"],"providers":["openai"]}'
```

Clear provider targeting and disable global capture after the investigation:

```bash
$PLEXUSCLI api call patchV0ManagementDebug \
  --body '{"enabled":false,"providers":null}'
```

`keys`, `aliases`, and `providers` replace their corresponding target lists;
send `null` or `[]` to clear one. Do not leave broad debug capture enabled
longer than required.

### Adjust Runtime Log Verbosity

Read the current and startup log levels:

```bash
$PLEXUSCLI api call getV0ManagementLoggingLevel
```

Increase temporary detail:

```bash
$PLEXUSCLI api call putV0ManagementLoggingLevel --body '{"level":"debug"}'
```

Valid levels, least to most verbose: `error`, `warn`, `info`, `debug`,
`verbose`, `silly`. The setting is runtime-only and reverts on restart.

Reset it to the startup default only when explicitly requested:

```bash
$PLEXUSCLI api call deleteV0ManagementLoggingLevel --yes
```

## Failure Handling

- If spec discovery fails, confirm the URL with `bun run dev:get:port` locally
  or ask for the remote base URL.
- If an operation ID is unavailable, run `api list`; do not guess a path or
  substitute raw HTTP requests.
- On HTTP validation errors, report the exact response and stop rather than
  guessing a new payload.
- For a 401/403, verify the correct `PLEXUS_ADMIN_KEY` was supplied and do not
  retry with unrelated credentials.
