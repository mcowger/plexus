# Plexus CLI

`@mcowger/plexus-cli` is a Bun-powered command-line client for the Plexus
management API. It discovers the target server's OpenAPI document at runtime,
so documented management operations are available without a CLI update.

## Install or run

Run once with Bun:

```bash
bunx @mcowger/plexus-cli api list
```

Or install the `plexus-cli` command globally:

```bash
bun install -g @mcowger/plexus-cli
plexus-cli --help
```

## Connect to Plexus

Set the target URL and management key. The local Plexus dev stack defaults to
`password`; use a real admin key for non-local instances.

```bash
export PLEXUS_URL="http://localhost:<PORT>"
export PLEXUS_ADMIN_KEY=password

plexus-cli status
plexus-cli providers list
plexus-cli test-route my-alias --key my-key
plexus-cli logs recent --limit 50
plexus-cli logs tail
plexus-cli api list
```

Use `--url` and `--admin-key` to override the environment for one invocation, and `--json`, `--yaml`, or `--table` (`-o`) to control output format.

Run `plexus-cli --version` to print the CLI version, and `plexus-cli <command> --help` (or `<command> <action> --help`) for the body fields and merge rules of a command.

`test-route` previews routing without inference. Pass a configured Plexus key name, not its secret. The result is a live snapshot; random selection may differ on a later request.

Resource `update` commands send deep-merge `PATCH` requests (`?merge=deep`) so you only need to pass the fields you are changing: map fields merge key-by-key, arrays replace, and `null` removes a field or map entry. `put`/`create` replace the whole record. Use `--merge replace` to opt out of deep merge, or add one provider model directly:

```bash
plexus-cli providers add-model neuralwatt bison-1 \
  --body '{"type":"decisions","access_via":["systemone"]}'
plexus-cli providers remove-model neuralwatt bison-1
```

Read output redacts credential fields as `[REDACTED]` unless `--show-secrets` is passed. Write bodies containing that literal are rejected before the request is sent.

## Agent guidance

Print the packaged skill for complete operational and safety guidance:

```bash
plexus-cli skill > SKILL.md
```

The skill covers discovery, JSON request bodies, paginated reads, debug traces,
errors, system logs, and runtime logging/debug configuration.
