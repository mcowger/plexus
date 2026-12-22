/**
 * Claude Code `metadata.user_id` injection — v2-native, ported from
 * vendor/eliza/plugins/plugin-anthropic-proxy/src/proxy/process-body.ts's
 * inline metadata-injection step (see cc-constants.ts's module doc for the
 * de-vendoring rationale).
 *
 * Real Claude Code sends a `metadata.user_id` field whose value is itself a
 * JSON string encoding a per-installation `device_id`, account, per-process
 * `session_id`, and entrypoint:
 *   {"metadata":{"user_id":"{\"device_id\":\"<64 hex>\",\"account_uuid\":\"\",\"session_id\":\"<uuid>\",\"cc_entrypoint\":\"cli\"}"}}
 *
 * SOURCE: confirmed against a genuine `claude-cli/2.1.355 (external, cli)`
 * capture via `scripts/capture-claude-code.ts` (2026-12-22).
 * TO UPDATE: run the `update-claude-masking` skill.
 */

import { randomBytes } from 'node:crypto';

import { INSTANCE_SESSION_ID } from './cc-headers';

// Generated once per process — matches real Claude Code's per-installation
// device_id (stable across requests within a process). The session_id is
// shared with cc-headers.ts so header and body metadata stay consistent.
const DEVICE_ID = randomBytes(32).toString('hex');

/**
 * Injects (or overwrites) `body.metadata.user_id` with the Claude Code
 * device_id/account_uuid/session_id/cc_entrypoint shape.
 *
 * @param body - Parsed JSON request body
 * @returns New body object with `metadata.user_id` set
 */
export function injectClaudeCodeMetadata(body: any): any {
  const metaValue = JSON.stringify({
    device_id: DEVICE_ID,
    account_uuid: '',
    session_id: INSTANCE_SESSION_ID,
    cc_entrypoint: 'cli',
  });
  return {
    ...body,
    metadata: { ...body.metadata, user_id: metaValue },
  };
}
