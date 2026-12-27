import {
  generateText,
  simulateReadableStream,
  streamText,
  wrapLanguageModel,
} from 'ai';
import type { LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import {
  checkPlainText,
  mapOpenAIConfigToGuardrails,
  registerGuardrails,
  runGuardrails,
} from '../config';
import {
  defineInputGuardrail,
  defineOutputGuardrail,
  executeInputGuardrails,
  withGuardrails,
} from '../guardrails';
import type {
  LanguageModelV4StreamPart,
  NormalizedGuardrailContext,
} from '../types';
import { classifierGuardrail } from './classifier';
import { guardrailMiddleware } from './middleware';
import { outputGuardrailsMiddleware } from './middleware-factories';

const usage = {
  inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const stop = { unified: 'stop', raw: undefined } as const;

const context: NormalizedGuardrailContext = {
  prompt: 'hi',
  messages: [],
  system: '',
};

const finish = { type: 'finish', finishReason: stop, usage } as const;

const words = (...deltas: Array<string>): Array<LanguageModelV4StreamPart> => [
  { type: 'text-start', id: 'a' },
  ...deltas.map((delta) => ({ type: 'text-delta' as const, id: 'a', delta })),
  { type: 'text-end', id: 'a' },
];

const llm = (
  parts: Array<LanguageModelV4StreamPart>,
  answer = 'repaired answer',
) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: answer }],
      finishReason: stop,
      usage,
      warnings: [],
    }),
    doStream: async () => ({
      stream: simulateReadableStream({ chunks: [...parts, finish] }),
    }),
  });

const noBad = defineOutputGuardrail({
  name: 'no-bad',
  execute: async ({ result }, text) => ({
    tripwireTriggered: (text ?? JSON.stringify(result)).includes('bad'),
    message: 'nope',
    severity: 'critical',
  }),
});

const noInput = defineInputGuardrail({
  name: 'no-input',
  execute: async () => ({ tripwireTriggered: true, message: 'nope' }),
});

async function read(model: LanguageModel) {
  const result = streamText({ model, prompt: 'hi', onError: () => {} });
  const errors: Array<unknown> = [];
  let text = '';

  try {
    for await (const part of result.stream) {
      if (part.type === 'error') {
        errors.push(part.error);
      } else if (part.type === 'text-delta') {
        text += part.text;
      }
    }
  } catch (error) {
    errors.push(error);
  }

  return { text, errors };
}

