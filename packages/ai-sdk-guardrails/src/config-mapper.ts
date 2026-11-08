/**
 * Maps the OpenAI guardrails config format (https://guardrails.openai.com) to
 * the `withGuardrails` config format.
 */

import { z } from 'zod';
import type {
  ConversationTurn,
  GuardrailConfig,
  GuardrailContext,
  GuardrailResult,
  PipelineConfig,
} from './enhanced-types';
import { defineInputGuardrail, defineOutputGuardrail } from './guardrails';
import { toNormalizedGuardrailContext } from './guardrails/internal';
import { outputText, toToolCalls } from './guardrails/message-text';
import { extractContent } from './guardrails/output';
// Registers the OpenAI guardrail specs in defaultRegistry.
import './openai-guardrails';
import { configureGuardrail } from './registry';
import type { GuardrailSpec } from './spec';
import { maskText } from './spec';
import type { AIResult, InputGuardrail, OutputGuardrail } from './types';

/** Names the check in the message of a blocking result. */
function toResult(name: string, result: GuardrailResult): GuardrailResult {
  return {
    ...result,
    message:
      result.message ??
      (result.tripwireTriggered ? `Blocked by ${name}` : undefined),
  };
}

function describe({
  name,
  description,
  metadata,
}: GuardrailSpec): Pick<
  InputGuardrail,
  'name' | 'description' | 'version' | 'tags'
> {
  return {
    name,
    description,
    version: metadata?.version ?? '1.0.0',
    tags: metadata?.tags ?? [],
  };
}

function mapToInputGuardrail(
  config: GuardrailConfig,
  context: GuardrailContext,
  stage: 'pre_flight' | 'input',
): InputGuardrail {
  const guardrail = configureGuardrail(config);
  const { spec } = guardrail;
  const masks = stage === 'pre_flight' && spec.metadata?.masksText === true;

  return defineInputGuardrail({
    ...describe(spec),
    rewriteText: masks
      ? (text) => maskText(guardrail, context, text)
      : undefined,
    execute: async (params, { signal } = {}) => {
      const { prompt, messages } = toNormalizedGuardrailContext(params);

      // Conversation-aware checks get the history separately.
      const latest =
        spec.metadata?.usesConversationHistory === true
          ? messages.findLast((message) => message.role === 'user')?.content
          : undefined;

      const result = await guardrail.run(
        {
          ...context,
          signal,
          conversation: messages,
          textFields: messages.flatMap(({ role, content }) =>
            role === 'tool' ? [] : [content],
          ),
        },
        latest ?? prompt,
      );

      return toResult(spec.name, result);
    },
  });
}

const toolCallSchema = z.object({
  toolName: z.string(),
  input: z.unknown(),
});

const resultSchema = z.object({
  content: z.array(z.looseObject({ type: z.string() })),
});

/** Tool calls in a model response, with their arguments as text. */
function toolCallsOf(
  result: AIResult,
): NonNullable<ConversationTurn['toolCalls']> {
  const content = resultSchema.safeParse(result).data?.content ?? [];

  return toToolCalls(
    content.flatMap((part) => {
      const call =
        part.type === 'tool-call' ? toolCallSchema.safeParse(part).data : null;

      return call === null || call === undefined ? [] : [call];
    }),
  );
}

function mapToOutputGuardrail(
  config: GuardrailConfig,
  context: GuardrailContext,
): OutputGuardrail {
  const guardrail = configureGuardrail(config);
  const { spec } = guardrail;

  return defineOutputGuardrail({
    ...describe(spec),
    execute: async (
      { input, result },
      accumulatedText = '',
      { signal } = {},
    ) => {
      const { text, object } = extractContent(result);
      const toolCalls = toolCallsOf(result);

      const answer =
        accumulatedText ||
        text ||
        (object === undefined || object === null ? '' : JSON.stringify(object));

      // Tool arguments are checked too: data can leak there, and a response can
      // hold nothing but tool calls.
      const { text: checked, textFields } = outputText(answer, toolCalls);

      const conversation: Array<ConversationTurn> = [
        ...toNormalizedGuardrailContext(input).messages,
        { role: 'assistant', content: answer, toolCalls },
      ];

      return toResult(
        spec.name,
        await guardrail.run(
          { ...context, signal, conversation, textFields },
          checked,
        ),
      );
    },
  });
}

/** Guardrail arrays for `withGuardrails()`, produced from an OpenAI config. */
export type GuardrailsConfigFromOpenAI = {
  inputGuardrails?: Array<InputGuardrail>;
  outputGuardrails?: Array<OutputGuardrail>;
};

/**
 * Converts an OpenAI PipelineConfig (pre_flight, input, output stages) to the
 * `withGuardrails()` config format. Throws on an unknown guardrail name or an
 * invalid config, so every configured check runs. `Contains PII` in
 * pre_flight masks the prompt before the model and the other checks see it.
 *
 * @param openAIConfig - OpenAI guardrails config format
 * @param context - What the checks need: `llm` for LLM checks (Jailbreak, Off
 *   Topic, …) and `openaiApiKey` for Moderation and Hallucination Detection
 *   (defaults to `OPENAI_API_KEY`)
 * @returns Config object compatible with `withGuardrails()` API
 *
 * @example
 * ```typescript
 * import { openai } from '@ai-sdk/openai';
 * import { withGuardrails } from 'ai-sdk-guardrails';
 * import { mapOpenAIConfigToGuardrails } from 'ai-sdk-guardrails/config';
 *
 * const openAIConfig = {
 *   version: 1,
 *   input: {
 *     version: 1,
 *     guardrails: [
 *       { name: 'Contains PII', config: { entities: ['EMAIL_ADDRESS'] } }
 *     ]
 *   }
 * };
 *
 * const guardrailsConfig = mapOpenAIConfigToGuardrails(openAIConfig, {
 *   llm: openai('gpt-4o-mini'),
 * });
 * const model = withGuardrails({ model: openai('gpt-4o'), ...guardrailsConfig });
 * ```
 */
export function mapOpenAIConfigToGuardrails(
  openAIConfig: PipelineConfig,
  context: GuardrailContext = {},
): GuardrailsConfigFromOpenAI {
  // pre_flight and input both run before the model call, so both become
  // inputGuardrails.
  const inputGuardrails = (['pre_flight', 'input'] as const).flatMap((stage) =>
    (openAIConfig[stage]?.guardrails ?? []).map((config) =>
      mapToInputGuardrail(config, context, stage),
    ),
  );

  const outputGuardrails = (openAIConfig.output?.guardrails ?? []).map(
    (config) => mapToOutputGuardrail(config, context),
  );

  return {
    ...(inputGuardrails.length > 0 && { inputGuardrails }),
    ...(outputGuardrails.length > 0 && { outputGuardrails }),
  };
}
