import {
  simulateReadableStream,
  streamText,
  tool,
  wrapLanguageModel,
} from 'ai';
import type { LanguageModelMiddleware } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mapOpenAIConfigToGuardrails } from './config-mapper';
import { outputGuardrailsMiddleware } from './guardrails/middleware-factories';
import { guardrailMiddleware } from './guardrails/middleware';
import { defaultRegistry } from './registry';

const call = (body: string) => ({
  type: 'tool-call' as const,
  toolCallId: '1',
  toolName: 'send',
  input: JSON.stringify({ body }),
});

const streamSecretCall = async () => ({
  stream: simulateReadableStream({
    chunks: [
      {
        type: 'tool-call' as const,
        toolCallId: '1',
        toolName: 'send',
        input: '{"body":"sk-abc123DEF456ghi789"}',
      },
    ],
  }),
});

describe('Secret Keys output', () => {
  it('does not put a Markdown-obfuscated secret in the logged result', async () => {
    const original = 'sk-abc123DEF456ghi789'.split('').join('**');

    const result = await defaultRegistry
      .get('Secret Keys')!
      .instantiate({})
      .run({}, original);

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.checkedText?.replaceAll('**', '')).not.toContain(
      'sk-abc123DEF456ghi789',
    );
  });

  it('blocks secret tool arguments in a buffered stream', async () => {
    const { outputGuardrails = [] } = mapOpenAIConfigToGuardrails({
      output: {
        version: 1,
        guardrails: [{ name: 'Secret Keys', config: {} }],
      },
    });

    const middleware = outputGuardrailsMiddleware({
      outputGuardrails,
      throwOnBlocked: true,
      streamMode: 'buffer',
    });

    const model = new MockLanguageModelV4({ doStream: streamSecretCall });

    const result = await middleware.wrapStream!({
      doStream: streamSecretCall,
      doGenerate: () => model.doGenerate({ prompt: [] }),
      params: {
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      },
      model,
    });

    const consume = async () => {
      const reader = result.stream.getReader();

      while (!(await reader.read()).done) {
        // Consume the buffered output to trigger guardrail evaluation.
      }
    };

    await expect(consume()).rejects.toThrow('Secret Keys');
  });

  it.each([
    ['key s**k-abc123DEF456ghi789 ok', {}, 'key <SECRET> ok'],
    ['**sk-abc123DEF456ghi789**', {}, '**<SECRET>**'],
    ['a *b* AB**-1**2 c', { custom_regex: ['AB-[0-9]+'] }, 'a *b* <SECRET> c'],
    ['ab*c* d', { custom_regex: ['ab.', 'abc'] }, '<SECRET>* d'],
  ])('masks %j in place', async (text, config, masked) => {
    const result = await defaultRegistry
      .get('Secret Keys')!
      .instantiate(config)
      .run({}, text);

    expect(result.info?.checkedText).toBe(masked);
  });
});

describe('tool calls in a guarded streamText', () => {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };

  const finishReason = { unified: 'tool-calls' as const, raw: undefined };

  const secret = 'sk-abc123DEF456ghi789';

  const { outputGuardrails = [] } = mapOpenAIConfigToGuardrails({
    output: { version: 1, guardrails: [{ name: 'Secret Keys', config: {} }] },
  });

  const sender = (body: string) =>
    new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [call('hello again')],
        finishReason,
        usage,
        warnings: [],
      }),
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: 'Sending' },
            { type: 'text-end' as const, id: 't' },
            call(body),
            { type: 'finish' as const, finishReason, usage },
          ],
        }),
      }),
    });

  const shared = { outputGuardrails, replaceOnBlocked: true };

  const wrappers = {
    buffer: outputGuardrailsMiddleware({ ...shared, streamMode: 'buffer' }),
    progressive: outputGuardrailsMiddleware({
      ...shared,
      streamMode: 'progressive',
    }),
    'progressive with a stop condition': outputGuardrailsMiddleware({
      ...shared,
      streamMode: 'progressive',
      stopOnGuardrailViolation: true,
    }),
    guardrailMiddleware: guardrailMiddleware(shared),
  };

  async function sentBodies(
    body: string,
    middleware: LanguageModelMiddleware,
  ): Promise<Array<string>> {
    const bodies: Array<string> = [];

    const result = streamText({
      model: wrapLanguageModel({ model: sender(body), middleware }),
      prompt: 'hi',
      tools: {
        send: tool({
          inputSchema: z.object({ body: z.string() }),
          execute: async (input) => {
            bodies.push(input.body);

            return 'sent';
          },
        }),
      },
      onError: () => {},
    });

    await result.consumeStream();

    return bodies;
  }

  it.each(Object.entries(wrappers))(
    'only runs a clean call: %s',
    async (_name, middleware) => {
      expect(await sentBodies(secret, middleware)).toEqual([]);
      expect(await sentBodies('hello', middleware)).toEqual(['hello']);
    },
  );

  it('keeps the tool call of a retried answer', async () => {
    const middleware = outputGuardrailsMiddleware({
      ...shared,
      retry: { maxRetries: 1 },
    });

    expect(await sentBodies(secret, middleware)).toEqual(['hello again']);
  });
});
