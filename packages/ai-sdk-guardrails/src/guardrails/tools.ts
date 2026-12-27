import { z } from 'zod';

import { createOutputGuardrail } from '../core';
import type {
  AIResult,
  GuardrailRetryConfig,
  OutputGuardrail,
  OutputGuardrailContext,
  RetryInstructionContext,
} from '../types';
import { jsonText } from './message-text';
import { extractContent } from './output';
import {
  extractToolCallPayloads,
  scanTextEgressViolations,
} from './tool-egress-scan';

import type { GuardrailMetadata } from '../enhanced-types';

/**
 * Metadata returned by the expectedToolUse guardrail.
 * Used for type-safe access in getRetryInstruction and buildRetryParams.
 */
export interface ExpectedToolUseMetadata extends GuardrailMetadata {
  expectedTools: Array<string>;
  observedTools: Array<string>;
  observedMarkers: Array<string>;
  missingTools: Array<string>;
  detection: string;
}

export interface ExpectedToolUseOptions {
  /** One or more tool names that must be used. */
  tools: string | Array<string>;
  /** Whether all tools must be observed. If false, any match passes. Default: true */
  requireAll?: boolean;
  /**
   * Detection mode:
   * - 'auto': try provider metadata, then text markers (default)
   * - 'provider': provider metadata only
   * - 'marker': text marker(s) only
   */
  mode?: 'auto' | 'provider' | 'marker';
  /**
   * Build one or more markers to search for in the final text output for each tool.
   * Default marker builder: (t) => `TOOL_USED: ${t}`
   */
  textMarkers?: ((tool: string) => string | Array<string>) | Array<string>;
  /**
   * Optional custom extractor to read tool call names from the raw AIResult.
   * Return an array of tool names observed.
   */
  providerExtractor?: (result: AIResult) => Array<string>;
  /**
   * Retry configuration for this guardrail.
   * When specified, enables automatic retry with context-aware instructions.
   *
   * @example
   * ```typescript
   * expectedToolUse({
   *   tools: 'calculator',
   *   retry: { maxRetries: 2 }
   * })
   * ```
   */
  retry?: GuardrailRetryConfig;
}

function defaultMarker(tool: string): string {
  return `TOOL_USED: ${tool}`;
}

const optionalString = z.string().optional().catch(undefined);

const anyValue = z.unknown().optional();

const jsonObject = jsonText.pipe(z.record(z.string(), z.json()));

/** String-valued fields that may carry a tool name on a tool-call-like item. */
const toolNameFieldsSchema = z.object({
  type: optionalString,
  toolName: optionalString,
  name: optionalString,
  tool: optionalString,
});

/** The places on a result (or its provider metadata) that may list tool calls. */
const toolCallSourcesSchema = z.object({
  content: anyValue,
  toolCalls: anyValue,
  tools: anyValue,
  calledTools: anyValue,
  experimental_providerMetadata: anyValue,
  providerMetadata: anyValue,
});

type ToolNameFields = z.infer<typeof toolNameFieldsSchema>;

function pushIfNonBlank(value: string | undefined, target: Array<string>) {
  if (value !== undefined && value.trim().length > 0) {
    target.push(value);
  }
}

function collectToolNames(
  items: Array<unknown>,
  pick: (fields: ToolNameFields) => string | undefined,
): Array<string> {
  const names: Array<string> = [];

  for (const item of items) {
    const parsed = toolNameFieldsSchema.safeParse(item);

    if (parsed.success) {
      pushIfNonBlank(pick(parsed.data), names);
    }
  }

  return names;
}

/**
 * Best-effort extraction of observed tool-call names from an AI result, checking
 * the AI SDK `content` array, a `toolCalls` array, and common provider-metadata
 * spots. Shared by the tool guardrails and the plan-risk guardrail.
 */
