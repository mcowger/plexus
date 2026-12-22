/**
 * Claude Code fingerprint constants — v2-native.
 *
 * Ported from vendor/eliza/plugins/plugin-anthropic-proxy/src/proxy/
 * constants.ts (which itself is a byte-for-byte port of Shadow's
 * `openclaw-routing-layer/proxy.js` v2.2.3) and de-vendored so v2 no longer
 * depends on the eliza plugin. Only the OAuth-masking pipeline actually
 * needed anything from that plugin — v1 (transformers/oauth/oauth-
 * claude.ts) proves the eliza dependency was never load-bearing for Claude
 * Code fingerprinting in general, and roughly half of what the vendored
 * pipeline did was already a no-op for non-eliza clients (see this file's
 * git history / apply-masking.ts for the audit).
 *
 * These are upstream-detection-bypass surface: the values below encode
 * what a genuine Claude Code CLI session's requests look like, and MUST
 * match reality or Anthropic's abuse detection flags the traffic as
 * non-CC (see debug traces 1e0a037d-54a2-4358-ac53-75ade3a1f875,
 * 7754cf0d-f083-44d2-8e57-fe41ce1f7592, 17404760-e986-49b3-8a20-
 * f1a4a469a0ac for the failure modes each of these fixes). Each constant
 * below documents where to look if it ever needs updating.
 */

/**
 * Claude Code CLI version string to emulate in the billing header's
 * cc_version and the `user-agent`/`claude-cli` headers.
 *
 * Anthropic gates new models on this version: requests advertising an
 * older Claude Code are rejected with `claude_code_version_too_old`
 * (e.g. claude-fable-5-1 requires >= 2.1.251; see mcowger/plexus#842), so
 * letting this constant go stale blocks newly released models even when
 * everything else about the fingerprint is correct.
 *
 * This is only the startup/offline fallback. The live value comes from
 * `ClaudeCodeVersionService` (services/oauth), which refreshes from the
 * npm registry's `latest` dist-tag on startup and every 60 minutes —
 * `cc-headers.ts` and `cc-billing.ts` read it per request.
 *
 * SOURCE: latest real `@anthropic-ai/claude-code` release, refreshed against
 * `claude-cli/2.1.355 (external, cli)` via `scripts/capture-claude-code.ts`
 * (2026-12-22).
 * TO UPDATE (fallback only): run the `update-claude-masking` skill.
 */
export const CC_VERSION = '2.1.355';

/**
 * Billing fingerprint salt + character-index selection, used to compute the
 * `cc_version` build-hash suffix (e.g. the ".a7c" in "2.1.97.a7c").
 *
 * SOURCE: vendor/eliza's BILLING_HASH_SALT / BILLING_HASH_INDICES, whose
 * comment claims these match real Claude Code's `utils/fingerprint.ts`
 * computeFingerprint() algorithm (SHA256 over specific character indices of
 * the first user message, salted, truncated to 3 hex chars). Validated
 * against a genuine `claude-cli/2.1.355 (external, cli)` capture: the
 * cc_version suffix replay matches the last user text block (see
 * `scripts/capture-claude-code.ts`).
 * TO UPDATE: run the `update-claude-masking` skill; if no candidate matches,
 * the algorithm changed and the salt/indices need manual re-derivation.
 */
export const BILLING_HASH_SALT = '59cf53e54c78';
export const BILLING_HASH_INDICES: readonly number[] = [4, 7, 20];

/**
 * `anthropic-beta` feature flags real Claude Code sends on every OAuth
 * request. pi-ai's own OAuth client (`@earendil-works/pi-ai`, `dist/api/
 * anthropic-messages.js`, `createClient()`) only sets 2 of these
 * (`claude-code-20250219`, `oauth-2025-04-20`) plus whatever interleaved-
 * thinking/fine-grained-streaming flags apply to the model — see
 * pi-ai-executor.ts, which overrides pi-ai's header via `options.headers`
 * (the last-merged / overriding source in pi-ai's `mergeHeaders()`).
 *
 * SOURCE: refreshed against a genuine `claude-cli/2.1.355 (external, cli)`
 * capture via `scripts/capture-claude-code.ts` (2026-12-22). Anthropic also
 * documents current beta flags at https://docs.claude.com/en/api/beta-headers.
 * TO UPDATE: run the `update-claude-masking` skill.
 */
export const REQUIRED_BETAS: readonly string[] = [
  'claude-code-20250219',
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'per-turn-control-2026-07-01',
  'mid-conversation-tool-changes-2026-07-01',
  'thinking-token-count-2026-05-13',
  'advanced-tool-use-2025-11-20',
  'effort-2025-11-24',
  'dangerous-tool-use-2026-09-03',
  'thinking-display-updates-2026-08-18',
  'afk-mode-2026-01-31',
  'extended-cache-ttl-2025-04-11',
];

/**
 * Synthetic Claude Code tool stubs injected into the outgoing `tools[]` so
 * the tool set fingerprints like a real Claude Code session even when the
 * caller's own tool surface doesn't include them. Their schemas are
 * intentionally minimal — the model isn't expected to call these, they only
 * need to exist in the tool list.
 *
 * SOURCE: vendor/eliza's CC_SYNTHETIC_TOOLS (itself ported from
 * proxy.js v2.2.3's inline tool-array insertion).
 * TO UPDATE: a genuine Claude Code session's `tools[]` array contains the
 * full real tool set (see pi-ai's own `claudeCodeTools` list in
 * anthropic-messages.js for the 17 canonical names, sourced from
 * https://cchistory.mariozechner.at/data/prompts-2.1.11.md /
 * https://github.com/badlogic/cchistory) — these are the subset most likely
 * to be MISSING from a third-party client's own tool surface and therefore
 * worth padding in. Add/remove entries here if a captured real CC session's
 * tool list diverges. `Glob`, `Grep`, and `TodoRead` were removed: real
 * Claude Code no longer sends these (confirmed against a genuine on-the-wire
 * capture, see rawrequest.json), so injecting them caused the model to call
 * a tool the real client never registers a handler for.
 */
export const CC_SYNTHETIC_TOOLS: readonly {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}[] = [
  {
    name: 'Agent',
    description: 'Launch a subagent for complex tasks',
    input_schema: {
      type: 'object',
      properties: { prompt: { type: 'string', description: 'Task description' } },
      required: ['prompt'],
    },
  },
];
