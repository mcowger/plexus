import {
  ResponsesOutputItem,
  ResponsesReasoningTextPart,
  ResponsesSummaryTextPart,
} from '../../types/responses';
import { UnifiedChatResponse } from '../../types/unified';
import { isFilteredFinish, isTokenLimitFinish } from '../utils';
import { buildToolOutputItem, ResponsesToolState } from './tool-mapper';
import { buildResponsesUsagePayload, generateItemId, generateResponseId } from './utils';

/** Why the reply is incomplete in Responses API terms, or null if it finished. */
function incompleteReason(response: UnifiedChatResponse) {
  if (isTokenLimitFinish(response.finishReason)) return 'max_output_tokens';
  return isFilteredFinish(response.finishReason) ? 'content_filter' : null;
}

/**
 * Converts Chat Completions response to output items array
 */
export function convertChatResponseToOutputItems(
  response: UnifiedChatResponse,
  state?: ResponsesToolState
): ResponsesOutputItem[] {
  const items: ResponsesOutputItem[] = [];

  // The provider does not say which item was cut off. Models write
  // reasoning, then text, then tool calls, so it is taken to be the last of
  // those present, as in the streamed path. Earlier items stay 'completed'.
  const truncated = incompleteReason(response) !== null;
  const lastToolCall = response.tool_calls?.at(-1);
  const reasoningCutOff =
    truncated &&
    !lastToolCall &&
    !response.content &&
    Boolean(response.reasoning_content || response.thinking?.content);
  const messageCutOff = truncated && !lastToolCall && !reasoningCutOff;

  // Add reasoning if present
  if (response.reasoning_content || response.thinking?.content) {
    const reasoningText = response.reasoning_content || '';
    const reasoningSummary = response.thinking?.content || '';
    const contentParts: ResponsesReasoningTextPart[] = reasoningText
      ? [{ type: 'reasoning_text', text: reasoningText }]
      : [];
    const summaryParts: ResponsesSummaryTextPart[] = reasoningSummary
      ? [{ type: 'summary_text', text: reasoningSummary }]
      : [];
    items.push({
      type: 'reasoning',
      id: generateItemId('reason'),
      status: reasoningCutOff ? 'incomplete' : 'completed',
      content: contentParts,
      summary: summaryParts,
    });
  }

  // Add tool calls if present
  if (response.tool_calls && response.tool_calls.length > 0) {
    for (const toolCall of response.tool_calls) {
      const cutOff = truncated && toolCall === lastToolCall;
      items.push(buildToolOutputItem(toolCall, state, cutOff ? 'incomplete' : 'completed'));
    }
  }

  // Re-emit typed image_generation_call items natively (full base64 — the
  // native format has no inline-markdown size concern). Unified `content`
  // is PURE authored text (transformResponse never bakes a rendered image
  // segment into it — see transformers/image-rendering.ts), so the message
  // text below needs NO string surgery: it reaches the client byte-intact
  // even when the authored text happens to contain the same characters as
  // a rendered image segment (markdown or oversized placeholder).
  const messageText = response.content || '';
  for (const imageCall of response.image_generation_calls ?? []) {
    if (typeof imageCall.result !== 'string' || imageCall.result.length === 0) continue;
    items.push({
      type: 'image_generation_call',
      id: imageCall.id ?? generateItemId('ig'),
      status: (imageCall.status as 'in_progress' | 'completed' | 'failed') ?? 'completed',
      result: imageCall.result,
    });
  }

  // Re-emit typed client-executed tool-call items (e.g. tool_search_call)
  // natively and untouched, so the client sees the pending call it's
  // expected to act on to continue the turn.
  for (const clientToolCall of response.client_tool_calls ?? []) {
    items.push(clientToolCall as unknown as ResponsesOutputItem);
  }

  // Add main message
  items.push({
    type: 'message',
    id: generateItemId('msg'),
    status: messageCutOff ? 'incomplete' : 'completed',
    role: 'assistant',
    content: [
      {
        type: 'output_text',
        text: messageText,
        annotations: response.annotations || [],
      },
    ],
  });

  return items;
}

/**
 * Formats unified response into Responses API format for the client
 */
export async function formatResponsesResponse(
  response: UnifiedChatResponse,
  state?: ResponsesToolState
): Promise<any> {
  const outputItems = convertChatResponseToOutputItems(response, state);
  const reason = incompleteReason(response);

  return {
    id: generateResponseId(),
    object: 'response',
    created_at: response.created || Math.floor(Date.now() / 1000),
    completed_at: reason ? null : Math.floor(Date.now() / 1000),
    status: reason ? 'incomplete' : 'completed',
    ...(reason ? { incomplete_details: { reason } } : {}),
    model: response.model,
    output: outputItems,
    usage: buildResponsesUsagePayload(response.usage),
    plexus: response.plexus,
  };
}
