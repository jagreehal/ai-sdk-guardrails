/**
 * Guardrail bundle runtime: parallel or sequential execution, per-guardrail
 * and global timeouts, cancellation, and pipeline configuration loading.
 */

import { z } from 'zod';
import type { ModelMessage } from 'ai';
import {
  outputText,
  toConversation,
  toToolCalls,
} from './guardrails/message-text';
import { rewriteMessages } from './guardrails/rewrite-messages';
import type { ConfiguredGuardrail } from './spec';
import { blockedGuardrailsOf, GuardrailsInputError } from './errors';
import { maskText } from './spec';
import { configureGuardrail } from './registry';
import { withTimeout } from './timeout';
import type {
  ConversationTurn,
  GuardrailBundle,
  GuardrailBundleResult,
  GuardrailConfig,
  GuardrailContext,
  GuardrailResult,
  PipelineConfig,
} from './enhanced-types';

/**
 * Options for running guardrails
 */
export interface RunGuardrailsOptions {
  /** Whether to throw on guardrail execution errors */
  raiseGuardrailErrors?: boolean;
  /** Whether to run guardrails in parallel */
  parallelExecution?: boolean;
  /** Timeout for individual guardrails */
  timeoutMs?: number;
  /** Global timeout for all guardrails */
  globalTimeoutMs?: number;
  /** Abort signal for cancellation */
  signal?: AbortSignal;
}

/**
 * Run multiple guardrails and return aggregated results
 */
export async function runGuardrails<TInput>(
  input: TInput,
  bundle: GuardrailBundle,
  context: GuardrailContext = {},
  options: RunGuardrailsOptions = {},
): Promise<GuardrailBundleResult> {
  return runConfiguredGuardrails(input, await instantiateGuardrails(bundle), {
    ...options,
    context,
  });
}

/** Runs guardrails that are already bound to their configuration. */
export async function runConfiguredGuardrails(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- each check decides what input it accepts
  input: unknown,
  guardrails: Array<ConfiguredGuardrail>,
  options: RunGuardrailsOptions & {
    context: GuardrailContext;
    /** Picks what a check reads instead of `input`. */
    textFor?: (spec: ConfiguredGuardrail['spec']) => string;
  },
): Promise<GuardrailBundleResult> {
  const {
    context,
    raiseGuardrailErrors = false,
    parallelExecution = true,
    timeoutMs,
    globalTimeoutMs,
    signal,
    textFor,
  } = options;

  const inputFor = ({ spec }: ConfiguredGuardrail) =>
    textFor === undefined ? input : textFor(spec);

  const startTime = Date.now();

  const results = await withTimeout(
    async (runSignal) => {
      const run = async (guardrail: ConfiguredGuardrail) =>
        runSingleGuardrail(guardrail, inputFor(guardrail), {
          context,
          timeoutMs,
          signal: runSignal,
        });

      if (parallelExecution) {
        return Promise.all(guardrails.map(async (guardrail) => run(guardrail)));
      }

      const sequential: Array<GuardrailResult> = [];

      for (const guardrail of guardrails) {
        const result = await run(guardrail);
        sequential.push(result);

        // A critical violation stops the remaining sequential checks.
        if (result.tripwireTriggered && result.severity === 'critical') {
          break;
        }
      }

      return sequential;
    },
    {
      timeoutMs: globalTimeoutMs,
      signal,
      timeoutError: () =>
        new Error(`Global timeout of ${globalTimeoutMs}ms exceeded`),
    },
  );

  if (raiseGuardrailErrors) {
    const executionFailures = results.filter((r) => r.executionFailed);

    if (executionFailures.length > 0) {
      const firstFailure = executionFailures[0]!;

      if (firstFailure.originalException) {
        throw firstFailure.originalException;
      }

      throw new Error(firstFailure.message || 'Guardrail execution failed');
    }
  }

  const totalExecutionTimeMs = Date.now() - startTime;
  const triggeredCount = results.filter((r) => r.tripwireTriggered).length;
  const failedCount = results.filter((r) => r.executionFailed).length;
  const successCount = results.length - failedCount;

  return {
    blocked: triggeredCount > 0,
    results,
    metadata: {
      totalExecutionTimeMs,
      triggeredCount,
      failedCount,
      successCount,
    },
  };
}

/**
 * Run a single guardrail with timeout and error handling
 */
