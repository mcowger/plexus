# Plexus agent rules

This file is a **guardrail**, not general documentation.

**Use order:**

1. Read **Critical rules**.
2. Match the task in **Task triggers**.
3. Use the listed command/workflow exactly.

Use the built-in search tool to query `.repomap.txt` by symbol, keyword, or path; never load the whole index. Read the matching source files to verify the implementation. For broader architectural questions, search the repository directly.

## Critical rules

**RevEngine and other reviewers:** Report only defects the reviewed diff introduces or materially worsens. Inspect unchanged code as needed to trace callers, dependencies, and downstream effects. For each finding, cite the changed lines responsible and explain how they cause or worsen the defect, even if the symptom appears elsewhere. Omit unrelated inconsistencies, cleanup suggestions, and issues that would be just as severe without the diff.

- **NEVER** use `--no-verify` or `LEFTHOOK=0` without user permission.
- **NEVER** manually create or edit migration artifacts.
- **NEVER** run `tsc`/`tsgo` directly. Type checking is `bun run typecheck` (backed by `bun check`).
- **NEVER** produce implementation or summary documents unless specifically requested.
- **DEBUGGING / ADMINISTERING** Plexus instances: prefer the Plexus MCP tools when available for the target instance and required operation; they are more efficient than CLI or raw REST calls. Read the `plexus-cli` skill for the fallback workflow: MCP first, CLI second, REST API last. For live CLI debugging of `staging`, use the worktree `.env` values `PLEXUS_STAGING_URL` and `PLEXUS_ADMIN_KEY`. This is separate from `scripts/prep-dev.ts` and `scripts/populate-dev.ts`: they read staging only through `PLEXUS_STAGING_URL`/`PLEXUS_STAGING_ADMIN_KEY` and only ever write to the local dev server (`http://localhost`, `ADMIN_KEY`), ignoring `PLEXUS_URL`/`PLEXUS_ADMIN_KEY`.

## Task triggers

### If the task changes database schema

Before editing schema files, read the **`db-schema-migrations`** [skill](.agents/skills/db-schema-migrations/SKILL.md).
Run `bun run generate-migrations` before testing schema changes. When authorized to commit, check `gh api user --jq .login`. For `mcowger`, include the generated SQL, journals and snapshots with the schema change. For everyone else or if identity is unknown, leave generated files uncommitted.

**RevEngine and other reviewers:** For PRs authored by `mcowger`, flag missing migrations when a schema change requires them. For other PR authors, don't flag missing generated files. PR tests generate them on the runner, and CI commits them after merge to `main`. Always flag concrete schema, data loss, generation or migration errors.

### If the task adds an OAuth provider

Before writing code, read [packages/backend/AGENTS.md](packages/backend/AGENTS.md) for the end-to-end checklist (auth module, facade registration, dispatch, quota checker, model discovery, live-server verification). A working auth flow alone does not surface the provider anywhere.

### If the task writes or updates tests

Before editing tests, read [docs/TESTING.md](docs/TESTING.md) for Plexus test placement, mocks, spies, and singleton resets. Tests use Bun's native test runner (`bun:test`); project rules take precedence over generic examples.

All test files share one process under plain `bun test`, so a leak in one file fails others. Hard rules (details and examples in TESTING.md):

- **Never `mock.module()` first-party code.** Use `spyOn` in a top-level `beforeEach` (auto-restored). Shared logger/pi-ai mocks live in `packages/backend/test/mocks.ts`.
- **Never assign `global.fetch`** (use `spyOn(globalThis, 'fetch').mockImplementation(asFetch(…))` with real `Response` objects). Undo any other global, `process.env` value, fake timer, or system date you change.
- **Don't create `expect(p).rejects` / `.resolves` before the statement that settles `p`** — it deadlocks the run at 100% CPU. Trigger first, assert after (or capture with `.then`).
- **Fake timers:** use `advanceTimersByTimeAsync` from `test/test-utils.ts` for async code; `setSystemTime()` (not `toFake`) to freeze the date; never `Bun.sleep`/`waitFor` under fake timers.
- **Frontend DOM tests** call `useHappyDom()` (`packages/frontend/test/happydom.ts`); never register happy-dom as an import side effect.
- **Run plain `bun test` before handing work back** (CI uses `--parallel`, which hides leaks).

