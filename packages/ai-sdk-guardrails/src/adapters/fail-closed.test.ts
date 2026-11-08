import { describe, expect, it, vi } from 'vitest';
import { executeInputGuardrails } from '../guardrails';
import { defaultRegistry } from '../registry';
import '../openai-guardrails';
import type { InputGuardrail, NormalizedGuardrailContext } from '../types';

const context: NormalizedGuardrailContext = {
  prompt: 'hi',
  messages: [],
  system: '',
};

const run = (guardrail: InputGuardrail, timeout?: number) =>
  executeInputGuardrails([guardrail], context, {
    logLevel: 'none',
    timeout,
  });

describe('guardrail execution', () => {
  it('blocks when a guardrail throws or times out', async () => {
    const [thrown] = await run({
      name: 'throws',
      execute: () => {
        throw new Error('boom');
      },
    });

    const [late] = await run(
      { name: 'hangs', execute: () => new Promise(() => {}) },
      5,
    );

    expect(thrown).toMatchObject({
      tripwireTriggered: true,
      executionFailed: true,
    });
    expect(late).toMatchObject({
      tripwireTriggered: true,
      executionFailed: true,
    });
  });

  it('keeps a deliberate allow and the info of a result', async () => {
    const [result] = await run({
      name: 'allows',
      execute: () => ({
        tripwireTriggered: false,
        executionFailed: true,
        info: { checkedText: 'masked' },
      }),
    });

    expect(result?.tripwireTriggered).toBe(false);
    expect(result?.info?.checkedText).toBe('masked');
  });

  it('leaves the registry alone when runs overlap', async () => {
    const original = defaultRegistry.get('Contains PII');

    const release: Array<() => void> = [];

    const start = async () =>
      run({
        name: 'Contains PII',
        execute: async () =>
          new Promise((resolve) => {
            release.push(() => {
              resolve({ tripwireTriggered: false });
            });
          }),
      });

    const first = start();
    const second = start();
    await vi.waitFor(() => {
      expect(release).toHaveLength(2);
    });
    release[0]?.();
    await first;
    release[1]?.();
    await second;

    expect(defaultRegistry.get('Contains PII')).toBe(original);
  });
});
