/**
 * Reverses tool-name renames on an incoming Anthropic response — v2-native,
 * ported from vendor/eliza/plugins/plugin-anthropic-proxy/src/proxy/
 * reverse-map.ts + tool-rename.ts's `applyQuotedRenamesReverse()` (see
 * cc-constants.ts's module doc for the de-vendoring rationale).
 *
 * Operates on raw text (SSE frame strings, or a JSON.stringify'd
 * non-streaming response) rather than a parsed object: SSE
 * `input_json_delta` chunks embed partial JSON as string fragments that
 * cannot be parsed independently, and the streaming response path
 * (`pi-ai-executor.ts`'s `buildSSEGenerator`) works frame-by-frame, so a
 * string-level substitution is the only approach that works uniformly for
 * both streaming and non-streaming callers.
 *
 * Matches are scoped to the `"name":"<value>"` key/value pair specifically
 * (both plain and backslash-escaped-quote forms) rather than a bare
 * `"<value>"` match anywhere in the text. Every wire format v2 emits a tool
 * name in (Anthropic `tool_use.name`, OpenAI chat `function.name`, OpenAI
 * Responses, Gemini `functionCall.name`) uses the literal JSON key `name`
 * for it — see context-to-anthropic.ts / context-to-openai.ts. A bare
 * substring match would also incorrectly rewrite a renamed tool's actual
 * name if it happens to appear as some OTHER field's string value — e.g.
 * opencode's `question` tool takes model-authored free-text `label`/
 * `description` fields, and the model could legitimately produce an option
 * labeled exactly "Bash" while discussing shell tools, which is indistinguishable
 * from a real tool_use.name match without this scoping.
 */

import { logger } from '../../../utils/logger';
import { NON_CC_TOOL_NAMESPACE } from './cc-namespace-shape';
import type { RenamePair } from './types';

/** `JSON` with number source text, which TypeScript's lib does not type yet. */
const SourceJSON = JSON as unknown as {
  parse(
    text: string,
    reviver: (key: string, value: unknown, context: { source: string }) => unknown
  ): any;
  rawJSON(text: string): unknown;
};

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param text - Raw response text (one SSE frame, or a full JSON body)
 * @param pairs - The SAME rename pairs used on the request (from
 *   `buildToolRenamePairs()` — reverses `wireName -> renamedName` back to
 *   `wireName`)
 */
export function reverseToolRenames(text: string, pairs: readonly RenamePair[]): string {
  let result = text;
  for (const [orig, renamed] of pairs) {
    const escapedRenamed = escapeForRegex(renamed);
    // `name` covers tool_use / function-call blocks; `tool_name` covers the
    // `tool_reference` blocks emitted by advanced tool use (tool search).
    for (const key of ['name', 'tool_name']) {
      result = result.replace(
        new RegExp(`"${key}":"${escapedRenamed}"`, 'g'),
        `"${key}":"${orig}"`
      );
      result = result.replace(
        new RegExp(`\\\\"${key}\\\\":\\\\"${escapedRenamed}\\\\"`, 'g'),
        `\\"${key}\\":\\"${orig}\\"`
      );
    }
  }
  return result;
}

/** The one declared tool `name` can only mean, or undefined when unsure. */
function matchDeclaredTool(name: string, declared: readonly string[]): string | undefined {
  const candidates = [name.toLowerCase()];
  if (candidates[0]!.startsWith(NON_CC_TOOL_NAMESPACE)) {
    candidates.push(candidates[0]!.slice(NON_CC_TOOL_NAMESPACE.length));
  }
  for (const candidate of candidates) {
    const matches = declared.filter((tool) => tool.toLowerCase() === candidate);
    if (matches.length > 0) return matches.length === 1 ? matches[0] : undefined;
  }
  return undefined;
}

/**
 * Fallback for a `tool_use` name that `reverseToolRenames()` could not restore.
 *
 * Under masking the model sometimes calls a tool by a name that was never on
 * the wire, such as `Read` for a tool sent as `mcp__client__read`. The client
 * then fails the call as an unknown tool. When the name matches exactly one
 * declared tool, ignoring case and the masking namespace, use that tool's name.
 *
 * Only `tool_use` blocks are read, so text and tool arguments never match, and
 * a frame that needs no repair is returned byte-identical.
 *
 * @param frame - One SSE line, or a full JSON body
 * @param declared - Tool names exactly as the caller sent them
 */
export function restoreToolUseNames(frame: string, declared: readonly string[]): string {
  if (!frame.includes('"tool_use"')) return frame;
  const match = /^(data:\s*)?(\{.*\})(\s*)$/s.exec(frame);
  if (!match) return frame;

  let payload: any;
  try {
    // Keep each number's source text: a double would round a large ID in `input`.
    payload = SourceJSON.parse(match[2]!, (_key, value, { source }) =>
      typeof value === 'number' ? SourceJSON.rawJSON(source) : value
    );
  } catch {
    return frame;
  }

  let repaired = false;
  const blocks = Array.isArray(payload.content) ? payload.content : [payload.content_block];
  for (const block of blocks) {
    if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue;
    if (declared.includes(block.name)) continue;
    const tool = matchDeclaredTool(block.name, declared);
    if (tool === undefined) continue;
    logger.debug(`Claude masking: mapped tool call '${block.name}' to declared tool '${tool}'`);
    block.name = tool;
    repaired = true;
  }
  return repaired ? `${match[1] ?? ''}${JSON.stringify(payload)}${match[3]}` : frame;
}