async function runSingleGuardrail<TInput>(
  guardrail: ConfiguredGuardrail,
  input: TInput,
  options: {
    context: GuardrailContext;
    timeoutMs?: number;
    signal: AbortSignal;
  },
): Promise<GuardrailResult> {
  const { context, timeoutMs, signal: caller } = options;

  try {
    return await withTimeout(
      async (signal) => guardrail.run({ ...context, signal }, input),
      {
        timeoutMs,
        signal: caller,
        timeoutError: () => new Error(`Guardrail timeout after ${timeoutMs}ms`),
      },
    );
  } catch (error) {
    return {
      // A check that timed out or threw blocks (fails closed).
      tripwireTriggered: true,
      executionFailed: true,
      originalException:
        error instanceof Error ? error : new Error(String(error)),
      info: {
        guardrailName: guardrail.spec.name,
        mediaType: guardrail.spec.mediaType,
        error: error instanceof Error ? error.message : String(error),
      },
      message: `Guardrail execution failed: ${error instanceof Error ? error.message : String(error)}`,
      severity: 'high',
      context: {
        guardrailName: guardrail.spec.name,
        executedAt: new Date(),
      },
    };
  }
}

/**
 * Instantiate guardrails from a bundle configuration
 */
export async function instantiateGuardrails(
  bundle: GuardrailBundle,
): Promise<Array<ConfiguredGuardrail>> {
  return bundle.guardrails.map((config) => configureGuardrail(config));
}

/**
 * Load a pipeline configuration from an object, a JSON string, or a path to a
 * `.json` file. YAML paths throw.
 */
export async function loadPipelineConfig(
  config: string | PipelineConfig,
): Promise<PipelineConfig> {
  const source = z.string().safeParse(config);

  if (!source.success) {
    // SAFETY: config is typed `string | PipelineConfig` and is not a string.
    return config as PipelineConfig;
  }

  const text = source.data;
  let json = text;

  const isPath =
    !text.trimStart().startsWith('{') && /\.json|\.ya?ml|\//.test(text);

  if (isPath) {
    // Dynamic import keeps node:fs out of browser bundles.
    const fs = await import('node:fs/promises');
    json = await fs.readFile(text, 'utf8');

    if (text.endsWith('.yaml') || text.endsWith('.yml')) {
      throw new Error('YAML support not yet implemented');
    }
  }

  // SAFETY: the JSON is trusted caller configuration; its structure is checked
  // where it is used (validatePipelineConfig, instantiateGuardrails).
  return JSON.parse(json) as PipelineConfig;
}

const bundleSchema = z.looseObject({
  version: z.number().optional().catch(undefined),
  stageName: z.string().optional().catch(undefined),
  guardrails: z.array(z.unknown()),
});

const nameSchema = z.string().min(1);

const guardrailEntrySchema = z.looseObject({
  name: nameSchema,
  // Anything `typeof` reports as 'object': objects, arrays and null.
  config: z
    .union([z.looseObject({}), z.array(z.unknown()), z.null()])
    .optional(),
});

/**
 * Load a guardrail bundle from a bundle object or a bare array of guardrail
 * configs. Throws when the shape or any entry is invalid.
 */
export function loadGuardrailBundle<TConfig>(config: TConfig): GuardrailBundle {
  const bundle = Array.isArray(config)
    ? undefined
    : bundleSchema.safeParse(config).data;

  const entries: Array<unknown> | undefined = Array.isArray(config)
    ? config
    : bundle?.guardrails;

  if (!entries) {
    throw new Error('Invalid guardrail bundle format');
  }

  const guardrails = entries.map((entry) => {
    const parsed = guardrailEntrySchema.safeParse(entry);

    if (parsed.success) {
      // SAFETY: name is a non-empty string and config is absent or
      // object-typed; instantiateGuardrails defaults a missing config to {}.
      return parsed.data as GuardrailConfig;
    }

    const named = z.looseObject({ name: nameSchema }).safeParse(entry);

    throw new Error(
      named.success
        ? `Invalid config for guardrail '${named.data.name}'`
        : 'Invalid guardrail config: missing or invalid name',
    );
  });

  return {
    version: bundle?.version || 1,
    stageName: bundle?.stageName,
    guardrails,
  };
}

/**
 * Check plain text with a guardrail bundle. Throws a `GuardrailsInputError`,
 * with the full results in `guardrailResults`, when a check blocks it.
 */
