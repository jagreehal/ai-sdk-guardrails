/**
 * Guardrails as standard AI SDK middleware for `wrapLanguageModel`, so they
 * compose with other middleware (logging, caching, etc.).
 */

import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Middleware,
} from '@ai-sdk/provider';
import type { GuardrailMetadata } from '../enhanced-types';
import type {
  BlockedOutputResult,
  InputGuardrail,
  OutputGuardrail,
  GuardrailExecutionSummary,
  RequestContext,
} from '../types';
import {
  createInputMiddleware,
  createOutputMiddleware,
} from './middleware-factories';

/**
 * Configuration for guardrail middleware
 */
export interface GuardrailMiddlewareConfig<
  MIn extends GuardrailMetadata = GuardrailMetadata,
  MOut extends GuardrailMetadata = GuardrailMetadata,
  TContext = GuardrailMetadata,
> {
  /** Input guardrails to execute before model call */
  inputGuardrails?: Array<InputGuardrail<MIn>>;
  /** Output guardrails to execute after model call */
  outputGuardrails?: Array<OutputGuardrail<MOut>>;
  /** Request-scoped context (user, session, permissions) */
  context?: RequestContext<TContext>;
  /** Whether to throw on blocked input/output */
  throwOnBlocked?: boolean;
  /** Whether to replace blocked output with a `[Output blocked: ...]` message */
  replaceOnBlocked?: boolean;
  /** Callback when input is blocked */
  onInputBlocked?: (
    summary: GuardrailExecutionSummary<MIn>,
    params: LanguageModelV4CallOptions,
  ) => void | Promise<void>;
  /** Callback when output is blocked */
  onOutputBlocked?: (
    summary: GuardrailExecutionSummary<MOut>,
    params: LanguageModelV4CallOptions,
    result: BlockedOutputResult,
  ) => void | Promise<void>;
  /** Execution options */
  executionOptions?: {
    parallel?: boolean;
    timeout?: number;
    continueOnFailure?: boolean;
    logLevel?: 'none' | 'error' | 'warn' | 'info' | 'debug';
  };
  /** Skip guardrails for this request (useful for testing) */
  skipGuardrails?: boolean | ((params: LanguageModelV4CallOptions) => boolean);
}

/**
 * Creates a guardrail middleware for use with AI SDK's wrapLanguageModel.
 *
 * This allows guardrails to be composed with other middleware like logging,
 * caching, rate limiting, etc.
 *
 * @example Basic usage
 * ```typescript
 * import { wrapLanguageModel } from 'ai';
 * import { anthropic } from '@ai-sdk/anthropic';
 * import { guardrailMiddleware } from 'ai-sdk-guardrails/guardrails/middleware';
 *
 * const model = wrapLanguageModel({
 *   model: anthropic('claude-3-opus'),
 *   middleware: [
 *     guardrailMiddleware({
 *       inputGuardrails: [promptInjectionDetector()],
 *       outputGuardrails: [piiRedactor()],
 *       throwOnBlocked: true,
 *     }),
 *   ],
 * });
 * ```
 *
 * @example Composing with other middleware
 * ```typescript
 * const model = wrapLanguageModel({
 *   model: openai('gpt-4'),
 *   middleware: [
 *     loggingMiddleware(),
 *     guardrailMiddleware({
 *       inputGuardrails: [rateLimiter(), piiDetector()],
 *       outputGuardrails: [contentFilter()],
 *     }),
 *     cachingMiddleware(),
 *   ],
 * });
 * ```
 *
 * @example With request context
 * ```typescript
 * // Create middleware with context getter
 * const createUserGuardrails = (user: User) =>
 *   guardrailMiddleware({
 *     inputGuardrails: [roleBasedAccess()],
 *     context: {
 *       userId: user.id,
 *       permissions: user.permissions,
 *       organizationId: user.orgId,
 *     },
 *   });
 *
 * // Use per-request
 * const userModel = wrapLanguageModel({
 *   model: baseModel,
 *   middleware: [createUserGuardrails(currentUser)],
 * });
 * ```
 */
export function guardrailMiddleware<
  MIn extends GuardrailMetadata = GuardrailMetadata,
  MOut extends GuardrailMetadata = GuardrailMetadata,
  TContext = GuardrailMetadata,
>(
  config: GuardrailMiddlewareConfig<MIn, MOut, TContext>,
): LanguageModelV4Middleware {
  const {
    inputGuardrails = [],
    outputGuardrails = [],
    onInputBlocked,
    onOutputBlocked,
    skipGuardrails = false,
    ...shared
  } = config;

  const shouldSkip = (params: LanguageModelV4CallOptions): boolean =>
    skipGuardrails instanceof Function
      ? skipGuardrails(params)
      : skipGuardrails;

  const checksOutput = (params: LanguageModelV4CallOptions): boolean =>
    outputGuardrails.length > 0 && !shouldSkip(params);

  const input = createInputMiddleware({
    ...shared,
    inputGuardrails,
    onBlocked: ({ summary, params }) => onInputBlocked?.(summary, params),
  });

  const output = createOutputMiddleware({
    ...shared,
    outputGuardrails,
    onBlocked: ({ summary, params, result }) =>
      onOutputBlocked?.(summary, params, result),
  });

  return {
    specificationVersion: 'v4' as const,
    transformParams: async (call) =>
      inputGuardrails.length === 0 || shouldSkip(call.params)
        ? call.params
        : input.transformParams(call),

    wrapGenerate: async (call) =>
      input.wrapGenerate({
        ...call,
        doGenerate: () =>
          checksOutput(call.params)
            ? output.wrapGenerate(call)
            : call.doGenerate(),
      }),

    wrapStream: async (call) =>
      input.wrapStream({
        ...call,
        doStream: () =>
          checksOutput(call.params) ? output.wrapStream(call) : call.doStream(),
      }),
  };
}

/**
 * Creates a no-op middleware that skips all guardrails (for testing)
 */
export function noopGuardrailMiddleware(): LanguageModelV4Middleware {
  return guardrailMiddleware({
    skipGuardrails: true,
  });
}
