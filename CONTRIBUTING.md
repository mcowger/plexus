# Contributing to Plexus

## Getting Started

```bash
git clone https://github.com/<owner>/plexus.git
cd plexus
bun install
```

Running `bun install` automatically installs git hooks via [Lefthook](https://github.com/evilmartians/lefthook) (the `prepare` script runs `lefthook install`). No extra setup is needed.

## Database Schema Changes

Plexus uses Drizzle ORM with dual-dialect support (SQLite and PostgreSQL). Schema definitions live in:

- `packages/backend/drizzle/schema/sqlite/` -- SQLite table definitions
- `packages/backend/drizzle/schema/postgres/` -- PostgreSQL table definitions

### How to make schema changes

1. Edit the schema `.ts` files in the appropriate dialect directories
2. If adding a **new table**, update the index exports in `packages/backend/drizzle/schema/index.ts`
3. Run `bun run generate-migrations` from the repository root before testing. The name comes from your branch unless you specify `--name <descriptive-name>`.
4. Commit the schema `.ts` files. Leave generated SQL, journals and snapshots uncommitted. Only `mcowger` can include them in a PR. The hook checks the active GitHub CLI account, and CI checks the PR author.
5. PR tests generate missing migrations without pushing them. After merge, CI generates and commits any missing migrations on `main`.

### Why this policy?

Drizzle numbers migrations sequentially. Generating them on `main` keeps separate contributor PRs from both committing the same number.

### What if the pre-commit hook blocks my commit?

The pre-commit hook prevents accidentally committing migration files. If it fires:

```bash
# Remove migration files from your staged changes
git reset HEAD -- packages/backend/drizzle/migrations/ packages/backend/drizzle/migrations_pg/
```

Then commit again with only your schema `.ts` files.

### Skipping hooks

The hooks are skipped automatically when `CI=true` (GitHub Actions). To skip locally in exceptional circumstances:

```bash
LEFTHOOK=0 git commit -m "..."
```

## Drizzle Config Files

The project uses separate Drizzle ORM config files for each database dialect:

- `drizzle.config.sqlite.ts` -- SQLite configuration
- `drizzle.config.postgres.ts` -- PostgreSQL configuration

When running Drizzle Kit commands, specify the appropriate config file with `--config`.

## Automated PR Review

Plexus uses **RevEngine** (`.github/workflows/rev-engine-review.yml`, the `laude-institute/rev-engine` GitHub Action) for automated code reviews:

- RevEngine reviews a non-draft PR once when it's opened, reopened, or marked ready for review. An eyes reaction on the PR shows the review is running. The `rev-engine-attempted` label prevents another automatic attempt even if the run fails or is cancelled.
- Collaborators can comment `/review`, `/review agent`, or `/review recheck` on a PR to start another review; `/review agent` produces a single comment listing every finding for an agent managing the PR.
- Pushing new commits (`synchronize`) schedules an automatic recheck of only the new commits — and only when the latest full review advised "fix, then merge" or "merge and fast-follow". A recheck never triggers another recheck.
- The check fails only when the review advises "not safe to merge" (or the review did not complete); other advice is informational.
- Reviews call the `code-review` Plexus alias over OpenAI chat completions, configured via the `LLM_API_HOST` / `LLM_API_KEY` repository secrets.
- Pull requests from forks get the automatic review too; the action only ever reads PR code.
- The action is vendored in `.github/actions/rev-engine` (upstream `laude-institute/rev-engine`, Apache-2.0, with a pinned reviewer image) — see that directory's README for how to refresh it.

### Manual RevEngine review

RevEngine reviews are optional and are not part of the commit hooks. From the repository root:

- `bun run code:review` reviews the branch's commits against `origin/main` (`rev-engine branch --base origin/main`).

It reviews committed commits only and refuses a dirty working tree — commit first (ask the user if the tree is dirty). Load the `code-review` skill before invoking it. If `rev-engine` is not installed, skip the review without installing it. Do not invoke it automatically during commits.

## Code Style

All code must be formatted with `bun fmt` (Bun 1.4.4+) before committing. Configuration, including `ignorePatterns` for generated and vendored paths, lives in the `[fmt]` section of `bunfig.toml`.

```bash
bun run format          # format everything
bun run format:check    # verify without writing
bun run format:changed  # format only files changed vs. the default branch
```

The pre-commit hook runs `bun fmt --staged`, which formats just the staged files and re-stages them, so you normally don't need to run the formatter by hand.

## Running Tests

From the repo root:

```bash
bun test                    # whole suite, one process
bun test --changed=HEAD     # only tests affected by uncommitted changes
bun test --parallel         # spread files across cores (what CI and the pre-commit hook use)
```

Run plain `bun test` before pushing: it shares one process across all files, so it catches mock and global leaks that `--parallel` hides. Before writing or changing a test, read [docs/TESTING.md](docs/TESTING.md) — it covers how to mock, fake timers and `fetch`, and which patterns leak between files.

The pre-commit hook runs the affected tests automatically (`bun test --parallel --changed=HEAD`).

## Development

### Starting the dev server

```bash
bun run dev
```

This starts the backend (with file watching) and the frontend builder in parallel.
It is the only dev server form: `bun run dev:agent` and Paseo's `dev` service run
the same command.

If you use mise but do not have it activated in your shell, run the same command
through mise:

```bash
mise exec -- bun run dev
```

The port is derived automatically from the worktree directory name, so two
worktrees can run simultaneously without collision. Every entry point uses the
same port for a worktree: `bun run dev`, `dev:agent`, `prep-dev`, `dev:get:port`,
and Paseo (its `dev` service gets the port from `scripts/dev-port-allocator.ts`
via `worktree.servicePorts.portScript`). The port and database are printed at
startup:

```
Starting Plexus Dev Stack...
  PORT:         14641
  DATABASE_URL: sqlite:///tmp/plexus-browsertesting.db
  ADMIN_KEY:    password
```

Override any of these with environment variables:

```bash
PORT=4000 ADMIN_KEY=mysecret bun run dev
```

#### Auto-populated, throwaway data

On start, the dev server fills its own fresh per-worktree database from the first
available source:

1. The saved backup at `.dev-data/backup.tar.gz` (create or refresh it with
   `bun run prep-dev:save`).
2. Staging, when `PLEXUS_STAGING_URL` and `PLEXUS_STAGING_ADMIN_KEY` are set. The
   download is saved as the backup first, so later starts use it.

An existing database is reloaded only when the saved backup is newer than the
last restore. With no source, the server starts with an empty database; run
`bun run populate-dev` for baseline mock fixtures. A database you choose yourself
with `DATABASE_URL` or `PLEXUS_PGLITE_DATA_DIR` is never auto-populated.

The dev database lives in the OS temp directory, one per worktree, and is
disposable: edit or delete anything in it freely. Nothing propagates back to
staging or to the saved backup. Use `bun run prep-dev:reset` to reload the saved
backup or `bun run prep-dev:clear` to empty it.

#### Optional FRP tunnel

When `frpc` is available on `PATH` and both `FRPC_SERVER_ADDR` and
`FRPC_AUTH_TOKEN` are set, the dev server starts an HTTP FRP tunnel after the
local health check passes. The generated subdomain is based on the repository
and worktree names, so each worktree gets its own stable route. For direct dev
processes, the tunnel stops with the dev server; Paseo tears it down when it
stops the managed dev service.

FRP is optional. If `frpc` is not installed, or the required variables are not
set, the dev server runs normally without a tunnel. The project `mise.toml`
declares `frpc` for mise users; run `mise install` once if it is not installed.
Users who do not use mise can install `frpc` separately and put it on `PATH`.

```bash
export FRPC_SERVER_ADDR=your-frps-host
export FRPC_AUTH_TOKEN=your-frps-token
export FRPC_SUBDOMAIN_HOST=dev.home.cowger.us  # optional, display only

mise exec -- bun run dev
```

`FRPC_SERVER_PORT` is optional and defaults to `7000`. `FRPC_SUBDOMAIN_HOST`
is only used to print the full HTTPS URL; frps remains responsible for the
actual subdomain suffix through its `subDomainHost` setting.

To get the current worktree's FRP URL without scraping startup logs, run:

```bash
bun run dev:get:frp-url
```

Use `bun run dev:get:frp-url -- --hostname`, `--subdomain`, or `--json` for a hostname, subdomain, or machine-readable result. Use `--file` to print the path of the temporary URL file written while the tunnel is running. The command derives the same deterministic endpoint as the dev lifecycle; it does not check whether the tunnel is reachable.

#### Background dev server

For a background dev server, use the agent lifecycle commands. They use Paseo's
`dev` service when available and fall back to a detached `bun run dev` otherwise:

```bash
bun run dev:agent --detach
bun run dev:stop
```

`bun run dev:agent` starts or reuses this worktree's dev server and streams its logs. Use `--detach` to return once it is healthy and leave it running in the background; stop it with `bun run dev:stop`.

Prefix these commands with `mise exec --` when mise is not activated. Paseo
inherits the environment of the process that launches it. If you want a
Paseo-managed service to use the mise-managed `frpc` binary, make sure Paseo
itself runs with the project mise environment.

`dev:stop` stops the dev process and its FRP child. `clear-dev` only resets the
local data and restarts the backend; it does not replace `dev:stop`.

#### PGlite or Postgres databases

To run against an in-process PGlite database instead of SQLite — useful when
testing Postgres-specific behaviour without running a real server:

```bash
PLEXUS_POSTGRES_DRIVER=pglite bun run dev
```

The startup output shows the data directory instead of a database URL:

```
Starting Plexus Dev Stack...
  PORT:         14641
  DB Driver:    PGlite
  DB Data Dir:  /tmp/plexus-browsertesting.pglite
  ADMIN_KEY:    password
```

The data directory persists across restarts (same worktree isolation as SQLite).
Override it with `PLEXUS_PGLITE_DATA_DIR=/path/to/dir`, or set
`DATABASE_URL=postgresql://...` for a real Postgres server. The dev server never
auto-populates a database you point it at with either variable.

### Seeding baseline data

After starting the dev server, seed it with a realistic baseline configuration
(providers, model aliases, quota definitions, and API keys) that exercises the
full feature set without requiring any real external credentials:

```bash
bun run populate-dev
```

This is idempotent — safe to re-run at any time. It uses `PUT` throughout, so
existing resources are replaced rather than duplicated.

#### What gets seeded

| Category      | Count | Notes                                                                                                                            |
| ------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------- |
| Providers     | 11    | Frontier cloud providers (Kilocode, Wisgate, Neuralwatt, OpenRouter, Google, OpenAI, Anthropic, CC, CC-Sigma, OpenLimits, Ozore) |
| Quotas        | 2     | Daily, weekly budgets and limits                                                                                                 |
| Model aliases | 19    | Frontier model architectures (gpt-5.x, claude-4.5/5, gemini-3.5, deepseek-v4) for chat, embeddings, speech, transcriptions       |
| API keys      | 4     | Default, OWUI, GithubKey, GHAKey                                                                                                 |

All provider URLs are mapped to their real production API gateways, but with safe, redacted mock keys by default. No real secrets are checked into the codebase.

#### Adding your own data

Create `scripts/user-populate.json` (git-ignored — see `scripts/user-populate.example.json`
for the format). Anything in that file is merged over the defaults when you run
`bun run populate-dev`, so you can add real provider keys or personal aliases
without touching committed files and without risk of accidentally leaking secrets.

#### Environment variables

`populate-dev` always targets this worktree's local dev server; `PLEXUS_URL` and
`PLEXUS_ADMIN_KEY` are ignored so a shell configured for a real instance is never
overwritten.

| Variable      | Default          | Purpose                                    |
| ------------- | ---------------- | ------------------------------------------ |
| `PLEXUS_PORT` | derived from cwd | Port (matches `bun run dev` automatically) |
| `ADMIN_KEY`   | `password`       | Admin key of the local dev server          |

### Resetting to a clean state

To wipe the database and restart the backend in one step:

```bash
bun run clear-dev
```

This deletes the SQLite file from `/tmp` and sends `SIGHUP` to the running dev
server, which gracefully shuts down the backend and immediately relaunches it
against the empty database. The frontend is unaffected. The whole cycle takes
about two seconds.

After clearing, re-run `bun run populate-dev` to restore the baseline config.

> **Note:** `clear-dev` relies on a PID file written by `bun run dev` to
> `/tmp/plexus-<worktree>.pid`. If the server is not running, it will delete
> the database file and exit cleanly without error.