export async function checkPlainText(
  text: string,
  bundle: GuardrailBundle,
  context?: GuardrailContext,
  options?: RunGuardrailsOptions,
): Promise<void> {
  const result = await runGuardrails(text, bundle, context, options);

  if (result.blocked) {
    const guardrailResults = result.results.filter((r) => r.tripwireTriggered);

    throw Object.assign(
      new GuardrailsInputError(blockedGuardrailsOf(guardrailResults)),
      { guardrailResults },
    );
  }
}

type Stage = 'pre_flight' | 'input' | 'output';

const latestUserText = (messages: Array<ModelMessage>): string =>
  toConversation(messages).findLast((turn) => turn.role === 'user')?.content ??
  '';

/** `context.messages` as turns, ending with the text this stage checks. */
function conversationFor(
  messages: Array<ModelMessage>,
  stage: Stage,
  text: string | undefined,
): Array<ConversationTurn> {
  const turns = toConversation(messages);
  const role = stage === 'output' ? 'assistant' : 'user';

  // Tool activity can follow the current user message, but not an answer.
  const current =
    stage === 'output'
      ? turns.at(-1)
      : turns.findLast((turn) => turn.role === 'user');

  return text === undefined ||
    (current?.role === role && current.content === text)
    ? turns
    : [...turns, { role, content: text }];
}

/**
 * Run guardrails for a specific stage in the pipeline. Pass `context.messages`
 * so LLM checks can judge the whole conversation and its tool activity.
 */
export async function runStageGuardrails<TInput>(
  input: TInput,
  pipeline: PipelineConfig,
  stage: Stage,
  context: GuardrailContext = {},
  options?: RunGuardrailsOptions,
): Promise<GuardrailBundleResult | null> {
  const bundle = pipeline[stage];

  if (!bundle) {
    return null;
  }

  const { messages } = context;

  const conversation =
    context.conversation ??
    (messages === undefined
      ? undefined
      : conversationFor(messages, stage, z.string().safeParse(input).data));

  return await runGuardrails(
    input,
    bundle,
    { ...context, conversation },
    options,
  );
}

/** What `runPipeline()` did, stage by stage. */
export interface PipelineResult<TInput, TResponse> {
  /** The stage that blocked, or undefined when everything passed. */
  blockedBy?: Stage;
  /** What `generate` received or would have: the input with PII masked. */
  input: TInput;
  /** The model's response. Absent when any stage blocked. */
  response?: TResponse;
  /** Results of the stages that ran. */
  stages: Partial<Record<Stage, GuardrailBundleResult>>;
}

/** What `generate` returns. A `generateText()` result fits. */
export interface PipelineResponse {
  text: string;
  toolCalls?: ReadonlyArray<{ toolName: string; input?: unknown }>;
}

export interface RunPipelineOptions<TInput, TResponse> {
  /** The prompt, or the AI SDK messages with the current turn included. */
  input: TInput;
  pipeline: PipelineConfig;
  /** Calls the model with the input it is given, which may be masked. */
  generate: (input: TInput) => PromiseLike<TResponse>;
  context?: Omit<GuardrailContext, 'conversation' | 'messages' | 'textFields'>;
  options?: RunGuardrailsOptions;
}

/** Applies every masking pre_flight check to the user and assistant text. */
async function maskMessages(
  messages: Array<ModelMessage>,
  bundle: GuardrailBundle,
  context: GuardrailContext,
): Promise<Array<ModelMessage>> {
  let masked = messages;

  for (const guardrail of await instantiateGuardrails(bundle)) {
    if (guardrail.spec.metadata?.masksText === true) {
      masked = await rewriteMessages(masked, (text) =>
        maskText(guardrail, context, text),
      );
    }
  }

  return masked;
}

/**
 * Runs a whole pipeline around one model call: pre_flight, input, `generate`,
 * then output, stopping at the first stage that blocks. Before the call, text
 * checks read every user message and LLM checks judge the latest. Text masked by
 * pre_flight checks replaces the original in the input stage and in what
 * `generate` receives. The output stage checks `response.text` and the
 * arguments of `response.toolCalls`.
 *
 * @example
 * ```ts
 * const { blockedBy, response } = await runPipeline({
 *   input: messages, // or a prompt string
 *   pipeline,
 *   generate: (messages) => generateText({ model, messages }),
 *   context: { llm: judgeModel },
 * });
 * ```
 */
