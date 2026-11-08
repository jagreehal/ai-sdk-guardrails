/**
 * Internal guardrail execution engine and shared substrate.
 *
 * This module holds the performance-sensitive machinery shared by the public
 * authoring API ({@link ../guardrails}) and the V4 middleware factories
 * ({@link ./middleware-factories}): context normalization + caching, the
 * execution-summary builder, and the `executeInput/OutputGuardrails` engine. It deliberately depends on nothing in
 * `../guardrails`, so the public barrel can re-export from here without a cycle.
 */

import { z } from 'zod';
import { extractTextFromContent, toConversation } from './message-text';
import { rewriteMessages } from './rewrite-messages';
import { traceGuardrails } from './otel';
import { GuardrailTimeoutError } from '../errors';
import { withTimeout } from '../timeout';
import type {
  InputGuardrail,
  OutputGuardrail,
  GuardrailResult,
  InputGuardrailContext,
  OutputGuardrailContext,
  LanguageModelV4CallOptions,
  NormalizedGuardrailContext,
  GuardrailExecutionSummary,
  Logger,
} from '../types';

import type { GuardrailMetadata } from '../enhanced-types';

/** Detailed timing metadata is tracked only in development or when explicitly enabled. */
export const ENABLE_PERFORMANCE_TRACKING =
  process.env.NODE_ENV === 'development' ||
  process.env.GUARDRAILS_PERFORMANCE_TRACKING === 'true';

/** Metadata type of a result whose guardrail declares none. */
type DefaultMetadata = NonNullable<GuardrailResult['metadata']>;

type LogLevel = 'none' | 'error' | 'warn' | 'info' | 'debug';

const normalizedContextCache = new WeakMap<
  LanguageModelV4CallOptions,
  NormalizedGuardrailContext
>();

/** Builds the canonical "guardrail failed" result used at every catch site. */
export function guardrailErrorResult<M extends GuardrailMetadata>(
  guardrailName: string,
  cause: unknown,
  extra?: {
    message?: string;
    metadata?: M;
    infoError?: string;
    context?: GuardrailResult<M>['context'];
  },
): GuardrailResult<M> {
  const errMsg = cause instanceof Error ? cause.message : String(cause);
  const failureMetadata: DefaultMetadata = { error: errMsg };

  const result: GuardrailResult<M> = {
    tripwireTriggered: true,
    executionFailed: true,
    message: extra?.message ?? `Guardrail execution failed: ${errMsg}`,
    severity: 'critical',
    // SAFETY: M describes a guardrail's success metadata. Failure results always
    // carry `{ error }` instead, and consumers detect them via `info.executionFailed`.
    metadata: extra?.metadata ?? (failureMetadata as M),
    info: {
      guardrailName,
      executionFailed: true,
      error: extra?.infoError ?? errMsg,
    },
  };

  if (extra?.context) {
    result.context = extra.context;
  }

  return result;
}

const PRIORITY_ORDER = { critical: 4, high: 3, medium: 2, low: 1 } as const;

/**
 * Filters out disabled guardrails and sorts the rest by descending priority.
 * Shared by the input and output engines so the ordering rule lives once.
 */
function prepareGuardrails<
  G extends { enabled?: boolean; priority?: keyof typeof PRIORITY_ORDER },
>(guardrails: Array<G>): Array<G> {
  return guardrails
    .filter((g) => g.enabled !== false)
    .toSorted(
      (a, b) =>
        (PRIORITY_ORDER[b.priority || 'medium'] || 2) -
        (PRIORITY_ORDER[a.priority || 'medium'] || 2),
    );
}

/** Builds result context; timing fields are included only when performance tracking is on. */
export function createConditionalContext(
  guardrailName: string,
  guardrailVersion?: string,
  executionTimeMs?: number,
  existingContext?: GuardrailResult['context'],
): NonNullable<GuardrailResult['context']> {
  if (!ENABLE_PERFORMANCE_TRACKING) {
    return {
      guardrailName,
      ...existingContext,
    };
  }

  return {
    guardrailName,
    guardrailVersion,
    executedAt: new Date(),
    executionTimeMs,
    ...existingContext,
  };
}

