import { isRecord } from './is-record';

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function nameOf(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return typeof value.name === 'string' && value.name.length > 0 ? value.name : null;
}

/** Names from OpenAI-style `tool_calls` / legacy `function_call` on a choice or message. */
function openAiToolNames(container: unknown): string[] {
  if (!isRecord(container)) return [];
  const message = isRecord(container.message) ? container.message : undefined;
  const delta = isRecord(container.delta) ? container.delta : undefined;
  const calls = delta?.tool_calls ?? message?.tool_calls ?? container.tool_calls;
  const names = asArray(calls).flatMap((call) => (isRecord(call) ? [nameOf(call.function)] : []));
  names.push(nameOf(message?.function_call));
  return names.filter((name): name is string => name !== null);
}

/** Names from Gemini `functionCall` parts on a candidate. */
function geminiToolNames(candidate: unknown): string[] {
  if (!isRecord(candidate) || !isRecord(candidate.content)) return [];
  return asArray(candidate.content.parts)
    .map((part) => (isRecord(part) ? nameOf(part.functionCall) : null))
    .filter((name): name is string => name !== null);
}

/** Names of items of the given `type`s in a list (Responses `output`, Anthropic `content`). */
function typedItemNames(items: unknown, types: readonly string[]): string[] {
  return asArray(items)
    .map((item) => (isRecord(item) && types.includes(String(item.type)) ? nameOf(item) : null))
    .filter((name): name is string => name !== null);
}

/**
 * Names of the tools the model called, in call order, from a reconstructed
 * (or complete non-streaming) provider response. Mirrors the shapes the usage
 * inspector already counts tool calls from. Returns null when there are none.
 */
export function extractToolNames(reconstructed: unknown, apiType: string): string[] | null {
  if (!isRecord(reconstructed)) return null;

  let names: string[];
  switch (apiType) {
    case 'responses':
      names = typedItemNames(reconstructed.output, ['function_call', 'custom_tool_call']);
      break;
    case 'messages':
      names = typedItemNames(reconstructed.content, ['tool_use']);
      break;
    case 'gemini':
    case 'chat':
      names = [
        ...openAiToolNames(asArray(reconstructed.choices)[0]),
        ...geminiToolNames(asArray(reconstructed.candidates)[0]),
      ];
      break;
    default:
      names = openAiToolNames(asArray(reconstructed.choices)[0] ?? reconstructed);
      break;
  }

  return names.length > 0 ? names : null;
}
