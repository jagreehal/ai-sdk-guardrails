import type { generateText, streamText, embed } from 'ai';
import type {
  LanguageModelV4ToolCall,
  LanguageModelV4CallOptions as LMCallOptions,
  LanguageModelV4FinishReason as LMFinishReason,
  LanguageModelV4GenerateResult as LMGenerateResult,
  LanguageModelV4Usage as LMUsage,
} from '@ai-sdk/provider';
import type {
  ConversationTurn,
  GuardrailMetadata,
  GuardrailResult,
} from './enhanced-types';

/**
 * Extracts the metadata type from a guardrail
 */
export type ExtractGuardrailMetadata<T> =
  T extends InputGuardrail<infer M>
    ? M
    : T extends OutputGuardrail<infer M>
      ? M
      : never;

/**
 * Creates a union type from an array of guardrail metadata types
 */
export type UnionFromGuardrails<T extends ReadonlyArray<unknown>> =
  T extends ReadonlyArray<infer U> ? ExtractGuardrailMetadata<U> : never;

/**
 * Infers input guardrail metadata union from an array
 */
export type InferInputMetadata<
  T extends ReadonlyArray<InputGuardrail<unknown>>,
> = T extends ReadonlyArray<InputGuardrail<infer M>> ? M : GuardrailMetadata;

/**
 * Infers output guardrail metadata union from an array
 */
export type InferOutputMetadata<
  T extends ReadonlyArray<OutputGuardrail<unknown>>,
> = T extends ReadonlyArray<OutputGuardrail<infer M>> ? M : GuardrailMetadata;

export type GuardrailsParams = {
  inputGuardrails?: Array<InputGuardrail>;
  outputGuardrails?: Array<OutputGuardrail>;
  throwOnBlocked?: boolean;
  enablePerformanceMonitoring?: boolean;
};

export type GenerateTextParams = Parameters<typeof generateText>[0];

export type StreamTextParams = Parameters<typeof streamText>[0];

export type EmbedParams = Parameters<typeof embed>[0];

export type GenerateTextResult = Awaited<ReturnType<typeof generateText>>;

export type StreamTextResult = ReturnType<typeof streamText>;

export type EmbedResult = ReturnType<typeof embed>;

// =============================================================================
// PUBLIC API TYPES - Export unified types from 'ai' package
// These are the recommended types for users of the library
// =============================================================================
export type {
  CallWarning,
  FinishReason,
  ProviderMetadata,
  LanguageModelUsage,
  LanguageModelRequestMetadata,
  LanguageModelResponseMetadata,
  ToolSet,
  LanguageModel,
  LanguageModelMiddleware,
} from 'ai';

