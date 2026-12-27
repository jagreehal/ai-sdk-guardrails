/**
 * Adapters that turn input and output guardrails into `GuardrailSpec`s so they
 * can be registered and run by the spec runtime.
 */

import { z } from 'zod';
import type {
  InputGuardrail,
  OutputGuardrail,
  InputGuardrailContext,
  OutputGuardrailContext,
} from '../types';
import { GuardrailSpec } from '../spec';
import { defaultRegistry } from '../registry';
import type { GuardrailContext } from '../enhanced-types';

/** The config type `GuardrailSpec` defaults to. */
type SpecConfig = z.output<GuardrailSpec['configSchema']>;

/** These guardrails take no config, so any config value is accepted. */
const anyConfig = z.custom<SpecConfig>();

/**
 * Convert an input guardrail to a GuardrailSpec so it can be registered and
 * run by the spec runtime.
 */
export function guardrailToSpec(guardrail: InputGuardrail): GuardrailSpec {
  return new GuardrailSpec<GuardrailContext, unknown, SpecConfig>(
    guardrail.name,
    guardrail.description || `Guardrail: ${guardrail.name}`,
    'text/plain',
    anyConfig,
    // SAFETY: `registerGuardrails` passes an input guardrail context here.
    ({ signal }, input) =>
      guardrail.execute(input as InputGuardrailContext, { signal }),
    undefined,
    {
      engine: 'custom',
      version: guardrail.version,
      tags: guardrail.tags,
      category: 'security',
    },
  );
}

/**
 * Convert an output guardrail to a GuardrailSpec.
 */
export function outputGuardrailToSpec(
  guardrail: OutputGuardrail,
): GuardrailSpec {
  return new GuardrailSpec<GuardrailContext, unknown, SpecConfig>(
    guardrail.name,
    guardrail.description || `Output guardrail: ${guardrail.name}`,
    'text/plain',
    anyConfig,
    (context, input) => {
      const { accumulatedText, signal } = context;

      return guardrail.execute(
        // SAFETY: `registerGuardrails` passes an output guardrail context here.
        input as OutputGuardrailContext,
        accumulatedText,
        { signal },
      );
    },
    undefined,
    {
      engine: 'custom',
      version: guardrail.version,
      tags: guardrail.tags,
      category: 'security',
    },
  );
}

/** The context for plain text, readable by input and output guardrails alike. */
function contextForText(
  text: string,
  conversation: GuardrailContext['conversation'] = [],
) {
  return {
    prompt: text,
    messages: [{ role: 'user' as const, content: text }],
    system: '',
    input: {
      prompt:
        conversation.findLast((turn) => turn.role === 'user')?.content ?? '',
      messages: conversation,
      system: '',
    },
    result: { text },
  };
}

/**
 * Register guardrails in the default registry, optionally prefixing names. They
 * accept the text a pipeline stage checks, or an input or output context.
 */
export function registerGuardrails(
  guardrails: Array<InputGuardrail | OutputGuardrail>,
  options?: {
    prefix?: string;
  },
): void {
  const prefix = options?.prefix || '';

  for (const guardrail of guardrails) {
    // SAFETY: both kinds share every field except `execute`, and the input
    // below decides which of its signatures is called.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY
    const asInput = guardrailToSpec(guardrail as InputGuardrail);
    // SAFETY: as above.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY
    const asOutput = outputGuardrailToSpec(guardrail as OutputGuardrail);

    defaultRegistry.registerSpec(
      new GuardrailSpec(
        prefix ? `${prefix}-${guardrail.name}` : guardrail.name,
        asInput.description,
        asInput.mediaType,
        asInput.configSchema,
        (context, input, config) => {
          const text = z.string().safeParse(input).data;

          if (text !== undefined) {
            return asOutput.checkFn(
              context,
              contextForText(text, context.conversation),
              config,
            );
          }

          const isOutput = z.object({ result: z.object({}) }).safeParse(input);

          return (isOutput.success ? asOutput : asInput).checkFn(
            context,
            input,
            config,
          );
        },
        undefined,
        asInput.metadata,
      ),
    );
  }
}
