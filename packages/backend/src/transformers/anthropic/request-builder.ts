import {
  acceptsCacheControl,
  trimCacheBreakpoints,
} from '../../services/models/cache-control-injection';
import type { UnifiedChatRequest, UnifiedMessage } from '../../types/unified';
import { clampAnthropicEffortAndThinking } from './thinking-clamp';
import { buildAnthropicToolChoice } from './tool-choice';
import { convertUnifiedToolsToAnthropic, parseToolCallInput } from './tool-mapper';

const BASE64_DATA_URL_PATTERN = /^data:([^;,]*)(?:;[^;,]*)*;base64,([\s\S]+)$/i;

type AnthropicImageSource =
  { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };

/**
 * Converts a unified `image_url` into an Anthropic image source.
 *
 * `data:` URIs become `base64` sources and `http(s)` URLs become `url` sources.
 * Anything else cannot be expressed to Anthropic, so it is rejected locally with
 * a 400 instead of being forwarded as an empty image (which Anthropic rejects
 * with an opaque `image cannot be empty` error).
 */
function toAnthropicImageSource(url: unknown, fallbackMediaType?: string): AnthropicImageSource {
  if (typeof url === 'string') {
    const dataMatch = url.match(BASE64_DATA_URL_PATTERN);
    if (dataMatch?.[2]) {
      return {
        type: 'base64',
        media_type: dataMatch[1] || fallbackMediaType || 'image/jpeg',
        data: dataMatch[2],
      };
    }
    if (/^https?:\/\//i.test(url)) {
      return { type: 'url', url };
    }
  }

  throw Object.assign(
    new Error(
      'Unsupported image_url: expected a base64 data URI or an http(s) URL for Anthropic targets'
    ),
    { routingContext: { statusCode: 400, code: 'invalid_request_error' } }
  );
}

type SystemBlock = { type: string; text: string; cache_control?: unknown };

/** `cache_control` as a spreadable field, absent rather than undefined. */
function markerField(marker: unknown): { cache_control?: unknown } {
  return marker !== undefined ? { cache_control: marker } : {};
}

/**
 * Chat clients set `cache_control` on the message itself. Anthropic only takes
 * it on a block, so it moves to the last block that can carry one. A marker
 * already on that block wins.
 */
function withMessageCacheControl<T extends { cache_control?: unknown }>(
  blocks: T[],
  marker: unknown
): T[] {
  const index = marker ? blocks.findLastIndex(acceptsCacheControl) : -1;
  if (index < 0) return blocks;
  return blocks.with(index, {
    ...blocks[index]!,
    cache_control: blocks[index]!.cache_control ?? marker,
  });
}

/**
 * The text blocks of a system/developer message, without blank ones, which
 * Anthropic rejects. Claude Code-specific billing header blocks are dropped:
 * they are only valid for the pi-ai OAuth Claude Code path and must not be
 * forwarded via the translation path to upstream messages endpoints.
 */
