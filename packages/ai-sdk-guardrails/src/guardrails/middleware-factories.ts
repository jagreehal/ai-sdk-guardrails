/**
 * AI SDK v7 (provider V4) middleware factories for guardrails.
 *
 * These adapt the `executeInput/OutputGuardrails` engine ({@link ./internal}) to
 * the `LanguageModelV4Middleware` lifecycle (`transformParams` / `wrapGenerate`
 * / `wrapStream`), including the buffer/progressive stream modes and the
 * auto-retry loop. They are the lower-level form behind {@link ../guardrails}'s
 * `withGuardrails`; prefer that for the common path.
 */

import type { GuardrailMetadata } from '../enhanced-types';
import {
  blockedGuardrailsOf,
  GuardrailsInputError,
  GuardrailsOutputError,
} from '../errors';
import {
  createDefaultBuildRetryParams,
  findGuardrailForResult,
  resolveRetryConfig,
} from './retry-helpers';
import { backoffWait, resolveBackoff } from '../timeout';
import {
  checkStreamStopCondition,
  createExecutionSummary,
  executeOutputGuardrails,
  normalizeGuardrailContext,
  runInputStage,
} from './internal';
import {
  snapshotGenerateResultText,
  syncGenerateResultTextAfterGuardrails,
} from './generate-result-sync';
import {
  emptyV4Usage,
  enqueueAll,
  finishReasonOther,
  responseParts,
  withStreamText,
} from './response-parts';
import type {
  StreamedOutputSnapshot,
  BlockedOutputResult,
  OutputGuardrail,
  GuardrailResult,
  AIResult,
  LanguageModelV4,
  LanguageModelV4Middleware,
  LanguageModelV4CallOptions,
  LanguageModelV4FinishReason,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolCall,
  LanguageModelV4Usage,
  InputGuardrailsMiddlewareConfig,
  NormalizedGuardrailContext,
  OutputGuardrailsMiddlewareConfig,
  GuardrailExecutionSummary,
  RequestContext,
} from '../types';

type V4StreamTransform = TransformStream<
  LanguageModelV4StreamPart,
  LanguageModelV4StreamPart
>;

/** The normalized context of a call, with the request context when there is one. */
function contextOf<TContext>(
  params: LanguageModelV4CallOptions,
  requestContext: RequestContext<TContext> | undefined,
): NormalizedGuardrailContext {
  const base = normalizeGuardrailContext(params);

  // SAFETY: guardrails treat requestContext.metadata as an opaque value the
  // caller supplied; TContext only types the caller's side of it.
  return requestContext === undefined
    ? base
    : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY
      ({ ...base, requestContext } as NormalizedGuardrailContext);
}

const blockedText = (
  stage: 'Input' | 'Output',
  results: Array<GuardrailResult>,
) => `[${stage} blocked: ${results.map((r) => r.message).join(', ')}]`;

/**
 * Input results blocked in `transformParams`, keyed by the params object it
 * returns (the AI SDK passes that same object to `wrapGenerate`/`wrapStream`).
 */
const blockedInputs = new WeakMap<
  LanguageModelV4CallOptions,
  Array<GuardrailResult>
>();

/**
 * View a provider-level or streamed result as the `AIResult` that output
 * guardrails receive.
 */
export function asGuardrailResult(
  result: BlockedOutputResult | { text: string },
): AIResult {
  // SAFETY: output guardrails read results structurally (extractContent and
  // optional text/content/usage/finishReason/toolCalls fields). In middleware
  // the value is the provider's V4 result or a streamed partial rather than
  // the generateText result that AIResult names.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY
  return result as AIResult;
}

interface BlockedCall<M> {
  summary: GuardrailExecutionSummary<M>;
  context: NormalizedGuardrailContext;
  params: LanguageModelV4CallOptions;
}

type CompleteMiddleware = Required<
  Pick<
    LanguageModelV4Middleware,
    'specificationVersion' | 'transformParams' | 'wrapGenerate' | 'wrapStream'
  >
>;

/** An input config whose callback also receives the params sent on. */
export type InputMiddlewareConfig<M, TContext> = Omit<
  InputGuardrailsMiddlewareConfig<M, TContext>,
  'onInputBlocked'
> & {
  onBlocked?: (blocked: BlockedCall<M>) => void | Promise<void>;
};