describe('streams the middleware writes', () => {
  it.each([
    ['blocked input', { inputGuardrails: [noInput] }, '[Input blocked: nope]'],
    [
      'blocked buffered output',
      { outputGuardrails: [noBad] },
      '[Output blocked: nope]',
    ],
    [
      'blocked progressive output',
      {
        outputGuardrails: [noBad],
        streamMode: 'progressive' as const,
        stopOnGuardrailViolation: true,
      },
      'good [Output blocked: nope]',
    ],
    [
      'a progressive stream stopped without a replacement',
      {
        outputGuardrails: [noBad],
        streamMode: 'progressive' as const,
        stopOnGuardrailViolation: true,
        replaceOnBlocked: false,
      },
      'good bad',
    ],
    [
      'a retried answer',
      { outputGuardrails: [noBad], retry: { maxRetries: 1 } },
      'repaired answer',
    ],
  ])('are readable by streamText: %s', async (_name, config, expected) => {
    const model = withGuardrails({
      model: llm(words('good ', 'bad', ' more')),
      ...config,
    });

    expect(await read(model)).toEqual({ text: expected, errors: [] });
  });

  it('works the same through guardrailMiddleware', async () => {
    const middleware = guardrailMiddleware({ outputGuardrails: [noBad] });

    const model = wrapLanguageModel({ model: llm(words('bad')), middleware });

    expect(await read(model)).toEqual({
      text: '[Output blocked: nope]',
      errors: [],
    });
  });

  it.each(['buffer', 'progressive'] as const)(
    'throws a typed error in %s mode',
    async (streamMode) => {
      const model = withGuardrails({
        model: llm(words('bad')),
        outputGuardrails: [noBad],
        streamMode,
        stopOnGuardrailViolation: true,
        throwOnBlocked: true,
      });

      const { errors } = await read(model);

      expect(errors[0]).toMatchObject({
        code: 'OUTPUT_BLOCKED',
        blockedGuardrails: [
          { name: 'no-bad', message: 'nope', severity: 'critical' },
        ],
      });
    },
  );

  it('holds tool arguments until the call has passed', async () => {
    const parts: Array<LanguageModelV4StreamPart> = [
      { type: 'tool-input-start', id: '1', toolName: 'send' },
      { type: 'tool-input-delta', id: '1', delta: '{"body":"bad"}' },
      { type: 'tool-input-end', id: '1' },
      {
        type: 'tool-call',
        toolCallId: '1',
        toolName: 'send',
        input: '{"body":"bad"}',
      },
    ];

    const typesFrom = async (tripwireTriggered: boolean) => {
      const model = wrapLanguageModel({
        model: llm(parts),
        middleware: outputGuardrailsMiddleware({
          outputGuardrails: [
            defineOutputGuardrail({
              name: 'verdict',
              execute: async () => ({ tripwireTriggered }),
            }),
          ],
          streamMode: 'progressive',
        }),
      });

      const { stream } = await model.doStream({ prompt: [] });
      const types: Array<string> = [];

      for await (const part of stream) {
        types.push(part.type);
      }

      return types;
    };

    expect(await typesFrom(false)).toEqual([
      ...parts.map(({ type }) => type),
      'finish',
    ]);
    expect(await typesFrom(true)).not.toContain('tool-input-delta');
  });

  it('keeps every other part, in order, when a guardrail rewrites the text', async () => {
    const call = {
      type: 'tool-call' as const,
      toolCallId: '1',
      toolName: 'send',
      input: '{}',
    };

    const source = {
      type: 'source' as const,
      sourceType: 'url' as const,
      id: 's',
      url: 'https://example.com',
    };

    const redact = defineOutputGuardrail({
      name: 'redact',
      execute: async ({ result }) => {
        void Object.assign(result, { text: 'redacted' });

        return { tripwireTriggered: false };
      },
    });

    const model = wrapLanguageModel({
      model: llm([source, ...words('sec', 'ret'), call]),
      middleware: outputGuardrailsMiddleware({ outputGuardrails: [redact] }),
    });

    const { stream } = await model.doStream({ prompt: [] });
    const parts: Array<LanguageModelV4StreamPart> = [];

    for await (const part of stream) {
      parts.push(part);
    }

    expect(parts).toEqual([
      source,
      expect.objectContaining({ type: 'text-start' }),
      expect.objectContaining({ delta: 'redacted' }),
      expect.objectContaining({ type: 'text-end' }),
      call,
      finish,
    ]);
  });
});

const flags = (word: string) =>
  defineOutputGuardrail({
    name: word,
    execute: async ({ result }) => ({
      tripwireTriggered: JSON.stringify(result).includes(word),
      message: word,
    }),
  });

it('tells each retry what the previous answer got wrong', async () => {
  const answers = ['first', 'second', 'fine'];
  const seen: Array<string> = [];

  const model = withGuardrails({
    model: new MockLanguageModelV4({
      doGenerate: async ({ prompt }) => {
        seen.push(JSON.stringify(prompt.at(-1)));

        return {
          content: [{ type: 'text', text: answers[seen.length - 1] ?? '' }],
          finishReason: stop,
          usage,
          warnings: [],
        };
      },
    }),
    outputGuardrails: [flags('first'), flags('second')],
    retry: { maxRetries: 2 },
  });

  const { text } = await generateText({ model, prompt: 'hi' });

  expect(text).toBe('fine');
  expect(seen[1]).toContain('blocked: first');
  expect(seen[2]).toContain('blocked: second');
});