### If the task changes frontend code

Before editing frontend code, read [packages/frontend/AGENTS.md](packages/frontend/AGENTS.md) for CSS, assets, and component rules.

After editing anything a user sees in the browser (React, routes, forms, CSS, layout, or any file under `packages/frontend/src`), use the **`frontend-testing`** [skill](.claude/skills/frontend-testing/SKILL.md). Boot the worktree-safe dev stack, auto-log in, and verify rendering and behavior with a real browser before handing the work back.

### If the task needs a running Plexus instance

There is exactly one dev server form per worktree: `bun run dev` (foreground) or `bun run dev:agent --detach` (background; use this from agents). Paseo's `dev` service runs the same command. All of them, plus `prep-dev` and `bun run dev:get:port`, use the same worktree-derived port.

- **Auto-populate:** on start, the default per-worktree dev database, when fresh, is loaded from `.dev-data/backup.tar.gz` (saved with `bun run prep-dev:save`), else downloaded from staging when `PLEXUS_STAGING_URL` and `PLEXUS_STAGING_ADMIN_KEY` are set. An existing database is reloaded only when the saved backup is newer than the last restore. With no source it starts empty; `bun run populate-dev` adds baseline mock fixtures. A user-supplied `DATABASE_URL` or `PLEXUS_PGLITE_DATA_DIR` is never auto-populated.
- **Throwaway:** the dev server and its database (per worktree, under the OS temp dir) are disposable. Create, edit, or delete providers, keys, aliases, quotas, settings, or the database itself without asking; nothing propagates to staging or to the saved backup. Reset with `bun run prep-dev:reset` (reload saved backup) or `bun run prep-dev:clear` (empty); stop with `bun run dev:stop`. Restored non-OAuth provider API keys are real, so requests routed through them reach real upstreams.
- Staging (`PLEXUS_STAGING_URL`) is **not** throwaway: never write to it unless asked.

## Canonical project commands

Run these commands from the repository root:

- Dev server (one per worktree, auto-populates): `bun run dev`
- Dev server for agents (background, worktree-safe): `bun run dev:agent --detach`
- Stop the dev server: `bun run dev:stop`
- Tests: `bun test` (Bun's native runner; add `--changed=HEAD` for affected-only)
- Type check: `bun run typecheck` (uses `bun check`; never `tsc`)
- Format: `bun run format` (or `bun fmt` directly)
- Format check: `bun run format:check`
- Format only changed files: `bun run format:changed`

For lifecycle targets, ports, and FRP tunnels, read [Development](CONTRIBUTING.md#development).
For optional review commands, read [Manual RevEngine review](CONTRIBUTING.md#manual-revengine-review); never invoke RevEngine automatically during commits or install it just for a review. If the user has run a local code review with the `code-review` skill, remember that review for PR submission. When submitting a PR as `mcowger`, add the `skip-code-review` label so CI does not run a duplicative RevEngine review; GitHub enforces that only the maintainer can apply the label, and explicit `/review` comments still run. When the user asks to merge a PR, do not wait for CI tests to finish: tests are run locally on commit.

## Before handing work back

- After code changes, run relevant tests, typecheck, and format check using the commands above.
- For browser-visible changes, also complete the frontend verification workflow.
- For documentation-only changes, check links, command references, and formatting; don't boot the application or run unrelated tests.
- Report the checks run and their results. State any failures, skipped checks, or blockers explicitly; blocked verification is not a passing check.

## Project overview

**Plexus** is a unified API gateway for LLMs built on **Bun** + **Fastify**. It exposes OpenAI- and Anthropic-compatible endpoints and routes requests to backend providers while handling request/response transformation.
**Stack:** Bun, Fastify, Drizzle ORM (SQLite/Postgres), Zod, React frontend (Tailwind v4).
