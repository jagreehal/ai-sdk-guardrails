import type { GuardrailResult } from '../enhanced-types';

/** A check that cannot reach a verdict blocks (fails closed) and reports why. */
export function failed(guardrailName: string, cause: unknown): GuardrailResult {
  const err = cause instanceof Error ? cause : new Error(String(cause));

  return {
    tripwireTriggered: true,
    executionFailed: true,
    originalException: err,
    message: `${guardrailName} failed: ${err.message}`,
    info: { guardrailName, error: err.message },
  };
}
