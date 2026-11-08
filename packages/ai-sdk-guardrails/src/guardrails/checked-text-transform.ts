/** The stream transform behind the interval and token-aware guardrail checks. */

import type { TextStreamPart, ToolSet } from 'ai';
import { executeOutputGuardrails } from '../guardrails';
import type { GuardrailExecutionSummary, OutputGuardrail } from '../types';
import { asGuardrailResult } from './middleware-factories';
import { guardrailStopParts } from './stream-transform';
import type { GuardrailStreamTransformOptions } from './streaming';

type CheckOptions = Omit<GuardrailStreamTransformOptions, 'checkInterval'>;

const SEVERITY_ORDER = { low: 1, medium: 2, high: 3, critical: 4 } as const;

/** Runs the guardrails over the accumulated text and decides whether to stop. */
export async function checkAccumulatedText(
  guardrails: Array<OutputGuardrail>,
  text: string,
  options: CheckOptions,
): Promise<{ summary: GuardrailExecutionSummary; shouldStop: boolean }> {
  const {
    stopOnSeverity = 'critical',
    stopCondition,
    timeout = 5000,
    parallel = true,
  } = options;

  const result = asGuardrailResult({ text });

  const results = await executeOutputGuardrails(
    guardrails,
    { input: { prompt: '', messages: [], system: '' }, result },
    { parallel, timeout, continueOnFailure: true, logLevel: 'none' },
  );

  const summary: GuardrailExecutionSummary = {
    allResults: results,
    blockedResults: results.filter((r) => r.tripwireTriggered),
    totalExecutionTime: 0,
    guardrailsExecuted: results.length,
    stats: {
      passed: results.filter((r) => !r.tripwireTriggered).length,
      blocked: results.filter((r) => r.tripwireTriggered).length,
      failed: 0,
      averageExecutionTime: 0,
    },
  };

  const shouldStop = stopCondition
    ? stopCondition(summary)
    : summary.blockedResults.some(
        (r) =>
          SEVERITY_ORDER[r.severity ?? 'medium'] >=
          SEVERITY_ORDER[stopOnSeverity],
      );

  return { summary, shouldStop };
}

export const violationMessage = (summary: GuardrailExecutionSummary): string =>
  `Guardrail violation: ${summary.blockedResults.map((r) => r.message).join(', ')}`;

/** Decides, for the text so far, whether to check it or to end the stream. */
export type CheckGate = (text: string) => { due?: boolean; error?: string };

/**
 * Holds text deltas until the text up to them has been checked. A check runs
 * when `gate` says one is due, and before any other part passes, so the end of
 * a text block is covered too.
 */
export function createCheckedTextTransform<TOOLS extends ToolSet>(
  guardrails: Array<OutputGuardrail>,
  options: CheckOptions,
  { gate, stopStream }: { gate: CheckGate; stopStream: () => void },
): TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>> {
  type Controller = TransformStreamDefaultController<TextStreamPart<TOOLS>>;

  let text = '';
  let held: Array<TextStreamPart<TOOLS>> = [];
  let state: 'open' | 'draining' | 'stopped' = 'open';

  const stop = (controller: Controller, error: string, textId: string) => {
    state = 'stopped';
    controller.enqueue({ type: 'error', error });
    stopStream();

    for (const part of guardrailStopParts<TOOLS>(textId)) {
      controller.enqueue(part);
    }
  };

  /** Checks the held text and passes it on, or returns the violation. */
  const release = async (
    controller: Controller,
  ): Promise<string | undefined> => {
    if (held.length === 0) {
      return undefined;
    }

    const { summary, shouldStop } = await checkAccumulatedText(
      guardrails,
      text,
      options,
    );

    if (shouldStop) {
      options.onViolation?.(summary);

      return violationMessage(summary);
    }

    for (const part of held) {
      controller.enqueue(part);
    }

    held = [];

    return undefined;
  };

  /** Lets a blocked step end by itself, without its text. */
  const drain = (chunk: TextStreamPart<TOOLS>, controller: Controller) => {
    if (chunk.type === 'finish-step' || chunk.type === 'finish') {
      controller.enqueue({ ...chunk, finishReason: 'content-filter' });
    } else if (chunk.type === 'start-step') {
      state = 'stopped';
      stopStream();

      for (const part of guardrailStopParts<TOOLS>()) {
        if (part.type === 'finish') {
          controller.enqueue(part);
        }
      }
    } else if (chunk.type !== 'text-delta') {
      controller.enqueue(chunk);
    }
  };

  return new TransformStream({
    async transform(chunk, controller) {
      if (state === 'stopped') {
        return;
      }

      if (state === 'draining') {
        drain(chunk, controller);

        return;
      }

      if (chunk.type !== 'text-delta') {
        const violation = await release(controller);

        if (violation === undefined) {
          controller.enqueue(chunk);

          return;
        }

        // The model may have finished already, and stopping then would fail.
        state = 'draining';
        controller.enqueue({ type: 'error', error: violation });
        drain(chunk, controller);

        return;
      }

      const { due, error } = gate(text + chunk.text);

      if (error !== undefined) {
        stop(controller, (await release(controller)) ?? error, chunk.id);

        return;
      }

      text += chunk.text;
      held.push(chunk);

      const violation = due === true ? await release(controller) : undefined;

      if (violation !== undefined) {
        stop(controller, violation, chunk.id);
      }
    },
  });
}
