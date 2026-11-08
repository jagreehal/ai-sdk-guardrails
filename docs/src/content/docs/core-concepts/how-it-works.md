---
title: How Guardrails Work
description: Understanding the architecture and execution flow of AI SDK Guardrails
---

Guardrails run as middleware: input guardrails before the model call, output guardrails after it. Guardrails in the same stage run in parallel with each other.

## Architecture

```mermaid
flowchart LR
  A[Input] --> B[Input Guardrails]
  B -->|✅ Clean| C[AI Model]
  B -->|❌ Blocked| X[No API Call]
  C --> D[Output Guardrails]
  D -->|✅ Clean| E[Response]
  D -->|❌ Blocked| R[Retry/Replace/Block]
```

## Three-Step Workflow

1. **Receive**: Input or output arrives
2. **Check**: Guardrails run (PII detection, validation, etc.)
3. **Decide**: Pass through, block, or retry

## Middleware Pattern

Guardrails are implemented as middleware, which means:

- **Non-invasive**: Your existing code doesn't change
- **Composable**: Stack multiple guardrails together
- **Observable**: Works with your existing telemetry and logging
- **Flexible**: Add, remove, or modify guardrails without touching core logic

## Input Guardrails

Input guardrails run **before** the AI model is called:

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  inputGuardrails: [
    piiDetector(), // Check for PII
    promptInjectionDetector(), // Check for injection
  ],
});
```

**Benefits:**

- ✅ Block bad requests before API costs
- ✅ Prevent compliance violations
- ✅ Protect against prompt injection
- ✅ No wasted tokens

## Output Guardrails

Output guardrails run **after** the AI model responds:

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [
    sensitiveDataFilter(), // Block personal data and keys
    minLengthRequirement(100), // Enforce quality
  ],
});
```

**Behaviors:**

- **Block**: Prevent response from being returned
- **Replace**: Return a safe fallback message
- **Retry**: Automatically retry with modified parameters
- **Warn**: Log violation but allow response

## Streaming Support

Guardrails work seamlessly with streaming:

### Buffer Mode (Default)

Wait for the entire stream to complete, then check:

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [minLengthRequirement(100)],
  streamMode: 'buffer', // Default
});
```

**When to use:**

- Need to validate complete responses
- Running quality checks that require full text
- Checking output length or structure

### Progressive Mode

Check guardrails as tokens arrive (early termination):

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  outputGuardrails: [toxicityFilter()],
  streamMode: 'progressive',
  stopOnGuardrailViolation: 1, // Block text on the first violation
});
```

**When to use:**

- Need to stop generation early
- Detecting violations in real-time
- Saving costs by early termination

## Parallel Execution

All guardrails in a group run in parallel for maximum performance:

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  inputGuardrails: [
    piiDetector(), // Runs in parallel
    promptInjectionDetector(), // Runs in parallel
    profanityFilter(), // Runs in parallel
  ],
});
```

**Result**: Fastest possible validation with minimal latency.

## Error Handling

Guardrails can be configured to handle errors gracefully:

```ts
const model = withGuardrails({
  model: openai('gpt-4o'),
  inputGuardrails: [piiDetector()],
  throwOnBlocked: true, // Throw errors
  executionOptions: {
    parallel: false,
    continueOnFailure: true, // Run the remaining guardrails after one trips
  },
});
```

A guardrail that throws or times out blocks. The `executionOptions.logLevel` setting (`warn` by default) logs triggered and failed guardrails to the console, or to your own `logger`.

See [Basic Protection](/guides/basic-protection/) for error-handling strategies.
