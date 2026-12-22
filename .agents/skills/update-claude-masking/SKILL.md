---
name: update-claude-masking
description: >-
  Refresh Plexus's Claude-masking fingerprint constants (system prompt, identity,
  betas, headers, tool reference, metadata, version fallback) from a live capture
  of the latest Claude Code CLI resolved through mise. Use in dev when the
  Claude CLI updates, when newly released models are rejected by Anthropic's
  Claude Code checks, or when masking constants are suspected stale.
---

# Updating Claude Code masking from a live capture

Captures one real request from the latest `claude-code` CLI (via `mise`), never
forwards it upstream, and writes a sanitized snapshot plus a drift report. Then
apply the captured values to `packages/backend/src/transformers/oauth/masking/`
and verify.

## 1. Capture

```bash
bun run scripts/capture-claude-code.ts
```

- Resolves the latest CLI with `mise latest claude-code` and runs it via
  `mise exec claude-code@<version> -- claude`. Use `--version <x.y.z>` to pin.
- Requires a logged-in Claude Code install (`~/.claude/.credentials.json` or
  `CLAUDE_CODE_OAUTH_TOKEN`). Credentials are copied to a temporary config dir
  and deleted on exit.
- Runs interactively in a PTY with isolated config and
  `--exclude-dynamic-system-prompt-sections` / auto-memory disabled so
  per-machine text (cwd, memory path, env blocks) does not enter the captured
  `system[]`. A local server intercepts `/v1/messages` and replies `400`; no
  request reaches Anthropic and no tokens are spent.
- Writes `.dev-data/claude-code-capture.json` (gitignored) with:
  - `request.body.system` — captured `system[]` blocks (block 1 identity,
    block 2+ static prompt)
  - `request.body.tools` — full tools with schemas
  - `toolRequired` — captured tool name → sorted `input_schema.required`
  - `headers`, `betas`, `billing`, `metadataUserIdKeys`, `drift`

Read the printed drift report and the artifact. Do not treat the capture as
ground truth for removals: a single session cannot exercise feature-gated
tools or model-specific betas. Preserve documented feature-gated entries
(e.g. `WebSearch`, `WebFetch`) when they are absent from the capture.

## 2. Apply updates

Do not stop at the capture report — apply every listed update in the same run,
then re-run the capture script and require an empty drift report before
handing back. Refresh the `SOURCE` / `TO UPDATE` comments with the captured
CLI version and date. Keep the existing de-vendored module boundaries.

| Report signal | File | Change |
|---|---|---|
| `CC_VERSION` | `cc-constants.ts` | Set the offline fallback to the captured version (runtime still refreshes from npm via `ClaudeCodeVersionService`). |
| `REQUIRED_BETAS: missing/stale` | `cc-constants.ts` | Reconcile against `available betas` from the capture header. Adopt newly captured flags; drop stale flags that the current CLI no longer sends. |
| `x-stainless-package-version` | `cc-headers.ts` | Update the hardcoded SDK version. |
| `header names: missing/extra` | `cc-headers.ts` | Add/remove generated header names in `getStainlessHeaders()`; keep dynamic fields (`user-agent` version, session id, platform/runtime) computed. |
| `billing header` / `billing cch field` | `cc-billing.ts` (and any billing-signing stage, if present) | Match the captured header shape. If the capture has no `cch=`, stop emitting/signing `cch=` (update tests that assert it). |
| `billing fingerprint` | `cc-billing.ts` | The script runs the current `buildBillingHeaderText()` against the captured messages and reports whether it matches. If candidates match but current implementation does not, change `extractFirstUserText()` to the matching candidate (e.g. `lastTextBlock`). If no candidate matches, the salt/indices/algorithm changed: capture cannot derive them; stop and report that manual CLI-binary inspection is needed. |
| `system identity` | `cc-identity.ts` | Update `CLAUDE_CODE_IDENTITY_TEXT` to captured `system[1]`. |
| `system prompt` | `cc-identity.ts` | Replace `STATIC_CLAUDE_CODE_PROMPT` (and its section constants) with captured `system[2+]` text, preserving exact whitespace. Do not include temp paths or dynamic sections. |
| `metadata.user_id keys` | `cc-metadata.ts` | Match captured keys (`device_id`, `session_id`, `account_uuid`, `cc_entrypoint` as applicable); use realistic empty values where the gateway has no per-user value (the CLI capture shows `account_uuid: ""`). |
| `tools: missing/stale`, `shapeDrift` | `cc-reference-tools.ts` | Update `CC_TOOL_REFERENCE` shapes from `toolRequired`. Add captured missing names; drop stale names except documented feature-gated tools (e.g. `WebSearch`, `WebFetch`). |
| `CC_SYNTHETIC_TOOLS` | `cc-constants.ts` | Keep the minimal synthetic stubs, but ensure their names are still real current tools (present in `toolNames`). |

`apply-masking.ts` composition order stays unchanged unless a captured
system/tool shape proves a step obsolete; if you change pipeline behavior,
update the module docs and tests.

## 3. Verify

1. Update any tests that pin changed literals (prompt text, betas, tool table,
   billing header, metadata keys).
2. Run the masking tests, then the project checks:

```bash
bun test packages/backend/src/transformers/oauth/masking/__tests__ packages/backend/src/transformers/oauth/__tests__
bun test
bun run typecheck
bun run format:changed
```

3. Re-run `bun run scripts/capture-claude-code.ts` and confirm empty drift
   (preserved feature-gated tools aside). Any remaining drift means a
   replacement was missed; fix it before handing back.

Do not commit unless the user asks. Do not forward the captured request or
print the credential files.