export function extractToolNamesFromResult(result: AIResult): Array<string> {
  const names = new Set<string>();
  const sources = toolCallSourcesSchema.safeParse(result).data ?? {};

  const metadata =
    toolCallSourcesSchema.safeParse(
      sources.experimental_providerMetadata ?? sources.providerMetadata ?? {},
    ).data ?? {};

  if (Array.isArray(sources.content)) {
    const contentNames = collectToolNames(sources.content, (item) =>
      item.type === 'tool-call' ? item.toolName : undefined,
    );

    for (const name of contentNames) {
      names.add(name);
    }
  }

  // Ad-hoc spots where providers or callers stash tool calls.
  const candidates = [
    metadata.toolCalls,
    sources.toolCalls,
    metadata.tools,
    sources.tools,
    metadata.calledTools,
    sources.calledTools,
  ];

  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) {
      continue;
    }

    const candidateNames = collectToolNames(
      candidate,
      (item) => item.toolName ?? item.name ?? item.tool ?? item.type,
    );

    for (const name of candidateNames) {
      names.add(name);
    }
  }

  return [...names];
}

interface ProviderTools {
  tools: Array<string>;
  usedProvider: boolean;
}

function extractProviderTools(
  result: AIResult,
  mode: ExpectedToolUseOptions['mode'],
  providerExtractor?: (result: AIResult) => Array<string>,
): ProviderTools {
  if (mode === 'auto' || mode === 'provider') {
    const providerTools = providerExtractor
      ? providerExtractor(result)
      : extractToolNamesFromResult(result);

    if (providerTools.length > 0) {
      return { tools: providerTools, usedProvider: true };
    }
  }

  return { tools: [], usedProvider: false };
}

function getToolMarkers(
  tool: string,
  textMarkers?: ExpectedToolUseOptions['textMarkers'],
): Array<string> {
  if (Array.isArray(textMarkers)) {
    return textMarkers;
  }

  if (textMarkers instanceof Function) {
    const built = textMarkers(tool);

    return Array.isArray(built) ? built : [built];
  }

  return [defaultMarker(tool)];
}

interface MarkerTools {
  markers: Array<string>;
  usedMarkers: boolean;
}

function extractMarkerTools(
  result: AIResult,
  expected: Array<string>,
  mode: ExpectedToolUseOptions['mode'],
  textMarkers?: ExpectedToolUseOptions['textMarkers'],
  observedToolsLength = 0,
): MarkerTools {
  if ((mode === 'auto' && observedToolsLength === 0) || mode === 'marker') {
    const { text } = extractContent(result);
    const observedMarkers: Array<string> = [];

    for (const tool of expected) {
      const markers = getToolMarkers(tool, textMarkers);
      const found = markers.find((m) => m && text.includes(m));

      if (found) {
        observedMarkers.push(found);
      }
    }

    return {
      markers: observedMarkers,
      usedMarkers: observedMarkers.length > 0,
    };
  }

  return { markers: [], usedMarkers: false };
}

function determineDetectionType(
  usedProvider: boolean,
  usedMarkers: boolean,
): string {
  if (usedProvider && usedMarkers) {
    return 'mixed';
  }

  if (usedProvider) {
    return 'provider';
  }

  if (usedMarkers) {
    return 'marker';
  }

  return 'none';
}

/**
 * Guardrail that verifies evidence of expected tool usage.
 *
 * **Improved DX in v5.0:** Now supports guardrail-level retry configuration
 * with context-aware retry instructions.
 *
 * @example Simple usage
 * ```typescript
 * expectedToolUse({ tools: 'calculator' })
 * ```
 *
 * @example With retry (new in v5.0)
 * ```typescript
 * expectedToolUse({
 *   tools: 'calculator',
 *   retry: { maxRetries: 2 }
 * })
 * ```
 *
 * @example Multiple tools
 * ```typescript
 * expectedToolUse({
 *   tools: ['search', 'browser'],
 *   requireAll: false
 * })
 * ```
 */