function toSystemBlocks({ content, cache_control }: UnifiedMessage): SystemBlock[] {
  if (typeof content === 'string') {
    return content.trim() ? [{ type: 'text', text: content, ...markerField(cache_control) }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks = content
    .filter(
      (block: any) =>
        !(
          block.type === 'text' &&
          typeof block.text === 'string' &&
          (block.text.trim() === '' ||
            block.text.trimStart().startsWith('x-anthropic-billing-header:'))
        )
    )
    .map((block: any) => ({
      type: block.type as string,
      text: block.text as string,
      ...markerField(block.cache_control),
    }));
  return withMessageCacheControl(blocks, cache_control);
}

/**
 * The request-level `system` value for the instructions that open the
 * conversation: one block per prompt, in order. A lone string stays a string
 * unless it needs a block to carry a cache marker.
 */
function buildSystem(instructions: UnifiedMessage[]): string | SystemBlock[] | undefined {
  const only = instructions.length === 1 ? instructions[0]! : undefined;
  if (typeof only?.content === 'string' && only.content.trim() && !only.cache_control) {
    return only.content;
  }
  const blocks = instructions.flatMap(toSystemBlocks);
  return blocks.length > 0 ? blocks : undefined;
}

/** Content of a `tool_result` block; parts with no equivalent stay as JSON text. */
function toToolResultContent(content: UnifiedMessage['content']): string | any[] {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content);

  const blocks = content.flatMap((part): any[] => {
    if (part.type === 'text') {
      return part.text
        ? [{ type: 'text', text: part.text, ...markerField(part.cache_control) }]
        : [];
    }
    if (part.type === 'image_url') {
      return [
        {
          type: 'image',
          source: toAnthropicImageSource(part.image_url?.url, part.media_type),
          ...markerField(part.cache_control),
        },
      ];
    }
    return [{ type: 'text', text: JSON.stringify(part) }];
  });
  return blocks.length > 0 ? blocks : '';
}

/** Anthropic rejects a user message whose `tool_result` blocks follow other content. */
function toolResultsFirst(content: any[]): any[] {
  const isResult = (block: any) => block.type === 'tool_result';
  return [...content.filter(isResult), ...content.filter((block) => !isResult(block))];
}

/**
 * Transforms a Unified request into Anthropic API format.
 *
 * Key transformations:
 * - Leading system/developer messages become `system`; later ones become a
 *   `<system-reminder>` in the user turn at their position
 * - Message role normalization (tool -> user)
 * - Tool call reconstruction from unified format
 * - Message merging (consecutive messages with same role)
 */
export async function buildAnthropicRequest(request: UnifiedChatRequest): Promise<any> {
  const instructions: UnifiedMessage[] = [];
  /** Built messages; `midConversationEntry` carries the caller's raw entry. */
  const messages: Array<{
    role: string;
    content: any[];
    midConversationEntry?: Record<string, any>;
  }> = [];

  // Anthropic mid-conversation `role: 'system'` entries live inside `messages`
  // and must be re-emitted there verbatim: they carry per-turn directives
  // (`output_config` under the mid-conversation-output-config beta, the
  // system-level content of mid-conversation-system) plus fields the unified
  // shape does not model. The parser marks each one, so pairing the markers
  // with the caller's own entries in order recovers the exact entry — content
  // order and block-level `cache_control` included. Anything rebuilt from a
  // unified request without `originalBody` falls back to the flattened content.
  const nativeMidConversationEntries: unknown[] = Array.isArray(request.originalBody?.messages)
    ? request.originalBody.messages.filter(
        (message: any) => message && typeof message === 'object' && message.role === 'system'
      )
    : [];
  let nativeMidConversationCursor = 0;

  for (const msg of request.messages) {
    if (msg.role === 'system' && msg.mid_conversation) {
      const nativeEntry = nativeMidConversationEntries[nativeMidConversationCursor++];
      messages.push({
        role: 'system',
        content: [],
        midConversationEntry: nativeEntry
          ? structuredClone(nativeEntry as Record<string, any>)
          : { role: 'system', content: typeof msg.content === 'string' ? msg.content : '' },
      });
    } else if (msg.role === 'system' || msg.role === 'developer') {
      if (messages.length === 0) {
        instructions.push(msg);
        continue;
      }
      // Hoisting a later instruction into `system` would change the prompt and
      // invalidate its cache, so it stays where the caller put it.
      const blocks = toSystemBlocks(msg);
      if (blocks.length > 0) {
        const reminder = blocks.map((block) => block.text).join('\n\n');
        const marker = blocks.findLast((block) => block.cache_control)?.cache_control;
        messages.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: `<system-reminder>\n${reminder}\n</system-reminder>`,
              ...markerField(marker),
            },
          ],
        });
      }
    } else if (msg.role === 'user' || msg.role === 'assistant') {
      const content: any[] = [];

      if (msg.thinking) {
        // Always emit the block, but only carry `signature` when there is one.
        // Anthropic rejects an unsigned `thinking` block
        // (`messages.N.content.0.thinking.signature: Field required`), yet not
        // every Messages-format upstream shares that rule — Kimi/Moonshot
        // requires unsigned thinking to stay present on historical assistant
        // turns — and this builder cannot know which one it is building for.
        // So the shape stays target-neutral here: the block is preserved and no
        // `signature` key is emitted for an absent/empty one (it would be
        // dropped at serialization anyway). Anthropic's requirement is enforced
        // target-side by the `drop_unsigned_thinking` adapter, with the bounded
        // signature strip-and-retry as the fallback for unknown strict gateways.
        content.push({
          type: 'thinking',
          thinking: msg.thinking.content,
          ...(typeof msg.thinking.signature === 'string' && msg.thinking.signature.length > 0
            ? { signature: msg.thinking.signature }
            : {}),
        });
      }

      if (msg.content) {
        if (typeof msg.content === 'string') {
          content.push({ type: 'text', text: msg.content });
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part.type === 'text') {
              content.push({
                type: 'text',
                text: part.text,
                ...markerField(part.cache_control),
              });
            } else if (part.type === 'image_url') {
              content.push({
                type: 'image',
                source: toAnthropicImageSource(part.image_url?.url, part.media_type),
                ...markerField(part.cache_control),
              });
            }
          }
        }
      }

      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          content.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: parseToolCallInput(tc.function.arguments, tc.function.name),
            ...markerField(tc.cache_control),
          });
        }
      }

      messages.push({
        role: msg.role,
        content: withMessageCacheControl(content, msg.cache_control),
      });
    } else if (msg.role === 'tool') {
      messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: msg.tool_call_id,
            content: toToolResultContent(msg.content),
            ...markerField(msg.cache_control),
          },
        ],
      });
    }
  }

  // Merge consecutive messages of the same role
  // This is required by Anthropic API: can't have consecutive user or assistant messages
  const mergedMessages: any[] = [];
  for (const msg of messages) {
    // Mid-conversation entries are forwarded byte-for-byte: merging would
    // concatenate content arrays and rewrite the caller's entries.
    if (msg.midConversationEntry) {
      mergedMessages.push(msg.midConversationEntry);
      continue;
    }
    if (mergedMessages.length > 0) {
      const last = mergedMessages[mergedMessages.length - 1];
      if (last.role === msg.role) {
        last.content.push(...msg.content);
        continue;
      }
    }
    mergedMessages.push(msg);
  }
  for (const msg of mergedMessages) {
    if (msg.role === 'user') msg.content = toolResultsFirst(msg.content);
  }

  const payload: any = {
    model: request.model,
    messages: mergedMessages,
    system: buildSystem(instructions),
    max_tokens: request.max_tokens || 64000,
    temperature: request.temperature,
    stream: request.stream,
    tools: request.tools ? convertUnifiedToolsToAnthropic(request.tools) : undefined,
  };

  // For same-format (messages -> messages) requests, carry through Anthropic-native
  // top-level fields that the unified schema does not model. The unified schema
  // intentionally abstracts away provider-specific options (thinking config, output
  // config, metadata) so cross-format transforms don't drop them on the floor when
  // the client is talking the same API type as the upstream provider.
  if (request.incomingApiType?.toLowerCase() === 'messages' && request.originalBody) {
    const passthroughFields = [
      'thinking',
      'output_config',
      'metadata',
      'tool_choice',
      'top_p',
      'top_k',
      'stop_sequences',
      'prompt_cache_key',
      'cache_control',
    ];
    for (const field of passthroughFields) {
      if (request.originalBody[field] !== undefined && payload[field] === undefined) {
        payload[field] = request.originalBody[field];
      }
    }
  }
  if (request.incomingApiType?.toLowerCase() !== 'messages') {
    const toolChoice = buildAnthropicToolChoice(request);
    if (toolChoice) payload.tool_choice = toolChoice;
  }

  // Cross-format structured outputs (chat `response_format`, responses
  // `text.format` — both normalized onto `request.response_format` by their
  // parsers) are expressed to Anthropic as `output_config.format`. Merge
  // without clobbering: a client-supplied `format` (same-format verbatim
  // pass-through above) always wins, and a pre-existing `output_config`
  // (e.g. `effort` from the client or registry auto-compat) is
  // spread-preserved. Only `json_schema` with a present schema is
  // expressible — Anthropic's format union has no `json_object`/bare-text
  // equivalent, so anything else is left untouched rather than fabricated.
  // An explicit `strict: false` opts out entirely: the pre-change behavior
  // was to drop the schema and complete unstructured, and Anthropic
  // enforces `format` (400 on unsupported models/keywords), so forwarding
  // a best-effort request as enforced would turn working routes into hard
  // errors. Note the deliberate asymmetry with the chat/Responses emitters:
  // those omit an UNSET `strict` (upstream default `false` applies), while
  // here an unset `strict` still forwards the schema — Anthropic's format
  // has no non-enforcing mode to default into, and skipping it would
  // reintroduce the silent unstructured drop from #985 for the most common
  // client shape. The skip below is therefore an intentional silent drop of
  // a best-effort request only; the builders are pure functions with no
  // logger, so the opt-out is documented here rather than logged.
  if (
    request.response_format?.type === 'json_schema' &&
    request.response_format.json_schema !== undefined &&
    request.response_format.strict !== false &&
    (payload.output_config as { format?: unknown } | undefined)?.format === undefined
  ) {
    payload.output_config = {
      ...(payload.output_config ?? {}),
      format: {
        type: 'json_schema',
        schema: request.response_format.json_schema,
      },
    };
  }

  const built = clampAnthropicEffortAndThinking(payload, request.model);
  // A Messages client owns its markers; the API answers for an excess there.
  return request.incomingApiType?.toLowerCase() === 'messages'
    ? built
    : trimCacheBreakpoints(built);
}