// =============================================================================
// INTERNAL V4 TYPES - For middleware implementation only (AI SDK v7)
// Users should import these directly from '@ai-sdk/provider' if needed
// These are re-exported for internal library use only
// =============================================================================
export type {
  LanguageModelV4,
  LanguageModelV4Middleware,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamResult,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolCall,
  LanguageModelV4FinishReason,
  LanguageModelV4ResponseMetadata,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';

/** Streamed output collected so far, passed to `onOutputBlocked` for streams. */
export interface StreamedOutputSnapshot {
  text: string;
  content?: Array<{ type: 'text'; text: string } | LanguageModelV4ToolCall>;
  usage?: Partial<LMUsage>;
  finishReason?: LMFinishReason;
}

/** The output `onOutputBlocked` receives: a generate result or a stream snapshot. */
export type BlockedOutputResult = LMGenerateResult | StreamedOutputSnapshot;

/**
 * Logger interface for configurable logging throughout the guardrails system
 * Compatible with popular loggers like Winston, Pino, Bunyan, or console
 */
export interface Logger {
  /** Log informational messages */
  info(message: string, ...args: Array<unknown>): void;
  /** Log warning messages */
  warn(message: string, ...args: Array<unknown>): void;
  /** Log error messages */
  error(message: string, ...args: Array<unknown>): void;
  /** Log debug messages */
  debug(message: string, ...args: Array<unknown>): void;
}

// ============================================================================
// Retry Configuration Types
// ============================================================================

/**
 * Retry configuration that can be specified at the guardrail level.
 * When specified here, it provides guardrail-specific retry behavior.
 * The withGuardrails-level retry config takes precedence when both are specified.
 */
export interface GuardrailRetryConfig {
  /** Maximum retries for this specific guardrail */
  maxRetries?: number;
  /** Backoff between retry attempts (ms or function) */
  backoffMs?: number | ((attempt: number) => number);
}

/**
 * Context provided to getRetryInstruction for generating context-aware retry prompts.
 * Contains information about what failed and the current retry attempt.
 */
export interface RetryInstructionContext<M = GuardrailMetadata> {
  /** The guardrail result that triggered the retry */
  result: GuardrailResult<M>;
  /** Current retry attempt number (1-based) */
  attempt: number;
  /** Maximum retry attempts configured */
  maxRetries: number;
}

/**
 * Retry instruction returned by guardrails.
 * Provides context-aware retry prompts that the default buildRetryParams uses.
 */
export interface RetryInstruction {
  /** The instruction text to append as a user message */
  message: string;
  /** Optional temperature adjustment (e.g., -0.1 to make more deterministic) */
  temperatureAdjustment?: number;
  /** Optional additional context for logging/debugging */
  context?: GuardrailMetadata;
}

// ============================================================================
// Request Context Types (for passing user/session data through guardrails)
// ============================================================================

/**
 * Request-scoped context that can be passed through guardrail execution.
 * Use this to pass user information, permissions, session data, etc.
 */
export interface RequestContext<T = GuardrailMetadata> {
  /** User identifier for tracking/logging */
  userId?: string;
  /** Session identifier for multi-turn tracking */
  sessionId?: string;
  /** User permissions for role-based access control */
  permissions?: Array<string>;
  /** Organization/tenant identifier */
  organizationId?: string;
  /** Custom metadata */
  metadata?: T;
}

/** Input context normalized from the different AI SDK call shapes. */
export interface NormalizedGuardrailContext<TContext = GuardrailMetadata> {
  /** The main prompt/input text */
  prompt: string;
  /** Chat-style messages if available */
  messages: Array<ConversationTurn>;
  /** System message if available */
  system: string;
  /** Maximum output tokens */
  maxOutputTokens?: number;
  /** Temperature setting */
  temperature?: number;
  /** Additional model parameters */
  modelParams?: {
    topP?: number;
    topK?: number;
    frequencyPenalty?: number;
    presencePenalty?: number;
    seed?: number;
    stopSequences?: Array<string>;
  };
  /** Request-scoped context (user, session, permissions, etc.) */
  requestContext?: RequestContext<TContext>;
}

export type InputGuardrailContext =
  | GenerateTextParams
  | StreamTextParams
  | EmbedParams
  | NormalizedGuardrailContext;

export type AIResult = GenerateTextResult | StreamTextResult | EmbedResult;

export type OutputGuardrailContext = {
  input: NormalizedGuardrailContext;
  result: AIResult;
};

export interface InputGuardrail<M = GuardrailMetadata> {
  /** Unique identifier for the guardrail */
  name: string;
  /** Human-readable description of what this guardrail does */
  description?: string;
  /** Version of the guardrail for tracking changes */
  version?: string;
  /** Tags for categorizing guardrails */
  tags?: Array<string>;
  /** Whether this guardrail is enabled */
  enabled?: boolean;
  /** Priority level for execution order */
  priority?: 'low' | 'medium' | 'high' | 'critical';
  /** Configuration options for the guardrail */
  config?: Record<string, string | number | boolean>;
  /**
   * The main execution function that validates input and returns guardrail results.
   *
   * Implement comprehensive error handling with appropriate severity levels,
   * clear messages, actionable suggestions, and detailed metadata.
   *
   * @param context The input context to validate
   * @returns GuardrailResult with error details and severity information
   *
   * @example
   * ```typescript
   * execute: async (context) => {
   *   try {
   *     // Perform validation logic
   *     const violations = await detectViolations(context.prompt);
   *
   *     if (violations.length > 0) {
   *       return {
   *         tripwireTriggered: true,
   *         message: `Found ${violations.length} policy violations`,
   *         severity: violations.some(v => v.critical) ? 'critical' : 'high',
   *         suggestion: 'Review and modify content to comply with policies',
   *         metadata: {
   *           violations,
   *           confidence: 0.95,
   *           detectionMethod: 'ml-classifier'
   *         }
   *       };
   *     }
   *
   *     return { tripwireTriggered: false };
   *   } catch (error) {
   *     // Handle execution errors gracefully
   *     return {
   *       tripwireTriggered: true,
   *       message: 'Guardrail execution failed',
   *       severity: 'critical',
   *       suggestion: 'Contact support if this error persists',
   *       metadata: { error: error.message, stack: error.stack }
   *     };
   *   }
   * }
   * ```
   */
  execute: (
    context: InputGuardrailContext,
    options?: { signal?: AbortSignal },
  ) => Promise<GuardrailResult<M>> | GuardrailResult<M>;
  /**
   * Rewrites each piece of user and assistant text (to mask it, for example)
   * before the other input guardrails and the model see it. Runs after
   * `execute` passes; a throw stops the call.
   */
  rewriteText?: (text: string) => Promise<string>;
  /** Optional setup function called once when guardrail is initialized */
  setup?: () => Promise<void> | void;
  /** Optional cleanup function called when guardrail is destroyed */
  cleanup?: () => Promise<void> | void;
}

export interface OutputGuardrail<M = GuardrailMetadata> {
  /** Unique identifier for the guardrail */
  name: string;
  /** Human-readable description of what this guardrail does */
  description?: string;
  /** Version of the guardrail for tracking changes */
  version?: string;
  /** Tags for categorizing guardrails */
  tags?: Array<string>;
  /** Whether this guardrail is enabled */
  enabled?: boolean;
  /** Priority level for execution order */
  priority?: 'low' | 'medium' | 'high' | 'critical';
  /** Configuration options for the guardrail */
  config?: Record<string, string | number | boolean>;
  /** The main execution function */
  execute: (
    context: OutputGuardrailContext,
    accumulatedText?: string,
    options?: { signal?: AbortSignal },
  ) => Promise<GuardrailResult<M>> | GuardrailResult<M>;
  /** Optional setup function called once when guardrail is initialized */
  setup?: () => Promise<void> | void;
  /** Optional cleanup function called when guardrail is destroyed */
  cleanup?: () => Promise<void> | void;

  /**
   * Retry configuration specific to this guardrail.
   * When specified, provides guardrail-level retry behavior.
   * The withGuardrails-level retry config takes precedence when both are specified.
   */
  retry?: GuardrailRetryConfig;

  /**
   * Generate a context-aware retry instruction when this guardrail blocks.
   * Called by the default buildRetryParams to create appropriate retry prompts.
   *
   * @param context Information about the blocked result and retry attempt
   * @returns RetryInstruction with message and optional temperature adjustment,
   *          or a simple string message, or undefined to use default fallback
   *
   * @example
   * ```typescript
   * getRetryInstruction: (ctx) => {
   *   const missing = ctx.result.metadata?.missingTools ?? [];
   *   return {
   *     message: `Please use the ${missing.join(', ')} tool(s) to complete this task.`,
   *     temperatureAdjustment: -0.1,
   *   };
   * }
   * ```
   */
  // Method syntax (not a function-typed property) keeps OutputGuardrail
  // covariant in M, so built-ins with different metadata share one array.
  getRetryInstruction?(
    context: RetryInstructionContext<M>,
  ): RetryInstruction | string | undefined;
}

/**
 * Enhanced guardrail execution results with comprehensive analytics and error context
 *
 * Provides detailed information about all guardrails executed, including timing metrics,
 * execution statistics, and both successful and failed results for observability.
 *
 * @example
 * ```typescript
 * const onInputBlocked = (summary: GuardrailExecutionSummary) => {
 *   // Handle different severity levels appropriately
 *   const criticalBlocks = summary.blockedResults.filter(r => r.severity === 'critical');
 *   if (criticalBlocks.length > 0) {
 *     await alertSecurityTeam({ summary, criticalBlocks });
 *   }
 *
 *   // Log analytics data
 *   analytics.track('guardrails_blocked', {
 *     totalExecuted: summary.guardrailsExecuted,
 *     blocked: summary.stats.blocked,
 *     executionTime: summary.totalExecutionTime
 *   });
 * };
 * ```
 */
export interface GuardrailExecutionSummary<M = GuardrailMetadata> {
  /**
   * All guardrail results (both triggered and non-triggered).
   * Use for comprehensive logging and analytics.
   */
  allResults: Array<GuardrailResult<M>>;

  /**
   * Only the triggered/blocked results that prevented execution.
   * Use for error handling and user notification.
   */
  blockedResults: Array<GuardrailResult<M>>;

  /**
   * Total execution time for all guardrails in milliseconds.
   * Use for performance monitoring and optimization.
   */
  totalExecutionTime: number;

  /**
   * Number of guardrails executed.
   * Use for coverage tracking and guardrail effectiveness analysis.
   */
  guardrailsExecuted: number;

  /**
   * Execution statistics for detailed analysis.
   * Provides breakdown of guardrail outcomes and performance metrics.
   */
  stats: {
    /** Number of guardrails that passed (did not trigger) */
    passed: number;
    /** Number of guardrails that blocked the request */
    blocked: number;
    /** Number of guardrails that failed due to execution errors */
    failed: number;
    /** Average execution time per guardrail in milliseconds */
    averageExecutionTime: number;
  };
}

/**
 * Execution + error-handling options shared by the input and output guardrail
 * middleware. Tune for performance vs. reliability vs. observability.
 */
export interface GuardrailExecutionOptions {
  /**
   * Execute guardrails in parallel for better performance.
   *
   * - **true**: All guardrails execute simultaneously (faster)
   * - **false**: Guardrails execute sequentially (more predictable)
   *
   * @default true
   */
  parallel?: boolean;

  /**
   * Maximum execution time per guardrail in milliseconds.
   * Prevents hanging on slow/unresponsive guardrails.
   *
   * @default 30000 (30 seconds)
   */
  timeout?: number;

  /**
   * Whether to continue executing remaining guardrails after one fails.
   *
   * - **true**: Continue execution for comprehensive results
   * - **false**: Stop on first failure for fail-fast behavior
   *
   * @default true
   */
  continueOnFailure?: boolean;

  /**
   * Logging level for guardrail execution.
   *
   * - **none**: No logging (production)
   * - **error**: Only log execution failures
   * - **warn**: Log failures and triggered guardrails
   * - **info**: Log all guardrail executions
   * - **debug**: Verbose logging with timing data
   *
   * @default 'warn'
   */
  logLevel?: 'none' | 'error' | 'warn' | 'info' | 'debug';

  /**
   * Custom logger instance to use instead of console.
   * Compatible with popular loggers like Winston, Pino, Bunyan.
   * Defaults to console if not provided.
   *
   * @example
   * ```typescript
   * import winston from 'winston';
   *
   * const logger = winston.createLogger({
   *   level: 'info',
   *   format: winston.format.json(),
   *   transports: [new winston.transports.Console()]
   * });
   *
   * const options = { logger, logLevel: 'info' };
   * ```
   */
  logger?: Logger;
}

/** Fields common to the input and output guardrail middleware configs. */
export interface GuardrailsMiddlewareConfigBase<TContext = GuardrailMetadata> {
  /** Request-scoped context passed to all guardrails */
  context?: RequestContext<TContext>;
  /**
   * Execution options for guardrails with error handling configuration.
   *
   * Configure how guardrails execute and handle errors to optimize for
   * your use case (performance vs. reliability vs. observability).
   */
  executionOptions?: GuardrailExecutionOptions;
  /**
   * Whether to throw errors when guardrails are triggered.
   *
   * - **true**: Throws a `GuardrailsError` subclass - use for strict validation
   * - **false**: Logs warnings and continues - use for monitoring/analytics
   *
   * @default false
   */
  throwOnBlocked?: boolean;
}

export interface InputGuardrailsMiddlewareConfig<
  M = GuardrailMetadata,
  TContext = GuardrailMetadata,
> extends GuardrailsMiddlewareConfigBase<TContext> {
  /** Input guardrails to execute before AI calls */
  inputGuardrails: Array<InputGuardrail<M>>;
  /**
   * Callback for when input is blocked - receives comprehensive execution analytics.
   *
   * @param executionSummary Complete execution results with analytics data
   * @param originalParams The original input parameters that were blocked
   *
   * @example
   * ```typescript
   * onInputBlocked: (summary: GuardrailExecutionSummary, params) => {
   *   // Handle different severity levels appropriately
   *   const criticalBlocks = summary.blockedResults.filter(
   *     r => r.severity === 'high' || r.severity === 'critical'
   *   );
   *
   *   if (criticalBlocks.length > 0) {
   *     notifyAdmins({ summary, params, criticalBlocks });
   *     logSecurityEvent(summary);
   *   }
   *
   *   // Track analytics with comprehensive metrics
   *   analytics.track('input_blocked', {
   *     guardrailsTriggered: summary.stats.blocked,
   *     totalExecuted: summary.guardrailsExecuted,
   *     executionTime: summary.totalExecutionTime,
   *     averageExecutionTime: summary.stats.averageExecutionTime
   *   });
   * }
   * ```
   */
  onInputBlocked?: (
    executionSummary: GuardrailExecutionSummary<M>,
    originalParams: InputGuardrailContext,
  ) => void;
}

export interface OutputGuardrailsMiddlewareConfig<
  M = GuardrailMetadata,
  TContext = GuardrailMetadata,
> extends GuardrailsMiddlewareConfigBase<TContext> {
  /** Output guardrails to execute after AI calls */
  outputGuardrails: Array<OutputGuardrail<M>>;
  /**
   * Callback for when output is blocked - receives comprehensive execution analytics.
   *
   * @param executionSummary Complete execution results with analytics data
   * @param originalParams The original input parameters that generated blocked output
   * @param result The AI result that was blocked
   *
   * @example
   * ```typescript
   * onOutputBlocked: (summary: GuardrailExecutionSummary, params, result) => {
   *   // Handle critical security violations
   *   const criticalViolations = summary.blockedResults.filter(
   *     r => r.severity === 'critical'
   *   );
   *
   *   if (criticalViolations.length > 0) {
   *     auditLogger.critical('AI output blocked for security', {
   *       violations: criticalViolations,
   *       inputContext: params.prompt,
   *       timestamp: new Date().toISOString()
   *     });
   *   }
   *
   *   // Track comprehensive analytics
   *   analytics.track('output_blocked', {
   *     guardrailsTriggered: summary.stats.blocked,
   *     totalExecuted: summary.guardrailsExecuted,
   *     executionTime: summary.totalExecutionTime
   *   });
   * }
   * ```
   */
  onOutputBlocked?: (
    executionSummary: GuardrailExecutionSummary<M>,
    originalParams: InputGuardrailContext,
    result: BlockedOutputResult,
  ) => void;

  /**
   * Whether to replace blocked output with a replacement message.
   *
   * - **true**: Returns a replacement message instead of blocked content
   * - **false**: Returns original content despite being flagged
   *
   * @default true
   */
  replaceOnBlocked?: boolean;

  /**
   * Streaming evaluation mode for output guardrails.
   * - 'buffer': accumulate all output and evaluate once at the end (default)
   * - 'progressive': evaluate progressively and stop early when blocked
   */
  streamMode?: 'buffer' | 'progressive';

  /**
   * Enable automatic early termination when guardrails are violated during streaming.
   * Only applies when streamMode is 'progressive'.
   *
   * When enabled, the stream will be terminated early based on:
   * - Critical severity violations (immediate termination)
   * - Repeated guardrail violations (configurable threshold)
   * - Custom violation patterns
   *
   * Can be:
   * - boolean: true enables default behavior (stop on 2 violations or any critical)
   * - number: stop after N violations
   * - function: custom stop condition based on violation history during streaming
   *
   * @example
   * ```typescript
   * const model = withGuardrails({ model: openai('gpt-4o'),
   *   outputGuardrails: [piiGuardrail, toxicityGuardrail],
   *   streamMode: 'progressive',
   *   stopOnGuardrailViolation: true, // Stop on 2 violations or critical
   * });
   * ```
   */
  stopOnGuardrailViolation?:
    | boolean
    | number
    | ((
        violations: Array<{
          chunkIndex: number;
          summary: GuardrailExecutionSummary<M>;
        }>,
      ) => boolean);

  /**
   * Optional automatic retry when output guardrails block a result.
   *
   * When `buildRetryParams` is not provided, the default implementation:
   * 1. Finds which guardrail(s) blocked the result
   * 2. Calls their `getRetryInstruction()` method if available
   * 3. Appends the instruction as a user message to the prompt
   *
   * @example Simple usage (default retry behavior)
   * ```typescript
   * withGuardrails({ model,
   *   outputGuardrails: [expectedToolUse({ tools: 'calculator' })],
   *   retry: { maxRetries: 2 },
   * });
   * ```
   *
   * @example Custom retry behavior
   * ```typescript
   * withGuardrails({ model,
   *   outputGuardrails: [expectedToolUse({ tools: 'calculator' })],
   *   retry: {
   *     maxRetries: 2,
   *     buildRetryParams: ({ summary, lastParams }) => ({
   *       ...lastParams,
   *       temperature: 0.2,
   *     }),
   *   },
   * });
   * ```
   */
  retry?: {
    /** Maximum number of retry attempts. Default: what the blocking guardrail's own `retry` sets, or 0 */
    maxRetries?: number;
    /** Backoff between attempts (ms) or function per attempt (1-based). Default: 0 */
    backoffMs?: number | ((attempt: number) => number);
    /** Optional predicate to enable retries only for certain violations */
    onlyWhen?: (summary: GuardrailExecutionSummary<M>) => boolean;
    /**
     * Strategy for handling multiple blocked guardrails when generating retry instructions.
     * Only used when `buildRetryParams` is not provided (default implementation).
     *
     * - 'first': Use instruction from first blocked guardrail only
     * - 'all': Combine instructions from all blocked guardrails
     * - 'highest-severity': Use instruction from highest severity guardrail (default)
     *
     * @default 'highest-severity'
     */
    multipleBlockedStrategy?: 'first' | 'all' | 'highest-severity';
    /**
     * Build next call params based on previous failure.
     *
     * When omitted, the default implementation appends retry instructions from
     * blocked guardrails' `getRetryInstruction()` methods.
     *
     * When provided, this function has full control over the retry parameters.
     * Must return complete LanguageModelV4CallOptions for the next attempt.
     */
    buildRetryParams?: (args: {
      summary: GuardrailExecutionSummary<M>;
      originalParams: LMCallOptions;
      lastParams: LMCallOptions;
      lastResult: AIResult;
    }) => LMCallOptions;
  };
}

export { type GuardrailResult } from './enhanced-types';