export function expectedToolUse(
  options: ExpectedToolUseOptions,
): OutputGuardrail<ExpectedToolUseMetadata> {
  const {
    tools,
    requireAll = true,
    mode = 'auto',
    textMarkers,
    providerExtractor,
    retry: retryConfig,
  } = options;

  const expected = Array.isArray(tools) ? tools : [tools];

  return {
    name: 'expected-tool-use',
    retry: retryConfig,

    execute: (context: OutputGuardrailContext) => {
      const { result } = context;

      const { tools: observedTools, usedProvider } = extractProviderTools(
        result,
        mode,
        providerExtractor,
      );

      const { markers: observedMarkers, usedMarkers } = extractMarkerTools(
        result,
        expected,
        mode,
        textMarkers,
        observedTools.length,
      );

      const detectedTools = new Set<string>([
        ...observedTools,
        ...observedMarkers.map((m) => m.replace(/^TOOL_USED:\s*/, '')),
      ]);

      const missing = expected.filter((t) => !detectedTools.has(t));
      const passed = requireAll ? missing.length === 0 : detectedTools.size > 0;

      const metadata: ExpectedToolUseMetadata = {
        expectedTools: expected,
        observedTools: [...new Set(observedTools)],
        observedMarkers,
        missingTools: missing,
        detection: determineDetectionType(usedProvider, usedMarkers),
      };

      if (!passed) {
        return {
          tripwireTriggered: true,
          severity: 'medium' as const,
          message:
            expected.length === 1
              ? `Expected tool not used: ${expected[0]}`
              : `Expected tool(s) missing: ${missing.join(', ')}`,
          metadata,
          info: {
            guardrailName: 'expected-tool-use',
            expectedTools: expected,
            observedTools: [...new Set(observedTools)],
            missingTools: missing,
            detectionMethod: determineDetectionType(usedProvider, usedMarkers),
          },
        };
      }

      return {
        tripwireTriggered: false,
        metadata: {
          ...metadata,
          missingTools: [],
        },
        info: {
          guardrailName: 'expected-tool-use',
          expectedTools: expected,
          observedTools: [...new Set(observedTools)],
          missingTools: [],
          detectionMethod: determineDetectionType(usedProvider, usedMarkers),
        },
      };
    },

    getRetryInstruction: (
      ctx: RetryInstructionContext<ExpectedToolUseMetadata>,
    ) => {
      const missingTools = ctx.result.metadata?.missingTools ?? expected;
      const attempt = ctx.attempt;
      const toolName = missingTools[0] ?? 'the required tool';

      if (missingTools.length === 1) {
        const urgency = attempt > 1 ? 'CRITICAL: ' : '';

        return {
          message: `${urgency}Your previous response did not call any tools. You MUST call the "${toolName}" tool function NOW. Do not respond with text - invoke the tool first. This is attempt ${attempt}.`,
          context: { missingTools, attempt },
        };
      }

      return {
        message: `REQUIRED: You must call these tool functions: ${missingTools.join(', ')}. Do not respond with text until you have called the tools. Attempt ${attempt}.`,
        context: { missingTools, attempt },
      };
    },
  };
}

/**
 * Tool-call/egress policy guardrail that controls which tools can be called
 * and validates parameters and URLs for security
 */
export interface ToolEgressPolicyOptions {
  /** List of allowed tool names. If empty, all tools are allowed */
  allowedTools?: Array<string>;
  /** List of denied tool names */
  deniedTools?: Array<string>;
  /** Allowed hosts for URL parameters */
  allowedHosts?: Array<string>;
  /** Blocked hosts for URL parameters */
  blockedHosts?: Array<string>;
  /** Rules for each tool's arguments: names to allow or deny, and total size */
  parameterRules?: {
    [toolName: string]: {
      allowedParams?: Array<string>;
      deniedParams?: Array<string>;
      maxParamLength?: number;
    };
  };
  /** Whether to scan parameter values for URLs */
  scanForUrls?: boolean;
  /** Whether to allow file:// URLs */
  allowFileUrls?: boolean;
  /** Whether to allow localhost/127.0.0.1 URLs */
  allowLocalhost?: boolean;
}

type ParameterRule = NonNullable<
  ToolEgressPolicyOptions['parameterRules']
>[string];

