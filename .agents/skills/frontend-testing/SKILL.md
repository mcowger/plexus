---
name: frontend-testing
description: >-
  Verify any Plexus admin-UI screen or component in the actually running app. Boots the worktree-safe
  dev stack (`bun run dev:agent`), auto-logs in, and uses a real browser with the correct port and
  credentials. Use whenever you edit anything under `packages/frontend/src` (React, routes, forms,
  buttons, tables, modals, Tailwind/CSS, layout, dashboards) or when asked to look at or verify a screen
  (e.g., "screenshot the dashboard", "does the new tab show up", "verify UI", "does the button work",
  "test web app", "reproduce visual bug"). Don't hand UI work back unverified.
---

# Frontend testing (verify your own UI work)

The point of this skill is self-verification: after you change something in the Plexus
frontend, don't hand it back unverified. Boot the app, look at it through a real browser,
interact with it the way a user would, and confirm it renders and works. This catches the
class of mistakes that typecheck and unit tests miss — a component that throws on mount, a
button wired to nothing, a layout that collapses, a form that never submits.

You already have every piece you need:

- **`bun run dev`** — the one dev server per worktree (backend + frontend watcher); auto-populates on start when source data exists.
- **`bun run dev:get:port`** — tells you which port this worktree uses.
- **Browser tools** — drive a real browser. Prefer available built-in browser tools over agent-browser; use agent-browser only when browser tools aren't available.
- **plexus-cli** skill — inspects/seeds backend state through the management CLI when you need to set up or confirm data behind the UI. Use **plexus-rest-api** only when the CLI is unavailable or lacks the required operation.

This skill wires them together. Follow the steps in order the first time; on later runs you
can skip straight to browsing if the instance is already up.

## Step 1 — Start or reuse the instance

Use the agent launcher — it does the right thing in one call:

```bash
bun run dev:agent --detach
```

If mise is not activated, use `mise exec -- bun run dev:agent --detach`.

`dev:agent --detach` starts or reuses this worktree's dev server (`bun run dev`), waits until it is healthy, then returns
while the server keeps running in the background. (When run interactively without `--detach`, `dev:agent` streams live process logs via Paseo or log tailing.) Do **not** use `bun run dev` directly for this — it runs in the foreground under a file watcher and never returns, so it will hang your session. `dev:agent` is also idempotent: if an instance is already up on this worktree's port it just reports it and returns immediately.

It prints everything you need — capture it:

```
PORT=17508
ADMIN_KEY=password
URL=http://localhost:17508/ui/login?token=password
LOG=/tmp/plexus-dev-<worktree>.log
```

When Paseo runs the server, `LOG=` is replaced by `LOG_COMMAND=paseo terminal capture -S <terminal-id>`;
run that command to read the log.

The stack is keyed to the worktree directory name, so each worktree gets its own stable port and
its own database — parallel worktrees never collide. Health is a single sufficient readiness gate
for the whole stack: the backend embeds the built frontend at startup, so it can't report healthy
until the frontend has been built. On a fresh database the server auto-populates from the saved
backup (`.dev-data/backup.tar.gz`) or, failing that, from staging when `PLEXUS_STAGING_URL` and
`PLEXUS_STAGING_ADMIN_KEY` are set, and restarts once, so that first `dev:agent` call takes longer.

The dev server is throwaway. Create, edit, or delete anything in it (providers, keys, aliases,
quotas, settings, the database itself) as the test needs; nothing propagates to staging or to the
saved backup. `bun run prep-dev:reset` reloads the saved backup; `bun run prep-dev:clear` empties it.

If `dev:agent` reports it never became healthy, read the `LOG` path it printed — a common cause is
a real error in the code you just changed (the backend `--watch` crash-loops on a broken import or
a component that fails to build). Another is missing dependencies — run `bun install` first.

## Step 2 — Log in automatically

The remaining steps use `$PORT` and `$ADMIN_KEY`. Set them from the values `dev:agent` printed
(or re-derive the port — it's deterministic per worktree):

```bash
PORT=$(bun run dev:get:port)
ADMIN_KEY="${ADMIN_KEY:-password}"   # dev default is "password" unless you set ADMIN_KEY
```

Skip the login form. The login page accepts the admin key as a `?token=` query parameter and
authenticates on load. Navigate with the browser tools to `http://localhost:$PORT/ui/login?token=$ADMIN_KEY`,
wait for the app to load, and inspect the page to confirm you landed in the app.

If the page still shows a key input or "Log in" heading, the token was rejected. Check that
`ADMIN_KEY` matches the running server's value (see the `ADMIN_KEY:` line in the dev log at
`/tmp/plexus-dev-<worktree>.log`).

## Step 3 — Drive and inspect the UI

Use the available browser tools to inspect and interact with the page. Refresh the browser
snapshot after navigation or page changes before using element references.

Navigate directly to `http://localhost:$PORT/ui/<route>`, then verify the specific change:

- Does the page render without an error boundary or blank screen?
- Does the element you added or changed appear, with the right text and state?
- Does the interaction you wired up work? Click it, then inspect the resulting state.
- Capture a screenshot as evidence (see below).

## Step 4 — Confirm backend state when the UI writes data

If your UI change creates, edits, or deletes something (a provider, key, alias, quota, setting),
don't trust the optimistic UI alone — confirm the change actually persisted. Use the
**plexus-cli** skill for this, pointed at your local instance:

```bash
export PLEXUS_BASE_URL="http://localhost:$PORT"
export PLEXUS_ADMIN_KEY="$ADMIN_KEY"
```

Then follow the plexus-cli skill to read back the relevant resource (e.g. list providers
after your form submits and check the new one is there). You can also use it in the other
direction — to seed data the UI needs before you test a read/display change.

## Screenshots

Capture a screenshot as evidence of what you verified. When you report results, include the
screenshot path and state what it shows.

## When you're done

Leave the instance running for reuse. Note in your summary that it's still up on
`http://localhost:$PORT/ui/`. To tear the stack down for this worktree, run `bun run dev:stop`.

## After editing frontend code mid-session

Both watchers rebuild automatically when you save a file, and the backend `--watch` restarts to
re-embed the rebuilt frontend. After a further change, re-run `bun run dev:agent` (it returns as
soon as health is stable again), then reload the page before re-checking so you don't inspect an
old build.

## Troubleshooting

- **`dev:agent` reports never-healthy** → read the dev log at the `LOG` path it printed (`/tmp/plexus-dev-<worktree>.log`). Two common causes: (a) the change you made broke the build or crashes the backend on start; (b) dependencies aren't installed — a `Could not resolve: "react"` (or similar) crash-loop means the worktree needs `bun install` before the stack can boot.
- **DB looks empty** → no data source was available at startup (the log shows `[populate] No dev data source`). The server still runs fine on an empty DB — run `bun run populate-dev` for baseline mock fixtures, or seed what you need via the plexus-cli skill.
- **Stuck/old process on the port** → `bun run dev:stop` tears down this worktree's stack, then `bun run dev:agent` to start fresh.
- **Login snapshot still shows the form** → the `?token=` key didn't match the server's `ADMIN_KEY`; confirm from the dev log.
- **UI looks stale after an edit** → the watcher hadn't finished; wait for `/health`, then hard-reload.
