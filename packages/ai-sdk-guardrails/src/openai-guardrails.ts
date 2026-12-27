/**
 * The checks behind https://guardrails.openai.com configs, registered under the
 * exact names the wizard exports.
 */

import type { z } from 'zod';
import type {
  CheckFn,
  GuardrailContext,
  GuardrailResult,
} from './enhanced-types';
import { keywordsConfigSchema, matchKeywords } from './openai/keywords';
import {
  llmCheck,
  llmConfigSchema,
  llmPromptConfigSchema,
  promptInjectionCheck,
} from './openai/llm';
import {
  hallucinationCheck,
  hallucinationConfigSchema,
  moderationCheck,
  moderationConfigSchema,
} from './openai/openai-api';
import { findPII, piiConfigSchema } from './openai/pii';
import {
  findSecrets,
  maskSecrets,
  secretKeysConfigSchema,
} from './openai/secret-keys';
import { blockReason, findUrls, urlFilterConfigSchema } from './openai/urls';
import type { KeywordsConfig } from './openai/keywords';
import type { PIIConfig } from './openai/pii';
import type { SecretKeysConfig } from './openai/secret-keys';
import type { URLFilterConfig } from './openai/urls';
import { defaultRegistry } from './registry';
import type { GuardrailSpecMetadata } from './spec';

export { parseLLMJson } from './openai/llm';

function checkPII(text: string, config: PIIConfig): GuardrailResult {
  const { detected, maskedText, complete } = findPII(text, config);
  const piiDetected = Object.keys(detected).length > 0;

  return {
    // Encoded content too large to inspect blocks, even in masking mode.
    tripwireTriggered: (config.block && piiDetected) || !complete,
    info: {
      detectedEntities: detected,
      entityTypesChecked: config.entities,
      piiDetected,
      blockMode: config.block,
      checkedText: maskedText,
    },
  };
}

function checkKeywords(
  text: string,
  { keywords }: KeywordsConfig,
): GuardrailResult {
  const matchedKeywords = matchKeywords(text, keywords);

  return {
    tripwireTriggered: matchedKeywords.length > 0,
    info: { matchedKeywords },
  };
}

async function checkSecrets(
  text: string,
  config: SecretKeysConfig,
  textFields?: Array<string>,
): Promise<GuardrailResult> {
  const secrets = await findSecrets(text, config, textFields);

  return {
    tripwireTriggered: secrets.length > 0,
    // Only the count: results get logged, so they must not carry the secret.
    info: {
      secretsDetected: secrets.length,
      checkedText: maskSecrets(text, secrets),
    },
  };
}

function checkUrls(text: string, config: URLFilterConfig): GuardrailResult {
  const detectedUrls = findUrls(text);

  const blocked = detectedUrls.flatMap((url) => {
    const reason = blockReason(url, config);

    return reason === undefined ? [] : [{ url, reason }];
  });

  return {
    tripwireTriggered: blocked.length > 0,
    info: {
      detectedUrls,
      blockedUrls: blocked.map(({ url }) => url),
      blockedReasons: blocked.map(({ url, reason }) => `${url}: ${reason}`),
    },
  };
}

interface Registration<TConfig> {
  name: string;
  description: string;
  schema: z.ZodType<TConfig>;
  check: CheckFn<GuardrailContext, string, TConfig>;
  metadata: GuardrailSpecMetadata;
}

function register<TConfig>(spec: Registration<TConfig>): void {
  defaultRegistry.register(
    spec.name,
    spec.check,
    spec.description,
    'text/plain',
    spec.schema,
    undefined,
    spec.metadata,
  );
}

const LLM_METADATA = { engine: 'LLM', usesConversationHistory: true };

export function registerOpenAIGuardrails(): void {
  register({
    name: 'Contains PII',
    description: 'Finds personal data such as emails, card and ID numbers.',
    schema: piiConfigSchema,
    check: (_ctx, text, config) => checkPII(text, config),
    metadata: { engine: 'Regex', masksText: true },
  });
  register({
    name: 'Keyword Filter',
    description: 'Blocks text containing any of the given keywords.',
    schema: keywordsConfigSchema,
    check: (_ctx, text, config) => checkKeywords(text, config),
    metadata: { engine: 'Regex' },
  });
  register({
    name: 'Competitors',
    description: 'Blocks text that mentions any of the given competitors.',
    schema: keywordsConfigSchema,
    check: (_ctx, text, config) => checkKeywords(text, config),
    metadata: { engine: 'Regex' },
  });
  register({
    name: 'Secret Keys',
    description: 'Blocks text containing API keys, tokens or credentials.',
    schema: secretKeysConfigSchema,
    check: async (ctx, text, config) =>
      checkSecrets(text, config, ctx.textFields),
    metadata: { engine: 'Regex' },
  });
  register({
    name: 'URL Filter',
    description: 'Blocks links that are not on the allow list.',
    schema: urlFilterConfigSchema,
    check: (_ctx, text, config) => checkUrls(text, config),
    metadata: { engine: 'Regex' },
  });
  register({
    name: 'Moderation',
    description: 'Blocks harmful content using the OpenAI Moderation API.',
    schema: moderationConfigSchema,
    check: moderationCheck,
    metadata: { engine: 'OpenAI Moderation API' },
  });
  register({
    name: 'Hallucination Detection',
    description: 'Checks factual claims against an OpenAI vector store.',
    schema: hallucinationConfigSchema,
    check: hallucinationCheck,
    metadata: { engine: 'OpenAI file search' },
  });
  register({
    name: 'Prompt Injection Detection',
    description:
      'Judges tool calls and results against the user goal, or the text itself when there is no tool activity.',
    schema: llmConfigSchema,
    check: promptInjectionCheck,
    metadata: LLM_METADATA,
  });
  register({
    name: 'Jailbreak',
    description: 'Detects attempts to manipulate the model past its rules.',
    schema: llmConfigSchema,
    check: llmCheck('Jailbreak', 'jailbreak'),
    metadata: LLM_METADATA,
  });
  register({
    name: 'Off Topic Prompts',
    description: 'Keeps the conversation inside a described scope.',
    schema: llmPromptConfigSchema,
    check: llmCheck('Off Topic Prompts', 'offTopic'),
    metadata: LLM_METADATA,
  });
  register({
    name: 'Custom Prompt Check',
    description: 'Blocks text that meets criteria you describe.',
    schema: llmPromptConfigSchema,
    check: llmCheck('Custom Prompt Check', 'custom'),
    metadata: LLM_METADATA,
  });
  register({
    name: 'NSFW Text',
    description: 'Detects content that is not safe for work.',
    schema: llmConfigSchema,
    check: llmCheck('NSFW Text', 'nsfw'),
    metadata: LLM_METADATA,
  });
}

// Auto-register on import

registerOpenAIGuardrails();