/** The input lifecycle shared by every guardrail middleware. */
export function createInputMiddleware<M extends GuardrailMetadata, TContext>({
  inputGuardrails,
  context: requestContext,
  executionOptions = {},
  onBlocked,
  throwOnBlocked = false,
}: InputMiddlewareConfig<M, TContext>): CompleteMiddleware {
  return {
    specificationVersion: 'v4' as const,
    transformParams: async ({ params: originalParams }) => {
      const startTime = Date.now();

      const { params, context, results } = await runInputStage<M>({
        guardrails: inputGuardrails,
        params: originalParams,
        options: { ...executionOptions, signal: originalParams.abortSignal },
        toContext: (callOptions) => contextOf(callOptions, requestContext),
      });

      // A cancelled call is not a violation, even if a guardrail failed on it.
      originalParams.abortSignal?.throwIfAborted();

      const blockedResults = results.filter((r) => r.tripwireTriggered);

      if (blockedResults.length === 0) {
        return params;
      }

      await onBlocked?.({
        summary: createExecutionSummary<M>(results, startTime),
        context,
        params,
      });

      if (throwOnBlocked) {
        throw new GuardrailsInputError(blockedGuardrailsOf(blockedResults));
      }

      blockedInputs.set(params, blockedResults);

      return Object.assign(params, { guardrailsBlocked: blockedResults });
    },

    wrapGenerate: async ({ doGenerate, params }) => {
      const blockedResults = blockedInputs.get(params);

      if (blockedResults === undefined) {
        return doGenerate();
      }

      const text = blockedText('Input', blockedResults);

      return Object.assign(
        {
          content: [{ type: 'text' as const, text }],
          finishReason: finishReasonOther,
          usage: emptyV4Usage,
          warnings: [],
          response: { headers: {} },
        },
        { text, rawCall: { rawPrompt: params.prompt, rawSettings: {} } },
      );
    },

    wrapStream: async ({ doStream, params }) => {
      const blockedResults = blockedInputs.get(params);

      if (blockedResults === undefined) {
        return doStream();
      }

      const text = blockedText('Input', blockedResults);

      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            enqueueAll(controller, responseParts([{ type: 'text', text }]));
            controller.close();
          },
        }),
      };
    },
  };
}

/**
 * Creates an input guardrails middleware that executes before AI calls.
 *
 * @internal Advanced API - Use withGuardrails() for simpler usage
 * @param config - Input guardrails configuration
 * @returns AI SDK middleware that executes input guardrails
 */
export function inputGuardrailsMiddleware<
  M extends GuardrailMetadata = GuardrailMetadata,
>({
  onInputBlocked,
  ...config
}: InputGuardrailsMiddlewareConfig<M>): LanguageModelV4Middleware {
  return createInputMiddleware({
    ...config,
    onBlocked: ({ summary, context }) => onInputBlocked?.(summary, context),
  });
}

/** An output config whose callback also receives the call's params. */
export type OutputMiddlewareConfig<M, TContext> = Omit<
  OutputGuardrailsMiddlewareConfig<M, TContext>,
  'onOutputBlocked'
> & {
  onBlocked?: (
    blocked: BlockedCall<M> & { result: BlockedOutputResult },
  ) => void | Promise<void>;
};

/** The output lifecycle shared by every guardrail middleware. */
export function createOutputMiddleware<M extends GuardrailMetadata, TContext>({
  outputGuardrails,
  context: requestContext,
  executionOptions = {},
  onBlocked,
  throwOnBlocked = false,
  replaceOnBlocked = true,
  streamMode = 'buffer',
  retry,
  stopOnGuardrailViolation = false,
}: OutputMiddlewareConfig<M, TContext>): Omit<
  CompleteMiddleware,
  'transformParams'
