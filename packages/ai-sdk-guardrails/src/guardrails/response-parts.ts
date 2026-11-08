/** Building blocks for the responses the middleware writes itself. */

import type {
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';

export const emptyV4Usage: LanguageModelV4Usage = {
  inputTokens: {
    total: 0,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 0, text: undefined, reasoning: undefined },
};

export const finishReasonOther: LanguageModelV4FinishReason = {
  unified: 'other',
  raw: undefined,
};

function textBlock(
  text: string,
  id = 'guardrails',
): Array<LanguageModelV4StreamPart> {
  return text === ''
    ? []
    : [
        { type: 'text-start', id },
        { type: 'text-delta', id, delta: text },
        { type: 'text-end', id },
      ];
}

/** A whole response as stream parts, ending with the finish part. */
export function responseParts(
  content: Array<LanguageModelV4Content>,
  {
    finishReason = finishReasonOther,
    usage = emptyV4Usage,
  }: {
    finishReason?: LanguageModelV4FinishReason;
    usage?: LanguageModelV4Usage;
  } = {},
): Array<LanguageModelV4StreamPart> {
  return [
    ...content.flatMap((part, index): Array<LanguageModelV4StreamPart> => {
      const id = `guardrails-${index}`;

      if (part.type === 'text') {
        return textBlock(part.text, id);
      }

      return part.type === 'reasoning'
        ? [
            { type: 'reasoning-start', id },
            { type: 'reasoning-delta', id, delta: part.text },
            {
              type: 'reasoning-end',
              id,
              providerMetadata: part.providerMetadata,
            },
          ]
        : [part];
    }),
    { type: 'finish', finishReason, usage },
  ];
}

const isText = ({ type }: LanguageModelV4StreamPart): boolean =>
  type === 'text-start' || type === 'text-delta' || type === 'text-end';

/**
 * The stream with its text replaced, in the place the text started. Raw
 * provider chunks are dropped because they repeat the original text.
 */
export function withStreamText(
  parts: Array<LanguageModelV4StreamPart>,
  text: string,
): Array<LanguageModelV4StreamPart> {
  const kept = parts.filter((part) => part.type !== 'raw');

  const at = kept.findIndex((part) => isText(part) || part.type === 'finish');

  return kept.flatMap((part, index) => [
    ...(index === at ? textBlock(text) : []),
    ...(isText(part) ? [] : [part]),
  ]);
}

export function enqueueAll(
  controller: Pick<
    ReadableStreamDefaultController<LanguageModelV4StreamPart>,
    'enqueue'
  >,
  parts: Array<LanguageModelV4StreamPart>,
): void {
  for (const part of parts) {
    controller.enqueue(part);
  }
}