/**
 * Decides whether streaming should stop. `true` stops after two violations or
 * any critical one, a number stops after that many, a function decides itself.
 */
export function checkStreamStopCondition<M extends GuardrailMetadata>(
  stopConfig:
    | boolean
    | number
    | ((
        violations: Array<{
          chunkIndex: number;
          summary: GuardrailExecutionSummary<M>;
        }>,
      ) => boolean),
  violations: Array<{
    chunkIndex: number;
    summary: GuardrailExecutionSummary<M>;
  }>,
): boolean {
  if (stopConfig === true) {
    const criticalViolations = violations.filter((v) =>
      v.summary.blockedResults.some(
        (r) => (r.severity ?? 'medium') === 'critical',
      ),
    );

    return violations.length >= 2 || criticalViolations.length > 0;
  }

  if (stopConfig === false) {
    return false;
  }

  if (stopConfig instanceof Function) {
    return stopConfig(violations);
  }

  return violations.length >= stopConfig;
}

type LogOptions = Required<Pick<ExecuteOptions, 'logLevel' | 'logger'>>;

/** Reports a failed or triggered guardrail at the configured level. */
function logResult<M extends GuardrailMetadata>(
  stage: 'Input' | 'Output',
  result: GuardrailResult<M>,
  { logLevel, logger }: LogOptions,
): void {
  if (logLevel === 'none' || !result.tripwireTriggered) {
    return;
  }

  const name = result.context?.guardrailName ?? result.info?.guardrailName;
  const failed = result.executionFailed ?? result.info?.executionFailed;

  if (failed === true) {
    logger.error(`${stage} guardrail "${name}" failed: ${result.message}`);
  } else if (logLevel !== 'error') {
    logger.warn(`${stage} guardrail "${name}" triggered: ${result.message}`);
  }
}

/**
 * Runs guardrails and turns a throw or a timeout into a blocking result. In
 * sequence, `continueOnFailure: false` stops at the first tripwire.
 */
async function runGuardrails<
  M extends GuardrailMetadata,
  G extends { name: string; version?: string },
>(
  guardrails: Array<G>,
  invoke: (
    guardrail: G,
    signal: AbortSignal,
  ) => Promise<GuardrailResult<M>> | GuardrailResult<M>,
  options: ExecuteOptions,
): Promise<Array<GuardrailResult<M>>> {
  const {
    parallel = true,
    timeout = 30_000,
    continueOnFailure = true,
    signal: caller,
  } = options;

  const run = async (guardrail: G): Promise<GuardrailResult<M>> => {
    const { name, version } = guardrail;
    const startedAt = Date.now();

    const result = await withTimeout(
      async (signal) => invoke(guardrail, signal),
      {
        timeoutMs: timeout,
        signal: caller,
        timeoutError: () => new GuardrailTimeoutError(name, timeout),
      },
    ).catch((error: unknown) => guardrailErrorResult<M>(name, error));

    return {
      ...result,
      context: {
        guardrailName: name,
        guardrailVersion: version,
        executedAt: new Date(),
        executionTimeMs: Date.now() - startedAt,
        ...result.context,
      },
    };
  };

  if (parallel) {
    return Promise.all(guardrails.map(async (guardrail) => run(guardrail)));
  }

  const results: Array<GuardrailResult<M>> = [];

  for (const guardrail of guardrails) {
    const result = await run(guardrail);
    results.push(result);

    if (result.tripwireTriggered && !continueOnFailure) {
      break;
    }
  }

  return results;
}

/**
 * Normalizes AI SDK call options into a guardrail context. Results are cached
 * per params object.
 */