/** What is wrong with a call's arguments under its tool's rules. */
function parameterIssues(
  argsText: string,
  rule: ParameterRule | undefined,
): Array<string> {
  if (rule === undefined) {
    return [];
  }

  const { allowedParams, deniedParams = [], maxParamLength } = rule;

  const issues =
    maxParamLength !== undefined && argsText.length > maxParamLength
      ? ['parameter length exceeds limit']
      : [];

  if (allowedParams === undefined && deniedParams.length === 0) {
    return issues;
  }

  const args = jsonObject.safeParse(argsText.trim() || '{}');

  if (!args.success) {
    return [...issues, 'arguments could not be read'];
  }

  const names = Object.keys(args.data);

  const denied = names.filter(
    (name) =>
      deniedParams.includes(name) || allowedParams?.includes(name) === false,
  );

  return [
    ...issues,
    ...denied.map((name) => `parameter '${name}' is not allowed`),
  ];
}

type EgressIssue = {
  tool: string;
  issue: string;
  severity: 'medium' | 'high';
};

/** Tools the model called that the allow and deny lists rule out. */
function deniedToolIssues(
  tools: Array<string>,
  { allowedTools = [], deniedTools = [] }: ToolEgressPolicyOptions,
): Array<EgressIssue> {
  return tools.flatMap((tool): Array<EgressIssue> => {
    if (deniedTools.includes(tool)) {
      return [{ tool, issue: 'explicitly denied', severity: 'high' }];
    }

    return allowedTools.length > 0 && !allowedTools.includes(tool)
      ? [{ tool, issue: 'not in allowlist', severity: 'medium' }]
      : [];
  });
}

/** Denied arguments, and URLs outside the policy in arguments or text. */
function contentIssues(
  result: AIResult,
  options: ToolEgressPolicyOptions,
): Array<EgressIssue> {
  const { parameterRules = {}, scanForUrls = true } = options;

  const urlIssues = (text: string, tool: string): Array<EgressIssue> =>
    scanForUrls
      ? scanTextEgressViolations(text, options, tool).map((issue) => ({
          tool,
          issue,
          severity: 'high',
        }))
      : [];

  return [
    ...extractToolCallPayloads(result).flatMap(({ toolName, argsText }) => [
      ...parameterIssues(argsText, parameterRules[toolName]).map(
        (issue): EgressIssue => ({ tool: toolName, issue, severity: 'medium' }),
      ),
      ...urlIssues(argsText, `tool:${toolName}`),
    ]),
    ...urlIssues(extractContent(result).text, 'text'),
  ];
}

export function toolEgressPolicy(
  options: ToolEgressPolicyOptions = {},
): OutputGuardrail {
  const { allowedTools = [], deniedTools = [], scanForUrls = true } = options;

  return createOutputGuardrail(
    'tool-egress-policy',
    (context: OutputGuardrailContext) => {
      const { result } = context;
      const { tools: observedTools } = extractProviderTools(result, 'auto');

      const detectedIssues = [
        ...deniedToolIssues(observedTools, options),
        ...contentIssues(result, options),
      ];

      const violations = detectedIssues.map(({ tool, issue }) =>
        issue.startsWith(tool) ? issue : `Tool '${tool}' ${issue}`,
      );

      if (violations.length > 0) {
        return {
          tripwireTriggered: true,
          message: `Tool egress policy violations: ${violations.join('; ')}`,
          severity: detectedIssues.some((i) => i.severity === 'high')
            ? 'critical'
            : 'high',
          metadata: {
            violationCount: violations.length,
            violations,
            detectedIssues,
            observedTools,
            allowedTools,
            deniedTools,
            urlsScanned: scanForUrls,
          },
          suggestion:
            'Review tool usage and URL access patterns for security compliance',
          info: {
            guardrailName: 'tool-egress-policy',
            violationCount: violations.length,
            violations,
            detectedIssues,
            observedTools,
            allowedTools,
            deniedTools,
            urlsScanned: scanForUrls,
          },
        };
      }

      return {
        tripwireTriggered: false,
        metadata: {
          observedTools,
          urlsScanned: scanForUrls,
          policyEnforced: true,
        },
        info: {
          guardrailName: 'tool-egress-policy',
          observedTools,
          urlsScanned: scanForUrls,
          policyEnforced: true,
        },
      };
    },
  );
}
