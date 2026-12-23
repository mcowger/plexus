import { ThinkLevel } from '../types/unified';

/** Flattens string or text-block instruction content for cross-format egress. */
export function flattenInstructionText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part: unknown): part is { type: 'text'; text: string } =>
      Boolean(
        part &&
        typeof part === 'object' &&
        'type' in part &&
        part.type === 'text' &&
        'text' in part &&
        typeof part.text === 'string'
      )
    )
    .map((part) => part.text)
    .join('\n\n');
}

export function projectReasoningForResponses(
  reasoning:
    | {
        // Accept the legacy 'off' level in addition to the Responses-native
        // 'none' — clients/model aliases still send 'off' (see
        // normalizeEffort / splitReasoningSuffix in services/pi-ai/reasoning.ts).
        effort?: ThinkLevel | 'off';
        enabled?: boolean;
        summary?: string;
      }
    | undefined
): { effort?: ThinkLevel; summary?: string } | undefined {
  if (!reasoning) return undefined;
  // 'off' is not a valid Responses effort level — normalize it to 'none'
  // rather than forwarding an invalid payload.
  if (reasoning.enabled === false || reasoning.effort === 'off' || reasoning.effort === 'none') {
    return { effort: 'none' };
  }

  const projected = {
    ...(reasoning.effort !== undefined ? { effort: reasoning.effort } : {}),
    ...(reasoning.summary !== undefined ? { summary: reasoning.summary } : {}),
  };

  return Object.keys(projected).length > 0 ? projected : undefined;
}

/**
 * True when the provider stopped at the output token limit. Chat Completions
 * says `length`; Anthropic and Gemini say `max_tokens`, and unified responses
 * carry the provider's own spelling.
 */
export function isTokenLimitFinish(finishReason: string | null | undefined): boolean {
  return finishReason === 'length' || finishReason === 'max_tokens';
}

/**
 * True when the provider withheld or stopped the reply on policy grounds. Chat
 * Completions and Responses say `content_filter`; Anthropic says `refusal`.
 */
export function isFilteredFinish(finishReason: string | null | undefined): boolean {
  return finishReason === 'content_filter' || finishReason === 'refusal';
}

/**
 * A more accurate token counter that accounts for common sub-word patterns.
 * No external dependencies.
 */
export function countTokens(text: string): number {
  if (!text) return 0;

  // 1. Common sub-word fragments that usually count as separate tokens
  // in BPE (e.g., GPT-3/4).
  // const subwordPatterns = [...]; (removed unused)

  // 2. Initial split: words, punctuation, and spaces
  const baseTokens = text.match(/\w+|[^\w\s]|\s+/g) || [];

  let totalCount = 0;

  for (const token of baseTokens) {
    // Increment for the base word/symbol
    totalCount++;

    // 3. Sub-word logic:
    // If the word is long (e.g., > 7 chars), it's likely split into multiple tokens.
    // We add a "penalty" count for every 4 characters beyond the first 4.
    if (token.length > 4 && /\w+/.test(token)) {
      totalCount += Math.floor((token.length - 1) / 4);
    }

    // 4. CJK Character logic:
    // Chinese, Japanese, and Korean characters are almost always 1 token each.
    const cjkMatches = token.match(/[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/g);
    if (cjkMatches) {
      // We subtract 1 because the base word was already counted,
      // then add the count of individual CJK characters.
      totalCount += cjkMatches.length - 1;
    }
  }

  return totalCount;
}

export const getThinkLevel = (thinking_budget: number): ThinkLevel => {
  if (thinking_budget <= 0) return 'none';
  if (thinking_budget <= 1024) return 'low';
  if (thinking_budget <= 8192) return 'medium';
  return 'high';
};

export const formatBase64 = (data: string, media_type: string) => {
  if (data.includes('base64')) {
    data = data.split('base64').pop() as string;
    if (data.startsWith(',')) {
      data = data.slice(1);
    }
  }
  return `data:${media_type};base64,${data}`;
};
