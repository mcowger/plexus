import type { UnifiedChatRequest } from '../../types/unified';
import { logger } from '../../utils/logger';

type AnthropicToolChoice = {
  type: string;
  name?: string;
  disable_parallel_tool_use?: boolean;
};

/**
 * Models that reject `tool_choice` `any`/`tool` with a 400 at every thinking
 * setting: Opus 5.5, Sonnet 5.5, and Fable/Mythos 5.1 and 5.2. The lookahead
 * keeps dated ids of earlier models (`claude-fable-5-20260301`) out.
 * https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools#forcing-tool-use
 */
const REJECTS_FORCED_TOOL_CHOICE = /(?:(?:opus|sonnet)-5[-.]5|(?:fable|mythos)-5[-.][12])(?!\d)/i;

function mapToolChoice(choice: UnifiedChatRequest['tool_choice']): AnthropicToolChoice | undefined {
  if (choice === 'auto' || choice === 'none') return { type: choice };
  if (choice === 'required' || choice === 'any') return { type: 'any' };
  if (choice && typeof choice === 'object' && choice.type === 'function' && choice.function?.name) {
    return { type: 'tool', name: choice.function.name };
  }
  return undefined;
}

/**
 * Anthropic `tool_choice` for a request that arrived in another format.
 * Returns undefined when the caller expressed no preference, when the choice
 * has no Anthropic equivalent, or when there are no tools to choose from.
 */
export function buildAnthropicToolChoice(
  request: UnifiedChatRequest
): AnthropicToolChoice | undefined {
  if (!request.tools?.length) return undefined;

  const choice = mapToolChoice(request.tool_choice);
  // The chat parser does not model `parallel_tool_calls`, so read it from the
  // caller's body rather than start forwarding it on every other chat route.
  const parallel = request.parallel_tool_calls ?? request.originalBody?.parallel_tool_calls;
  if (parallel !== false || choice?.type === 'none') return choice;
  return { ...(choice ?? { type: 'auto' }), disable_parallel_tool_use: true };
}

/**
 * Replaces a forced `tool_choice` with `auto` where Anthropic would reject it:
 * on the models above, and on any model while manual extended thinking is on.
 * Run this on the finished payload, since `thinking` is set after the builder.
 */
export function downgradeUnsupportedToolChoice<T extends Record<string, any>>(
  payload: T,
  modelId: string
): T {
  const type = payload.tool_choice?.type;
  if (type !== 'any' && type !== 'tool') return payload;
  if (payload.thinking?.type !== 'enabled' && !REJECTS_FORCED_TOOL_CHOICE.test(modelId)) {
    return payload;
  }

  logger.debug(`Downgraded forced tool_choice '${type}' to 'auto' for ${modelId}`);
  const { name: _name, ...rest } = payload.tool_choice;
  return { ...payload, tool_choice: { ...rest, type: 'auto' } };
}