> {
  const evaluate = async (
    params: LanguageModelV4CallOptions,
    result: BlockedOutputResult,
    accumulatedText?: string,
  ): Promise<GuardrailExecutionSummary<M>> => {
    const startTime = Date.now();

    const results = await executeOutputGuardrails<M>(
      outputGuardrails,
      {
        input: contextOf(params, requestContext),
        result: asGuardrailResult(result),
      },
      { ...executionOptions, accumulatedText, signal: params.abortSignal },
    );

    params.abortSignal?.throwIfAborted();

    return createExecutionSummary<M>(results, startTime);
  };

  const notify = async (
    summary: GuardrailExecutionSummary<M>,
    params: LanguageModelV4CallOptions,
    result: BlockedOutputResult,
  ): Promise<void> =>
    onBlocked?.({
      summary,
      context: contextOf(params, requestContext),
      params,
      result,
    });

  /** Calls the model again until a response passes, up to the retry limit. */
  const retryBlocked = async ({
    summary,
    params,
    result,
    model,
  }: {
    summary: GuardrailExecutionSummary<M>;
    params: LanguageModelV4CallOptions;
    result: BlockedOutputResult;
    model: LanguageModelV4;
  }): Promise<LanguageModelV4GenerateResult | undefined> => {
    const blocking = summary.blockedResults
      .map((r) => findGuardrailForResult(r, outputGuardrails))
      .filter((g): g is OutputGuardrail<M> => g !== undefined);

    const { maxRetries, backoffMs } = resolveRetryConfig(retry, blocking);

    if (retry?.onlyWhen && !retry.onlyWhen(summary)) {
      return undefined;
    }

    let lastParams = params;
    let lastResult = result;
    let lastSummary = summary;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      await backoffWait(resolveBackoff(backoffMs, attempt), params.abortSignal);

      const buildRetryParams =
        retry?.buildRetryParams ??
        createDefaultBuildRetryParams({
          outputGuardrails,
          multipleBlockedStrategy:
            retry?.multipleBlockedStrategy ?? 'highest-severity',
          attempt,
          maxRetries,
        });

      const nextParams = buildRetryParams({
        summary: lastSummary,
        originalParams: params,
        lastParams,
        lastResult: asGuardrailResult(lastResult),
      });

      const next = await model.doGenerate(nextParams);
      const before = snapshotGenerateResultText(next);
      const nextSummary = await evaluate(nextParams, next);

      if (nextSummary.blockedResults.length === 0) {
        return syncGenerateResultTextAfterGuardrails(next, before);
      }

      lastParams = nextParams;
      lastResult = next;
      lastSummary = nextSummary;
    }

    return undefined;
  };

  /** Holds the whole stream back, then checks it once. */
  const bufferedTransform = (
    params: LanguageModelV4CallOptions,
    model: LanguageModelV4,
  ): V4StreamTransform => {
    let text = '';
    let usage: LanguageModelV4Usage | undefined;
    let finishReason: LanguageModelV4FinishReason | undefined;
    const chunks: Array<LanguageModelV4StreamPart> = [];
    const toolCalls: Array<LanguageModelV4ToolCall> = [];

    return new TransformStream({
      transform(chunk) {
        if (chunk.type === 'text-delta') {
          text += chunk.delta;
        } else if (chunk.type === 'tool-call') {
          toolCalls.push(chunk);
        } else if (chunk.type === 'finish') {
          ({ usage, finishReason } = chunk);
        }

        chunks.push(chunk);
      },
      async flush(controller) {
        const result: StreamedOutputSnapshot = {
          text,
          content: [{ type: 'text', text }, ...toolCalls],
          usage,
          finishReason,
        };

        const before = snapshotGenerateResultText(result);
        const summary = await evaluate(params, result, text);

        if (summary.blockedResults.length === 0) {
          syncGenerateResultTextAfterGuardrails(result, before);

          enqueueAll(
            controller,
            result.text === text ? chunks : withStreamText(chunks, result.text),
          );

          return;
        }

        const repaired = await retryBlocked({ summary, params, result, model });

        if (repaired !== undefined) {
          enqueueAll(controller, responseParts(repaired.content, repaired));

          return;
        }

        await notify(summary, params, result);

        if (throwOnBlocked) {
          controller.error(
            new GuardrailsOutputError(
              blockedGuardrailsOf(summary.blockedResults),
            ),
          );

          return;
        }

        const replacement = responseParts([
          { type: 'text', text: blockedText('Output', summary.blockedResults) },
        ]);

        enqueueAll(controller, replaceOnBlocked ? replacement : chunks);
      },
    });
  };

  /** Checks every text delta and tool call before passing it on. */
  const progressiveTransform = (
    params: LanguageModelV4CallOptions,
  ): V4StreamTransform => {
    let text = '';
    let stopped = false;
    let chunkIndex = 0;
    const toolCalls: Array<LanguageModelV4ToolCall> = [];
    const openText = new Set<string>();
    const heldInputs = new Map<string, Array<LanguageModelV4StreamPart>>();

    const violations: Array<{
      chunkIndex: number;
      summary: GuardrailExecutionSummary<M>;
    }> = [];

    /** Ends the stream with `parts`, closing any text block still open. */
    const stop = (
      controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
      parts: Array<LanguageModelV4StreamPart>,
    ): void => {
      stopped = true;
      enqueueAll(controller, [
        ...Array.from(openText, (id) => ({ type: 'text-end' as const, id })),
        ...parts,
      ]);
    };

    return new TransformStream({
      async transform(chunk, controller) {
        if (stopped) {
          return;
        }

        switch (chunk.type) {
          case 'text-start': {
            openText.add(chunk.id);
            controller.enqueue(chunk);

            return;
          }

          case 'text-end': {
            openText.delete(chunk.id);
            controller.enqueue(chunk);

            return;
          }

          // Arguments are held until the finished call has been checked.
          case 'tool-input-start':
          case 'tool-input-delta':
          case 'tool-input-end': {
            heldInputs.set(chunk.id, [
              ...(heldInputs.get(chunk.id) ?? []),
              chunk,
            ]);

            return;
          }

          case 'text-delta': {
            text += chunk.delta;
            break;
          }

          case 'tool-call': {
            toolCalls.push(chunk);
            break;
          }

          default: {
            controller.enqueue(chunk);

            return;
          }
        }

        chunkIndex++;

        const result: StreamedOutputSnapshot = {
          text,
          content: [{ type: 'text', text }, ...toolCalls],
        };

        const summary = await evaluate(params, result, text);
        const { blockedResults } = summary;

        if (blockedResults.length > 0) {
          violations.push({ chunkIndex, summary });
        }

        const stopEarly =
          blockedResults.length > 0 &&
          checkStreamStopCondition(stopOnGuardrailViolation, violations);

        const blocksCall =
          blockedResults.length > 0 && chunk.type === 'tool-call';

        if (stopEarly || blocksCall) {
          await notify(summary, params, result);

          if (throwOnBlocked) {
            stopped = true;
            controller.error(
              new GuardrailsOutputError(blockedGuardrailsOf(blockedResults)),
            );

            return;
          }

          if (replaceOnBlocked) {
            stop(
              controller,
              responseParts([
                { type: 'text', text: blockedText('Output', blockedResults) },
              ]),
            );

            return;
          }
        }

        if (chunk.type === 'tool-call') {
          enqueueAll(controller, heldInputs.get(chunk.toolCallId) ?? []);
          heldInputs.delete(chunk.toolCallId);
        }

        controller.enqueue(chunk);

        if (stopEarly) {
          stop(controller, responseParts([]));
        }
      },
    });
  };

  return {
    specificationVersion: 'v4' as const,
    wrapGenerate: async ({ doGenerate, params, model }) => {
      const result = await doGenerate();
      const before = snapshotGenerateResultText(result);
      const summary = await evaluate(params, result);

      if (summary.blockedResults.length > 0) {
        const repaired = await retryBlocked({ summary, params, result, model });

        if (repaired !== undefined) {
          return repaired;
        }

        await notify(summary, params, result);

        if (throwOnBlocked) {
          throw new GuardrailsOutputError(
            blockedGuardrailsOf(summary.blockedResults),
          );
        }

        if (replaceOnBlocked) {
          const text = blockedText('Output', summary.blockedResults);

          return Object.assign(
            { ...result, content: [{ type: 'text' as const, text }] },
            { text },
          );
        }
      }

      return syncGenerateResultTextAfterGuardrails(result, before);
    },

    wrapStream: async ({ doStream, params, model }) => {
      const { stream } = await doStream();

      return {
        stream: stream.pipeThrough(
          streamMode === 'buffer'
            ? bufferedTransform(params, model)
            : progressiveTransform(params),
        ),
      };
    },
  };
}

/**
 * Creates an output guardrails middleware that executes after AI calls.
 *
 * @internal Advanced API - Use withGuardrails() for simpler usage
 * @param config - Output guardrails configuration
 * @returns AI SDK middleware that executes output guardrails
 */
export function outputGuardrailsMiddleware<
  M extends GuardrailMetadata = GuardrailMetadata,
>({
  onOutputBlocked,
  ...config
}: OutputGuardrailsMiddlewareConfig<M>): LanguageModelV4Middleware {
  return createOutputMiddleware({
    ...config,
    onBlocked: ({ summary, context, result }) =>
      onOutputBlocked?.(summary, context, result),
  });
}
