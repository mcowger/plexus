import type { UnifiedChatRequest } from '../../types/unified';

type AnthropicToolChoice = {
  type: string;
  name?: string;
  disable_parallel_tool_use?: boolean;
};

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
 * is a plain `auto` (Anthropic's default, so sending it adds nothing), when
 * the choice has no Anthropic equivalent, or when there are no tools to
 * choose from.
 */
export function buildAnthropicToolChoice(
  request: UnifiedChatRequest
): AnthropicToolChoice | undefined {
  if (!request.tools?.length) return undefined;

  const choice = mapToolChoice(request.tool_choice);
  // The chat parser does not model `parallel_tool_calls`, so read it from the
  // caller's body rather than start forwarding it on every other chat route.
  const parallel = request.parallel_tool_calls ?? request.originalBody?.parallel_tool_calls;
  if (parallel !== false || choice?.type === 'none')
    return choice?.type === 'auto' ? undefined : choice;
  return { ...(choice ?? { type: 'auto' }), disable_parallel_tool_use: true };
}