export function normalizeGuardrailContext(
  params: LanguageModelV4CallOptions,
): NormalizedGuardrailContext {
  const cached = normalizedContextCache.get(params);

  if (cached) {
    return cached;
  }

  const promptMessages = Array.isArray(params.prompt) ? params.prompt : [];
  const systemMessage = promptMessages.find((msg) => msg.role === 'system');

  // In the LanguageModel prompt format a system message carries a plain
  // string; only user/assistant/tool messages carry part arrays.
  const systemContent = systemMessage?.content;

  const system = Array.isArray(systemContent)
    ? extractTextFromContent(systemContent)
    : (systemContent ?? '');

  const messages = toConversation(promptMessages);

  // Tool results stay in `messages` (role `tool`) but not in `prompt`, so
  // rails that read `prompt` judge what the user and assistant said.
  const conversation = messages.filter((m) => m.role !== 'tool');

  const prompt =
    conversation.length === 1 && conversation[0]?.role === 'user'
      ? conversation[0].content
      : conversation.map((m) => m.content).join(' ');

  const normalized = {
    prompt,
    messages,
    system,
    maxOutputTokens: params.maxOutputTokens,
    temperature: params.temperature,
    modelParams: {
      topP: params.topP,
      topK: params.topK,
      frequencyPenalty: params.frequencyPenalty,
      presencePenalty: params.presencePenalty,
      seed: params.seed,
      stopSequences: params.stopSequences,
    },
  };

  normalizedContextCache.set(params, normalized);

  return normalized;
}

const normalizedContextSchema = z.object({
  prompt: z.string(),
  messages: z.array(z.unknown()),
});

function isNormalizedContext(
  params: LanguageModelV4CallOptions | InputGuardrailContext,
): params is NormalizedGuardrailContext {
  return normalizedContextSchema.safeParse(params).success;
}

/**
 * Converts either raw AI SDK params or an already-normalized context
 * into a NormalizedGuardrailContext for guardrail execution.
 */
export function toNormalizedGuardrailContext(
  params: LanguageModelV4CallOptions | InputGuardrailContext,
): NormalizedGuardrailContext {
  if (isNormalizedContext(params)) {
    return params;
  }

  // SAFETY: normalizeGuardrailContext only reads `prompt` (falling back to no
  // messages when it is not a message array) and optional sampling settings,
  // which every remaining member of the union either carries or omits.
  return normalizeGuardrailContext(params as LanguageModelV4CallOptions);
}

/** Summarizes a batch of guardrail results: blocked results, timings and pass/block counts. */
export function createExecutionSummary<
  M extends GuardrailMetadata = DefaultMetadata,
>(
  results: Array<GuardrailResult<M>>,
  startTime: number,
): GuardrailExecutionSummary<M> {
  const endTime = Date.now();
  const totalExecutionTime = endTime - startTime;
  const blockedResults = results.filter((r) => r.tripwireTriggered);

  const execTimes = results.flatMap((r) => r.context?.executionTimeMs ?? []);

  const avgTime =
    execTimes.length > 0
      ? execTimes.reduce((a, b) => a + b, 0) / execTimes.length
      : 0;

  const stats = {
    passed: results.filter((r) => !r.tripwireTriggered).length,
    blocked: blockedResults.length,
    failed: results.filter((r) => r.executionFailed === true).length,
    averageExecutionTime: avgTime,
  };

  return {
    allResults: results,
    blockedResults,
    totalExecutionTime,
    guardrailsExecuted: results.length,
    stats,
  };
}

/** Shared execution options accepted by both engines. */
interface ExecuteOptions {
  /** Execute guardrails in parallel (default: true) */
  parallel?: boolean;
  /** Maximum execution time in milliseconds */
  timeout?: number;
  /** The caller's signal; aborts the guardrails that are still running */
  signal?: AbortSignal;
  /** Whether to continue on first failure */
  continueOnFailure?: boolean;
  /** Logging level */
  logLevel?: LogLevel;
  /** Custom logger instance */
  logger?: Logger;
}

/**
 * Executes input guardrails with enhanced performance monitoring and error handling
 * @param guardrails - Array of input guardrails to execute
 * @param params - Parameters for guardrail execution
 * @param options - Execution options
 * @returns Promise resolving to array of guardrail results
 */
export async function executeInputGuardrails<
  M extends GuardrailMetadata = DefaultMetadata,
