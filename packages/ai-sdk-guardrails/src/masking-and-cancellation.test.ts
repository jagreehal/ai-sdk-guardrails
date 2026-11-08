import type { ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { expect, it, vi } from 'vitest';
import {
  mapOpenAIConfigToGuardrails,
  registerGuardrails,
  runGuardrails,
  runPipeline,
} from './config';
import { executeInputGuardrails, executeOutputGuardrails } from './guardrails';
import {
  classifierGuardrail,
  classifierOutputGuardrail,
} from './guardrails/classifier';
import { asGuardrailResult } from './guardrails/middleware-factories';
import { toxicityFilter } from './guardrails/output';
import type {
  NormalizedGuardrailContext,
  OutputGuardrailContext,
} from './types';

const inputContext: NormalizedGuardrailContext = {
  prompt: 'hello',
  messages: [{ role: 'user', content: 'hello' }],
  system: '',
};

it('does not send assistant history that encoded-PII masking could not inspect', async () => {
  const generate = vi.fn(async (_messages: Array<ModelMessage>) => ({
    text: 'ok',
  }));

  const input: Array<ModelMessage> = [
    { role: 'user', content: 'hello' },
    {
      role: 'assistant',
      content: btoa(`${'x'.repeat(7600)} alice@example.com`),
    },
    { role: 'user', content: 'continue' },
  ];

  await runPipeline({
    input,
    pipeline: {
      pre_flight: {
        version: 1,
        guardrails: [
          {
            name: 'Contains PII',
            config: {
              entities: ['EMAIL_ADDRESS'],
              detect_encoded_pii: true,
            },
          },
        ],
      },
    },
    generate,
  }).catch(() => undefined);

  expect(generate).not.toHaveBeenCalled();
});

it('aborts the classifier request when the production parallel runtime times out', async () => {
  let receivedSignal: AbortSignal | undefined;

  const guardrail = classifierGuardrail({
    name: 'test classifier cancellation',
    classify: async (_text, { signal }) => {
      receivedSignal = signal;

      return new Promise(() => {});
    },
  });

  const results = await executeInputGuardrails([guardrail], inputContext, {
    timeout: 5,
    continueOnFailure: true,
  });

  expect(results[0]?.executionFailed).toBe(true);
  expect(receivedSignal?.aborted).toBe(true);
});

it.each([
  ['an uninspectable value', btoa(`${'x'.repeat(7600)} a@x.com`), {}],
  ['PII with block: true', 'I am a@x.com', { block: true }],
])(
  'reports %s in assistant history as blocked',
  async (_name, content, extra) => {
    const entities = ['EMAIL_ADDRESS'];

    const { blockedBy, stages } = await runPipeline({
      input: [
        { role: 'assistant', content },
        { role: 'user', content: 'continue' },
      ],
      pipeline: {
        pre_flight: {
          version: 1,
          guardrails: [
            {
              name: 'Contains PII',
              config: { entities, detect_encoded_pii: true, ...extra },
            },
          ],
        },
      },
      generate: async () => ({ text: 'ok' }),
    });

    expect(blockedBy).toBe('pre_flight');
    expect(stages.pre_flight?.blocked).toBe(true);
  },
);

/** A judge model that never answers and keeps the signals it was given. */
function hangingJudge() {
  const signals: Array<AbortSignal | undefined> = [];

  const llm = new MockLanguageModelV4({
    doGenerate: async ({ abortSignal }) => {
      signals.push(abortSignal);

      return new Promise(() => {});
    },
  });

  return { llm, signals };
}

const jailbreak = {
  version: 1,
  guardrails: [{ name: 'Jailbreak', config: {} }],
};

const outputContext: OutputGuardrailContext = {
  input: inputContext,
  result: asGuardrailResult({ text: 'hello' }),
};

it('aborts output classifiers and config LLM checks on a timeout', async () => {
  const { llm, signals } = hangingJudge();

  const classifier = classifierOutputGuardrail({
    name: 'output classifier',
    classify: async (_text, { signal }) => {
      signals.push(signal);

      return new Promise(() => {});
    },
  });

  const { inputGuardrails = [], outputGuardrails = [] } =
    mapOpenAIConfigToGuardrails(
      { input: jailbreak, output: jailbreak },
      { llm },
    );

  const options = { timeout: 5, continueOnFailure: true };

  await executeInputGuardrails(inputGuardrails, inputContext, options);
  await executeOutputGuardrails(
    [classifier, ...outputGuardrails],
    outputContext,
    options,
  );
  await executeOutputGuardrails([classifier], outputContext, {
    ...options,
    logLevel: 'none',
  });

  expect(signals.map((signal) => signal?.aborted)).toEqual([
    true,
    true,
    true,
    true,
  ]);
});

it.each([{ timeoutMs: 5 }, { globalTimeoutMs: 5 }])(
  'aborts runGuardrails checks with %o',
  async (options) => {
    const { llm, signals } = hangingJudge();

    await runGuardrails('hello', jailbreak, { llm }, options).catch(() => {});

    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
  },
);

it('aborts a Moderation request when the caller cancels', async () => {
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) => new Promise<never>(() => {}),
  );

  vi.stubGlobal('fetch', fetchMock);

  const caller = new AbortController();

  const run = runGuardrails(
    'hello',
    { version: 1, guardrails: [{ name: 'Moderation', config: {} }] },
    { openaiApiKey: 'k' },
    { signal: caller.signal },
  );

  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  caller.abort();

  await expect(run).rejects.toThrow('aborted');
  expect(fetchMock.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  vi.unstubAllGlobals();
});

it('still runs a registered built-in output guardrail', async () => {
  registerGuardrails([toxicityFilter()], { prefix: 'signal-test' });

  const { name } = toxicityFilter();

  const { results } = await runGuardrails(outputContext, {
    version: 1,
    guardrails: [{ name: `signal-test-${name}`, config: {} }],
  });

  expect(results[0]?.executionFailed).toBeFalsy();
  expect(results[0]?.tripwireTriggered).toBe(false);
});