export async function runPipeline<
  TInput extends string | Array<ModelMessage>,
  TResponse extends PipelineResponse,
>({
  input,
  pipeline,
  generate,
  context = {},
  options,
}: RunPipelineOptions<TInput, TResponse>): Promise<
  PipelineResult<TInput, TResponse>
> {
  const stages: PipelineResult<TInput, TResponse>['stages'] = {};

  let messages: Array<ModelMessage> = Array.isArray(input)
    ? input
    : [{ role: 'user', content: input }];

  const blocks = async (
    stage: Stage,
    text: string,
    {
      textFor,
      ...fields
    }: Pick<GuardrailContext, 'conversation' | 'textFields'> & {
      textFor?: (spec: ConfiguredGuardrail['spec']) => string;
    },
  ): Promise<boolean> => {
    const bundle = pipeline[stage];

    if (!bundle) {
      return false;
    }

    const result = await runConfiguredGuardrails(
      text,
      await instantiateGuardrails(bundle),
      { ...options, context: { ...context, ...fields }, textFor },
    );

    stages[stage] = result;

    return result.blocked;
  };

  // The model reads every user message, so text checks do too. Conversation-aware
  // checks judge the latest one and get the rest as history. Masking checks also
  // read assistant text in pre_flight, since text they can't inspect must block.
  const blocksInput = (stage: 'pre_flight' | 'input'): Promise<boolean> => {
    const conversation = toConversation(messages);

    const textFields = conversation.flatMap(({ role, content }) =>
      role === 'user' ? [content] : [],
    );

    const text = textFields.join('\n');

    const maskable = conversation.flatMap(({ role, content }) =>
      role === 'tool' ? [] : [content],
    );

    return blocks(stage, text, {
      conversation,
      textFields,
      textFor: ({ metadata }) => {
        if (metadata?.usesConversationHistory === true) {
          return latestUserText(messages);
        }

        return stage === 'pre_flight' && metadata?.masksText === true
          ? maskable.join('\n')
          : text;
      },
    });
  };

  if (await blocksInput('pre_flight')) {
    return { blockedBy: 'pre_flight', input, stages };
  }

  if (pipeline.pre_flight) {
    messages = await maskMessages(messages, pipeline.pre_flight, context);
  }

  // SAFETY: TInput is a message array or a string, and each branch returns the
  // same kind it was given.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY
  const masked = (
    Array.isArray(input) ? messages : latestUserText(messages)
  ) as TInput;

  if (await blocksInput('input')) {
    return { blockedBy: 'input', input: masked, stages };
  }

  const response = await generate(masked);

  const toolCalls = toToolCalls(response.toolCalls ?? []);

  const conversation: Array<ConversationTurn> = [
    ...toConversation(messages),
    { role: 'assistant', content: response.text, toolCalls },
  ];

  const { text, textFields } = outputText(response.text, toolCalls);

  if (await blocks('output', text, { conversation, textFields })) {
    return { blockedBy: 'output', input: masked, stages };
  }

  return { input: masked, response, stages };
}

function configErrors(config: GuardrailConfig, stage: string): Array<string> {
  try {
    configureGuardrail(config);

    return [];
  } catch (error) {
    return [
      `${stage} stage: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
}

/**
 * Lists what is wrong with a pipeline configuration: its shape, unknown
 * guardrails, and guardrail configs that would throw when run.
 */
export function validatePipelineConfig(config: PipelineConfig): Array<string> {
  const errors: Array<string> = [];

  if (config.version && !z.number().safeParse(config.version).success) {
    errors.push('Pipeline version must be a number');
  }

  const stages: Array<keyof PipelineConfig> = ['pre_flight', 'input', 'output'];

  for (const stage of stages) {
    const bundle = config[stage];

    if (bundle) {
      try {
        const loaded = loadGuardrailBundle(bundle);

        for (const guardrail of loaded.guardrails) {
          errors.push(...configErrors(guardrail, stage));
        }
      } catch (error) {
        errors.push(
          `Invalid ${stage} bundle: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  return errors;
}

/** Configuration helpers as one object. */
export const configUtils = {
  loadPipelineConfig,
  loadGuardrailBundle,
  validatePipelineConfig,
};

/** Runtime helpers as one object. */
export const runtimeUtils = {
  runGuardrails,
  runStageGuardrails,
  runPipeline,
  checkPlainText,
  instantiateGuardrails,
};
