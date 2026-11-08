---
title: Streaming with Guardrails
description: Learn how to use guardrails with streaming responses
---

Guardrails work seamlessly with streaming responses. You can choose when and how guardrails check streamed content.

## Basic Streaming

Guardrails run automatically after the stream completes:

```ts
import { streamText } from 'ai';
import { withGuardrails, minLengthRequirement } from 'ai-sdk-guardrails';
import { openai } from '@ai-sdk/openai';

const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [minLengthRequirement(100)],
});

// Stream works normally - guardrails run after completion
const { textStream } = await streamText({
  model,
  prompt: 'Explain quantum computing',
});

for await (const chunk of textStream) {
  process.stdout.write(chunk);
}
```

## Stream Modes

### Buffer Mode (Default)

Wait for the entire stream to complete, then check:

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [minLengthRequirement(100)],
  streamMode: 'buffer', // Default - waits for completion
});
```

**Best for:**

- Validating complete responses
- Checking output length
- Running quality assessments
- Schema validation

**Trade-off**: Your user sees nothing until the full response has been checked

### Progressive Mode

Check guardrails as tokens arrive (early termination):

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [toxicityFilter()],
  streamMode: 'progressive', // Check during streaming
  stopOnGuardrailViolation: 1, // Block text on the first violation
});
```

You need `stopOnGuardrailViolation` to block text in this mode. Set a count, a function, or `true`, which stops at two violations or one critical violation.

```ts
// Decide from the violations so far
const stopOnGuardrailViolation = (violations: Array<{ chunkIndex: number }>) =>
  violations.length > 2;
```

**Best for:**

- Real-time content filtering
- Early stopping on violations
- Saving costs (terminate bad generations early)
- Immediate feedback

**Trade-off**: Guardrails judge partial text, and `retry` and text rewrites need buffer mode

### Tool calls

Both modes hold a tool call's arguments until your guardrails have checked the finished call. A blocked call does not run, unless you set both `replaceOnBlocked` and `throwOnBlocked` to `false`. In progressive mode, any violation found when a tool call arrives blocks right away, whatever `stopOnGuardrailViolation` says.

Custom guardrails find the calls in `result.content`, as parts with `type: 'tool-call'`.

## Handling Blocked Streams

### Replace with Fallback

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [minLengthRequirement(100)],
  replaceOnBlocked: true, // Replace with a safe placeholder message
});
```

### Throw Errors

```ts
import { isGuardrailsError } from 'ai-sdk-guardrails';
import { streamText } from 'ai';
import { openai } from '@ai-sdk/openai';
import { withGuardrails, toxicityFilter } from 'ai-sdk-guardrails';

const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [toxicityFilter()],
  throwOnBlocked: true,
});

try {
  const { textStream } = await streamText({ model, prompt: '...' });
  for await (const chunk of textStream) {
    process.stdout.write(chunk);
  }
} catch (error) {
  if (isGuardrailsError(error)) {
    console.error('Stream blocked:', error.message);
  }
}
```

## Auto-Retry on Quality Issues

Automatically retry when streaming output doesn't meet requirements:

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [minLengthRequirement(100)],
  retry: {
    maxRetries: 2,
    buildRetryParams: ({ lastParams }) => ({
      ...lastParams,
      maxOutputTokens: (lastParams.maxOutputTokens ?? 400) + 200,
      prompt: [
        ...lastParams.prompt,
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Please provide a more detailed response.' },
          ],
        },
      ],
    }),
  },
});

const { textStream } = await streamText({ model, prompt: '...' });
// Automatically retries if output is too short
```

## Stream Transform Stopping

For more control, use stream transformers:

```ts
import { streamText } from 'ai';
import { openai } from '@ai-sdk/openai';
import { toxicityFilter } from 'ai-sdk-guardrails';
import { createGuardrailStreamTransform } from 'ai-sdk-guardrails/advanced';

const result = await streamText({
  model: openai('gpt-4o'),
  prompt: '...',
  experimental_transform: createGuardrailStreamTransform([toxicityFilter()], {
    stopOnSeverity: 'high',
  }),
});

// Stops streaming early when a guardrail violation is detected
```

Raise `checkInterval` to check less often. The transform holds text until the next check and checks the rest when the text block ends. For cost control, `createTokenAwareGuardrailTransform` does the same by token count.

These transforms check text. Wrap the model with `withGuardrails` to check tool calls before they run.

### Progressive Mode with Accumulated Text

In progressive mode, guardrails automatically receive the accumulated text as chunks arrive. This allows guardrails to make decisions based on the full text seen so far:

```ts
import { defineOutputGuardrail, extractContent } from 'ai-sdk-guardrails';

const streamingAwareGuardrail = defineOutputGuardrail({
  name: 'streaming-check',
  execute: async ({ result }, accumulatedText) => {
    // In progressive mode, accumulatedText contains all text seen so far
    // In buffer mode it is the full text; without streaming it is undefined
    const text = accumulatedText ?? extractContent(result).text;

    // Check the accumulated text for violations
    if (text.includes('forbidden')) {
      return {
        tripwireTriggered: true,
        message: 'Forbidden content detected',
        severity: 'high',
      };
    }

    return { tripwireTriggered: false };
  },
});
```

The middleware passes `accumulatedText` for streamed responses.

## Monitoring Stream Violations

Track violations during streaming:

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [toxicityFilter()],
  onOutputBlocked: (summary) => {
    // Log to monitoring service
    summary.blockedResults.forEach((r) => console.log('Blocked:', r.message));
  },
});
```

## Best Practices

### 1. Choose the Right Mode

- Use **buffer mode** for quality checks (length, schema, structure)
- Use **progressive mode** for safety checks (toxicity, PII in responses)

### 2. Handle Failures Gracefully

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [minLengthRequirement(100)],
  replaceOnBlocked: true,
  onOutputBlocked: (summary, params, result) => {
    // Log to monitoring
    logger.warn('guardrail.output_blocked', { summary, params, result });
  },
});
```

### 3. Set Appropriate Timeouts

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [toxicityFilter()],
  streamMode: 'progressive',
  stopOnGuardrailViolation: 1,
  executionOptions: { timeout: 30000 }, // 30 second timeout
});
```

## Next Steps

- [Custom Guardrails](/guides/custom-guardrails/) - Create streaming-aware guardrails
- [Advanced Features](/guides/advanced-features/) - Stream transforms and stop conditions
- [Built-in Guardrails](/reference/built-in-guardrails/) - The full guardrail catalog