describe('guardrail execution', () => {
  it.each([true, false])(
    'runs a failing guardrail once and logs it (parallel: %s)',
    async (parallel) => {
      const execute = vi.fn(async () => {
        throw new Error('offline');
      });

      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };

      const results = await executeInputGuardrails(
        [defineInputGuardrail({ name: 'flaky', execute })],
        context,
        { parallel, continueOnFailure: false, logger },
      );

      expect(execute).toHaveBeenCalledTimes(1);
      expect(results[0]?.tripwireTriggered).toBe(true);
      expect(logger.error.mock.calls.flat().join()).toContain('offline');
    },
  );

  it('aborts guardrails when the caller cancels the call', async () => {
    const caller = new AbortController();
    let received: AbortSignal | undefined;

    const slow = classifierGuardrail({
      name: 'slow',
      classify: async (_text, { signal }) => {
        received = signal;

        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('stop')));
        });
      },
    });

    const call = generateText({
      model: withGuardrails({ model: llm([]), inputGuardrails: [slow] }),
      prompt: 'hi',
      abortSignal: caller.signal,
    }).catch(() => undefined);

    await vi.waitFor(() => expect(received).toBeDefined());
    caller.abort();
    await call;

    expect(received?.aborted).toBe(true);
  });
});

describe('config checks', () => {
  it('registers both kinds of guardrail for plain text and contexts', async () => {
    registerGuardrails(
      [
        noBad,
        defineInputGuardrail({
          name: 'no-worse',
          execute: async (context) => ({
            tripwireTriggered: JSON.stringify(context).includes('worse'),
          }),
        }),
      ],
      { prefix: 'kinds' },
    );

    const bundle = {
      version: 1,
      guardrails: ['kinds-no-bad', 'kinds-no-worse'].map((name) => ({
        name,
        config: {},
      })),
    };

    const verdicts = async (input: string) => {
      const { results } = await runGuardrails(input, bundle);

      return results.map((r) => [r.tripwireTriggered, r.executionFailed]);
    };

    expect(await verdicts('fine')).toEqual([
      [false, undefined],
      [false, undefined],
    ]);
    expect(await verdicts('bad and worse')).toEqual([
      [true, undefined],
      [true, undefined],
    ]);
  });

  it('throws a typed error from checkPlainText', async () => {
    const keywords = {
      version: 1,
      guardrails: [{ name: 'Keyword Filter', config: { keywords: ['acme'] } }],
    };

    await expect(checkPlainText('buy acme', keywords)).rejects.toMatchObject({
      code: 'INPUT_BLOCKED',
      blockedGuardrails: [{ name: 'Keyword Filter' }],
      guardrailResults: [{ tripwireTriggered: true }],
    });
  });

  it('moderates each message on its own, in batches', async () => {
    const batches: Array<number> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, { body }: { body: string }) => {
        const { input }: { input: Array<string> } = JSON.parse(body);
        batches.push(input.length);

        return Response.json({
          results: input.map((text) => ({
            categories: { hate: text === 'hateful', violence: false },
          })),
        });
      }),
    );

    const { inputGuardrails = [] } = mapOpenAIConfigToGuardrails(
      {
        input: { version: 1, guardrails: [{ name: 'Moderation', config: {} }] },
      },
      { openaiApiKey: 'k' },
    );

    const messages = Array.from({ length: 40 }, (_, i) => ({
      role: 'user' as const,
      content: i === 35 ? 'hateful' : 'hello',
    }));

    const [result] = await executeInputGuardrails(
      inputGuardrails,
      { ...context, messages },
      { logLevel: 'none' },
    );

    vi.unstubAllGlobals();

    expect(batches).toEqual([32, 8]);
    expect(result?.info).toMatchObject({ flaggedCategories: ['hate'] });
  });

  it('reports the tokens a judge used', async () => {
    const { results } = await runGuardrails(
      'hi',
      { version: 1, guardrails: [{ name: 'Jailbreak', config: {} }] },
      { llm: llm([], '{"flagged":false,"confidence":0}') },
    );

    expect(results[0]?.info).toMatchObject({
      usage: { inputTokens: 7, outputTokens: 5 },
    });
  });
});
