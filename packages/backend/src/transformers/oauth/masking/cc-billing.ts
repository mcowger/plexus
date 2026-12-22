/**
 * Claude Code billing header construction — v2-native, ported from
 * vendor/eliza/plugins/plugin-anthropic-proxy/src/proxy/billing-
 * fingerprint.ts (see cc-constants.ts's module doc for why this is now
 * de-vendored rather than imported).
 *
 * Builds the `x-anthropic-billing-header` system-prompt text block real
 * Claude Code sends as `system[0]`:
 *   "x-anthropic-billing-header: cc_version=<ver>.<hash>; cc_entrypoint=cli;"
 *
 * Current Claude Code no longer sends a `cch=` field (confirmed against
 * `claude-cli/2.1.355`).
 */

import { createHash } from 'node:crypto';

import { ClaudeCodeVersionService } from '../../../services/oauth/claude-code-version-service';
import { BILLING_HASH_INDICES, BILLING_HASH_SALT } from './cc-constants';

const BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:';

/**
 * Computes the 3-hex-char build-hash suffix appended to `cc_version`.
 * SOURCE / algorithm shape: see cc-constants.ts's BILLING_HASH_SALT doc.
 */
function computeBuildHash(firstUserText: string): string {
  const chars = BILLING_HASH_INDICES.map((i) => firstUserText[i] ?? '0').join('');
  const version = ClaudeCodeVersionService.getInstance().getVersion();
  const input = `${BILLING_HASH_SALT}${chars}${version}`;
  return createHash('sha256').update(input).digest('hex').slice(0, 3);
}

/**
 * Extracts the first user message's prompt text, for build-hash computation.
 * When the content is an array of blocks (real Claude Code puts
 * `<system-reminder>` blocks before the user's prompt), the LAST text block
 * is the prompt and is what the captured cc_version suffix hashes.
 */
function extractFirstUserText(body: any): string {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const firstUser = messages.find((m: any) => m?.role === 'user');
  if (!firstUser) return '';

  const content = firstUser.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const textBlocks = content.filter((c: any) => c?.type === 'text' && typeof c.text === 'string');
    const lastText = textBlocks[textBlocks.length - 1];
    return typeof lastText?.text === 'string' ? lastText.text : '';
  }
  return '';
}

/**
 * Builds the unsigned billing header text block (system[0]).
 *
 * @param body - Parsed request body, used only to derive the build-hash
 *   suffix from the first user message's text
 */
export function buildBillingHeaderText(body: any): string {
  const firstUserText = extractFirstUserText(body);
  const buildHash = computeBuildHash(firstUserText);
  const version = ClaudeCodeVersionService.getInstance().getVersion();
  return `${BILLING_HEADER_PREFIX} cc_version=${version}.${buildHash}; cc_entrypoint=cli;`;
}

export { BILLING_HEADER_PREFIX };
