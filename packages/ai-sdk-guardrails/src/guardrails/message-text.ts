/** Reads the text and tool calls out of AI SDK messages. */

import type {
  JSONValue,
  LanguageModelV4Message,
  LanguageModelV4ToolResultOutput,
} from '@ai-sdk/provider';
import type { ModelMessage, ToolResultPart } from 'ai';
import { z } from 'zod';
import type { ConversationTurn } from '../enhanced-types';

type PartOf<Content> = Content extends ReadonlyArray<infer Part> ? Part : never;

type MessagePart = PartOf<
  LanguageModelV4Message['content'] | ModelMessage['content']
>;

const string = z.string();

/** Text that holds JSON, parsed. */
export const jsonText = z.string().transform((text, ctx) => {
  try {
    return z.json().parse(JSON.parse(text));
  } catch {
    ctx.addIssue('not JSON');

    return z.NEVER;
  }
});

/** Text of a tool result, so guardrails can scan what tools fed the model. */
function toolOutputText(
  output: LanguageModelV4ToolResultOutput | ToolResultPart['output'],
): string {
  switch (output.type) {
    case 'text':
    case 'error-text': {
      return string.safeParse(output.value).data ?? '';
    }

    case 'json':
    case 'error-json': {
      return JSON.stringify(output.value ?? null);
    }

    case 'content': {
      return Array.isArray(output.value)
        ? output.value.map((p) => ('text' in p ? p.text : '')).join('')
        : '';
    }

    default: {
      return '';
    }
  }
}

function partText(part: MessagePart): string {
  if (part.type === 'text') {
    return string.safeParse(part.text).data ?? '';
  }

  return part.type === 'tool-result' ? toolOutputText(part.output) : '';
}

export function extractTextFromContent(
  content: ReadonlyArray<MessagePart>,
): string {
  return content
    .flatMap((part) => {
      const text = partText(part);

      return text === '' ? [] : [text];
    })
    .join('\n');
}

/** Tool calls with their arguments as text. */
export function toToolCalls(
  calls: ReadonlyArray<{ toolName: string; input?: unknown }>,
): NonNullable<ConversationTurn['toolCalls']> {
  return calls.map(({ toolName, input }) => ({
    toolName,
    input: string.safeParse(input).data ?? JSON.stringify(input ?? null),
  }));
}

const nestedJson = z.union([z.array(z.json()), z.record(z.string(), z.json())]);

function parseJson(text: string): JSONValue {
  try {
    return z.json().parse(JSON.parse(text));
  } catch {
    return text;
  }
}

interface ArgumentValue {
  /** The property names that lead to the value. */
  keys: string;
  value: string;
}

function argumentValues(value: JSONValue, keys = ''): Array<ArgumentValue> {
  const nested = nestedJson.safeParse(value).data;

  if (nested === undefined) {
    const leaf = string.safeParse(value).data ?? JSON.stringify(value);

    return [{ keys, value: leaf }];
  }

  const entries = Object.entries(nested);

  return entries.length === 0
    ? [{ keys, value: '' }]
    : entries.flatMap(([name, item]) =>
        argumentValues(
          item,
          Array.isArray(nested) ? keys : `${keys} ${name}`.trim(),
        ),
      );
}

interface OutputText {
  text: string;
  textFields: Array<string>;
}

/**
 * What output checks read: the answer, then each tool argument as a
 * `keys: value` line. `textFields` holds the same values on their own.
 * Arguments are decoded, because JSON escapes can hide a match.
 */
export function outputText(
  answer: string,
  toolCalls: NonNullable<ConversationTurn['toolCalls']>,
): OutputText {
  const values = toolCalls.flatMap((call) =>
    argumentValues(parseJson(call.input)),
  );

  const lines = values.map(({ keys, value }) =>
    keys === '' ? value : `${keys}: ${value}`,
  );

  return {
    text: [answer, ...lines].filter((line) => line !== '').join('\n'),
    textFields: [answer, ...values.map(({ value }) => value)],
  };
}

/** The user, assistant and tool messages as plain conversation turns. */
export function toConversation(
  messages: ReadonlyArray<ModelMessage | LanguageModelV4Message>,
): Array<ConversationTurn> {
  return messages.flatMap((message): Array<ConversationTurn> => {
    const { role, content } = message;

    if (role === 'system') {
      return [];
    }

    if (!Array.isArray(content)) {
      return [{ role, content }];
    }

    const toolCalls = toToolCalls(
      content.filter((part) => part.type === 'tool-call'),
    );

    const text = extractTextFromContent(content);

    return [
      toolCalls.length > 0
        ? { role, content: text, toolCalls }
        : { role, content: text },
    ];
  });
}
