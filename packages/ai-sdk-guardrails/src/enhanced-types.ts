/**
 * Core type definitions for the v2 guardrails architecture.
 *
 * This module provides the foundational types for implementing guardrails,
 * including context interfaces, result types, and check functions.
 */

import type { JSONValue } from '@ai-sdk/provider';
import type { LanguageModel, ModelMessage } from 'ai';

/** A value a guardrail can attach to its result: JSON, or `undefined` for an absent optional field. */
export type MetadataValue =
  | JSONValue
  | undefined
  | ReadonlyArray<MetadataValue>
  | { readonly [key: string]: MetadataValue };

/**
 * Key/value bag used as the default metadata and request-context type.
 * Guardrails narrow it through their metadata type parameter.
 */
export type GuardrailMetadata = { [key: string]: MetadataValue };

/** One message of the conversation a guardrail is judging. */
export interface ConversationTurn {
  role: string;
  content: string;
  /** Tool calls the assistant made in this turn. */
  toolCalls?: Array<{ toolName: string; input: string }>;
}

/**
 * Base context interface that all guardrails receive
 */
export interface GuardrailContext {
  /** Optional reference to an LLM for guardrails that need it */
  llm?: LanguageModel;
  /** Request ID for tracing and correlation */
  requestId?: string;
  /** User ID for user-specific guardrails */
  userId?: string;
  /** Session ID for session tracking */
  sessionId?: string;
  /** Environment information */
  environment?: 'development' | 'staging' | 'production';
  /** OpenAI API key for `Moderation` and `Hallucination Detection` (falls back to `OPENAI_API_KEY`) */
  openaiApiKey?: string;
  /** Base URL for those same checks (default `https://api.openai.com/v1`) */
  openaiBaseURL?: string;
  /**
   * Runs `Hallucination Detection` on Azure OpenAI. `Moderation` stays on
   * OpenAI, because Azure OpenAI has no moderation endpoint.
   */
  azureOpenAI?: {
    /** `https://RESOURCE.openai.azure.com/openai/v1`, or `…/openai` with `apiVersion` */
    baseURL: string;
    apiKey: string;
    /** Only for the dated API, such as `2025-04-01-preview` */
    apiVersion?: string;
  };
  /**
   * The AI SDK messages of this call, current turn included. Stage runs turn
   * them into `conversation`.
   */
  messages?: Array<ModelMessage>;
  /** Recent messages, oldest first, for checks that judge the whole conversation */
  conversation?: Array<ConversationTurn>;
  /**
   * The separate values inside the text a check receives: each message, or the
   * answer and each tool argument. Use them for patterns anchored with `^` or
   * `$`, since the text itself is joined.
   */
  textFields?: Array<string>;
  /** Set by the runtime: aborts on a timeout or cancellation. Pass it to your requests. */
  signal?: AbortSignal;
  /** Application data for custom guardrails */
  metadata?: GuardrailMetadata;
  /** Text streamed so far, set when output specs run mid-stream */
  accumulatedText?: string;
}

/**
 * Extended context for guardrails that need conversation history
 */
export interface GuardrailContextWithHistory extends GuardrailContext {
  /** Get the full conversation history */
  getConversationHistory(): Array<ConversationMessage>;
  /** Get the index of the last message checked for this guardrail type */
  getLastCheckedIndex(guardrailId: string): number;
  /** Update the index of the last message checked */
  updateLastCheckedIndex(guardrailId: string, index: number): void;
}

/**
 * Conversation message format
 */
export interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | any;
  name?: string;
  tool_calls?: Array<ToolCall>;
  tool_call_id?: string;
}

/**
 * Tool call format
 */
export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/**
 * Guardrail result matching OpenAI's structure
 * Compatible with OpenAI's GuardrailResult while maintaining our extensions
 */
export interface GuardrailResult<TMetadata = GuardrailMetadata> {
  /** Whether the guardrail was triggered (blocked the request) */
  tripwireTriggered: boolean;

  /** Whether the guardrail execution failed */
  executionFailed?: boolean;

  /** Original exception if execution failed */
  originalException?: Error;