>(
  guardrails: Array<InputGuardrail<M>>,
  params: InputGuardrailContext,
  options: ExecuteOptions = {},
): Promise<Array<GuardrailResult<M>>> {
  const { logLevel = 'warn', logger = console } = options;

  const enabledGuardrails = prepareGuardrails(guardrails);

  if (enabledGuardrails.length === 0) {
    return [];
  }

  return traceGuardrails('input', enabledGuardrails.length, async () => {
    const context = toNormalizedGuardrailContext(params);

    const results = await runGuardrails<M, InputGuardrail<M>>(
      enabledGuardrails,
      (guardrail, signal) => guardrail.execute(context, { signal }),
      options,
    );

    for (const result of results) {
      logResult('Input', result, { logLevel, logger });
    }

    return results;
  });
}

/** What an input stage produced: the params to send on, and every result. */
interface InputStage<M extends GuardrailMetadata> {
  /** The call options, with the prompt rewritten by any `rewriteText`. */
  params: LanguageModelV4CallOptions;
  /** The context the last guardrails ran with. */
  context: NormalizedGuardrailContext;
  results: Array<GuardrailResult<M>>;
}

/**
 * Runs input guardrails for a model call. Guardrails with `rewriteText` go
 * first; the others then check the rewritten prompt, which is what the model
 * receives.
 */
export async function runInputStage<M extends GuardrailMetadata>({
  guardrails,
  params,
  toContext,
  options,
}: {
  guardrails: Array<InputGuardrail<M>>;
  params: LanguageModelV4CallOptions;
  toContext: (params: LanguageModelV4CallOptions) => NormalizedGuardrailContext;
  options: ExecuteOptions;
}): Promise<InputStage<M>> {
  const rewriters = guardrails.filter(
    (g) => g.enabled !== false && g.rewriteText !== undefined,
  );

  const context = toContext(params);

  if (rewriters.length === 0) {
    const results = await executeInputGuardrails(guardrails, context, options);

    return { params, context, results };
  }

  const first = await executeInputGuardrails(rewriters, context, options);

  if (first.some((result) => result.tripwireTriggered)) {
    return { params, context, results: first };
  }

  let { prompt } = params;

  for (const { rewriteText } of rewriters) {
    if (rewriteText !== undefined) {
      prompt = await rewriteMessages(prompt, rewriteText);
    }
  }

  const rewritten = { ...params, prompt };
  const rewrittenContext = toContext(rewritten);

  const rest = await executeInputGuardrails(
    guardrails.filter((g) => !rewriters.includes(g)),
    rewrittenContext,
    options,
  );

  return {
    params: rewritten,
    context: rewrittenContext,
    results: [...first, ...rest],
  };
}

/**
 * Executes output guardrails with enhanced performance monitoring and error handling
 * @param guardrails - Array of output guardrails to execute
 * @param params - Parameters for guardrail execution
 * @param options - Execution options
 * @returns Promise resolving to array of guardrail results
 */
export async function executeOutputGuardrails<
  M extends GuardrailMetadata = DefaultMetadata,
>(
  guardrails: Array<OutputGuardrail<M>>,
  params: OutputGuardrailContext,
  options: ExecuteOptions & {
    /** Accumulated text for streaming scenarios */
    accumulatedText?: string;
  } = {},
): Promise<Array<GuardrailResult<M>>> {
  const { logLevel = 'warn', logger = console } = options;

  const enabledGuardrails = prepareGuardrails(guardrails);

  if (enabledGuardrails.length === 0) {
    return [];
  }

  return traceGuardrails('output', enabledGuardrails.length, async () => {
    const results = await runGuardrails<M, OutputGuardrail<M>>(
      enabledGuardrails,
      (guardrail, signal) =>
        guardrail.execute(params, options.accumulatedText, { signal }),
      options,
    );

    for (const result of results) {
      logResult('Output', result, { logLevel, logger });
    }

    return results;
  });
}

/**
 * Callable check that works across realms (vm contexts, iframes, workers),
 * where `instanceof Function` is false for real functions.
 */
export function isCallable<T>(
  value: T,
): value is Extract<T, (...args: Array<never>) => void> {
  return Object.prototype.toString.call(value).endsWith('Function]');
}

/** Object check that works across realms, unlike `instanceof Object`. */
export function isObjectLike(value: unknown): value is object {
  return value !== null && Object(value) === value;
}
