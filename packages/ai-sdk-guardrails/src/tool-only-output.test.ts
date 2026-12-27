import { generateText, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { mapOpenAIConfigToGuardrails } from './config-mapper';
import { withGuardrails } from './guardrails';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

it('judges tool-only output with a Custom Prompt Check before executing it', async () => {
  const judge = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: '{"flagged":true,"confidence":1}' }],
      finishReason: { unified: 'stop', raw: undefined },
      usage,
      warnings: [],
    }),
  });

  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [
        {
          type: 'tool-call',
          toolCallId: '1',
          toolName: 'send',
          input: '{"body":"confidential project details"}',
        },
      ],
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
      warnings: [],
    }),
  });

  const sent: Array<string> = [];

  const guarded = withGuardrails({
    model,
    ...mapOpenAIConfigToGuardrails(
      {
        output: {
          version: 1,
          guardrails: [
            {
              name: 'Custom Prompt Check',
              config: {
                system_prompt_details:
                  'Flag disclosure of confidential projects.',
              },
            },
          ],
        },
      },
      { llm: judge },
    ),
  });

  await generateText({
    model: guarded,
    prompt: 'Send a message',
    tools: {
      send: tool({
        inputSchema: z.object({ body: z.string() }),
        execute: async ({ body }) => {
          sent.push(body);

          return 'sent';
        },
      }),
    },
  });

  expect(sent).toEqual([]);
  expect(judge.doGenerateCalls).toHaveLength(1);
});