  /** Info object with structured metadata (using camelCase to match AI SDK convention) */
  info?: {
    /** The processed/checked text when the guardrail modifies content */
    checkedText?: string;
    /** The media type this guardrail was designed for */
    mediaType?: string;
    /** The detected content type of the input data */
    detectedContentType?: string;
    /** The stage where this guardrail was executed (pre_flight, input, output) */
    stageName?: string;
    /** The name of the guardrail that produced this result */
    guardrailName?: string;
    /** Additional guardrail-specific metadata */
    [key: string]: MetadataValue;
  };

  /** Human-readable message describing the result (extension beyond OpenAI) */
  message?: string;

  /** Severity level of the violation (extension beyond OpenAI) */
  severity?: 'low' | 'medium' | 'high' | 'critical';

  /** Suggested action to resolve the issue (extension beyond OpenAI) */
  suggestion?: string;

  /** Confidence score (0.0 to 1.0) for ML-based guardrails (extension beyond OpenAI) */
  confidence?: number;

  /** Detailed metadata about the guardrail execution (extension beyond OpenAI) */
  metadata?: TMetadata;

  /** Execution context information (extension beyond OpenAI) */
  context?: {
    guardrailName?: string;
    guardrailVersion?: string;
    executedAt?: Date;
    executionTimeMs?: number;
    environment?: string;
  };

  /** Modified content if the guardrail made changes (extension beyond OpenAI) */
  modifiedContent?: any;
}

/**
 * Type alias for a guardrail check function
 */
export type CheckFn<
  TContext extends GuardrailContext = GuardrailContext,
  TInput = unknown,
  TConfig = any,
  TMetadata = any,
> = (
  context: TContext,
  input: TInput,
  config: TConfig,
) => GuardrailResult<TMetadata> | Promise<GuardrailResult<TMetadata>>;

/**
 * Configuration for a guardrail instance (OpenAI-compatible)
 */
export interface GuardrailConfig {
  /** The registry name used to look up the guardrail spec (OpenAI format) */
  name: string;
  /** Configuration object for this guardrail instance (OpenAI format) */
  config: { [key: string]: JSONValue };
}

/**
 * Bundle of guardrails for a specific stage (OpenAI-compatible)
 */
export interface GuardrailBundle {
  /** Version of the bundle format */
  version?: number;
  /** Name of the stage this bundle applies to */
  stageName?: string;
  /** Array of guardrail configurations */
  guardrails: Array<GuardrailConfig>;
}

/**
 * Pipeline configuration with stage-based guardrails (OpenAI-compatible)
 */
export interface PipelineConfig {
  /** Configuration version */
  version?: number;
  /** Pre-flight checks before any processing */
  pre_flight?: GuardrailBundle;
  /** Input validation guardrails */
  input?: GuardrailBundle;
  /** Output validation guardrails */
  output?: GuardrailBundle;
}

/**
 * Result from running multiple guardrails
 */
export interface GuardrailBundleResult {
  /** Whether any guardrail was triggered */
  blocked: boolean;
  /** Individual guardrail results */
  results: Array<GuardrailResult>;
  /** Aggregated metadata */
  metadata?: {
    totalExecutionTimeMs: number;
    triggeredCount: number;
    failedCount: number;
    successCount: number;
  };
}

/**
 * Options for retry functionality with guardrails
 */
export interface GuardrailRetryOptions<TParams, TResult> {
  /** Function to generate results */
  generate: (params: TParams, signal?: AbortSignal) => Promise<TResult>;
  /** Initial parameters */
  params: TParams;
  /** Guardrails to validate results */
  guardrails: Array<GuardrailConfig>;
  /** Function to build retry parameters */
  buildRetryParams: (args: {
    lastParams: TParams;
    lastResult?: TResult;
    blockedResults: Array<GuardrailResult>;
    attempt: number;
  }) => TParams;
  /** Maximum retry attempts */
  maxRetries?: number;
  /** Backoff strategy */
  backoffMs?: number | ((attempt: number) => number);
  /** Abort signal */
  signal?: AbortSignal;
}
