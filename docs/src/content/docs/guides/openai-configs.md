---
title: OpenAI Guardrails Configs
description: Use guardrails_config.json exports from guardrails.openai.com directly with AI SDK Guardrails.
---

AI SDK Guardrails uses the same configuration schema as [OpenAI Guardrails](https://guardrails.openai.com). That means the `guardrails_config.json` file you download from the OpenAI Guardrails wizard runs unchanged in your AI SDK app.

This guide shows how to:

1. Load a config exported from the OpenAI wizard.
2. Run the whole pipeline around a model call, or one stage at a time.
3. Convert the config into the familiar `withGuardrails()` shape so you can mix in AI SDK–specific guardrails.

## 1. Export a config

Create or adjust a pipeline at https://guardrails.openai.com, then click **Download config** to get a `guardrails_config.json` file. The file has the structure:

```jsonc
{
  "version": 1,
  "pre_flight": {
    "version": 1,
    "guardrails": [
      { "name": "Contains PII", "config": { "entities": ["EMAIL_ADDRESS"] } },
    ],
  },
  "input": {
    "version": 1,
    "guardrails": [
      {
        "name": "Prompt Injection Detection",
        "config": { "confidence_threshold": 0.65 },
      },
    ],
  },
  "output": {
    "version": 1,
    "guardrails": [
      {
        "name": "Moderation",
        "config": { "categories": ["hate", "violence"] },
      },
    ],
  },
}
```

All guardrail names are registered inside `ai-sdk-guardrails`, so you can reference them verbatim. What each one needs:

| Guardrail                                                                                | Engine                | Needs                                                                    |
| ---------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------ |
| Contains PII, Keyword Filter, Competitors, Secret Keys, URL Filter                       | Regex                 | nothing                                                                  |
| Prompt Injection Detection, Jailbreak, Off Topic Prompts, Custom Prompt Check, NSFW Text | LLM                   | `llm` in the context                                                     |
| Moderation                                                                               | OpenAI Moderation API | `openaiApiKey` in the context or `OPENAI_API_KEY` env var                |
| Hallucination Detection                                                                  | OpenAI file search    | the same API key, and a vector store id (`vs_...`) in `knowledge_source` |

What to expect from them:

- **URL Filter** blocks every link that isn't in `url_allow_list`, so an empty list blocks all of them. Text such as `node.js` reads as a link too, and so does a domain after a comma, as in `https://a.com/x,b.com`.
- **Contains PII** with `block: false` (the default) masks instead of blocking when it is in `pre_flight`. `runPipeline()` and `withGuardrails()` replace personal data in user and assistant messages, history included, before the model and the `input` checks see it. With `block: true` it blocks instead, also for personal data in earlier assistant messages. An encoded value too long to inspect always blocks. In `input` and `output` it only reports, with the masked text in `info.checkedText`.
- Your own registered checks receive the text joined with newlines or spaces. Read `ctx.textFields` for the separate values.
- Masking leaves system instructions, tool calls, tool results and files as they are.
- **Prompt Injection Detection** compares tool calls and tool results with what the user asked for. With no tool activity it judges the text itself.
- **Secret Keys** matches `custom_regex` against each message or tool argument on its own, so `^` and `$` work. It accepts up to 32 patterns of 1,024 characters. Patterns get 250 ms in total, then the check blocks. Running them needs `node:vm`, so runtimes without it block as well.
- LLM checks ask for structured output, and fall back to finding the JSON object in the reply for models without it. They run on the `llm` you pass. The `model` in the config is only used by Hallucination Detection.

A guardrail that can't reach a verdict blocks and reports `executionFailed: true`: a missing `llm` or API key, an LLM reply without a boolean `flagged` and a `confidence` in [0, 1], a moderation response without results, a moderation call that takes longer than 10 seconds, or any check that throws or exceeds `timeoutMs`. Pass `raiseGuardrailErrors: true` to `runGuardrails()` to make those throw instead.

Cancel a run with `signal`: `runGuardrails()` and `runPipeline()` reject with your abort reason. Results from LLM checks report the tokens they used in `info.usage`, and Hallucination Detection lists `info.hallucinated_statements` and `info.verified_statements`. Moderation scores each message or tool argument on its own.

Set `openaiBaseURL` in the context to send Moderation and Hallucination Detection to another OpenAI-compatible endpoint, such as a proxy.

For Azure OpenAI, set `azureOpenAI: { baseURL, apiKey }` with `https://RESOURCE.openai.azure.com/openai/v1`. Only Hallucination Detection uses it: `model` must be your deployment name, and the vector store must be in the same resource. Moderation still needs an OpenAI key, because Azure OpenAI has no moderation endpoint. For the older dated API, use `https://RESOURCE.openai.azure.com/openai` and add `apiVersion`.

## 2. Run the pipeline

`runPipeline()` runs `pre_flight`, `input`, your model call and `output` in order, and stops at the first stage that blocks. `generate` receives the masked input, so use its argument and not the original. Before the call, text checks such as `Secret Keys` and `Moderation` read every user message, so something in an earlier turn blocks each later call until you remove it from the history. LLM checks judge the latest message and see earlier turns as context:

```ts
import { openai } from '@ai-sdk/openai';
import { generateText, type ModelMessage } from 'ai';
import { loadPipelineConfig, runPipeline } from 'ai-sdk-guardrails/config';

// Load from file path, JSON string, or object literal
const pipeline = await loadPipelineConfig('./guardrails_config.json');

export async function handleChat(messages: ModelMessage[]) {
  const { blockedBy, response, stages } = await runPipeline({
    input: messages, // or a prompt string
    pipeline,
    generate: (messages) => generateText({ model: openai('gpt-4o'), messages }),
    context: { llm: openai('gpt-4o-mini') }, // Required for LLM checks
  });

  if (blockedBy) {
    return Response.json({
      error: `Blocked by ${blockedBy}`,
      details: stages[blockedBy]?.results,
    });
  }

  return Response.json({ text: response?.text });
}
```

The output stage checks `response.text` and the arguments of `response.toolCalls`. Tools with an `execute` function have already run by then, so to check a call before it runs, or to stream, wrap the model instead (section 3).

### Run one stage

`runStageGuardrails()` runs a single stage on the one text you pass, and changes nothing. Pass `messages` so LLM checks can judge earlier turns and tool activity:

```ts
import { openai } from '@ai-sdk/openai';
import type { ModelMessage } from 'ai';
import {
  loadPipelineConfig,
  runStageGuardrails,
} from 'ai-sdk-guardrails/config';

const pipeline = await loadPipelineConfig('./guardrails_config.json');

export async function isBlocked(userPrompt: string, messages: ModelMessage[]) {
  const result = await runStageGuardrails(userPrompt, pipeline, 'input', {
    llm: openai('gpt-4o-mini'),
    messages, // The conversation, current turn included
  });

  return result?.blocked ?? false;
}
```

Need a lower-level primitive? `runGuardrails()` accepts any `GuardrailBundle`, so you can execute just the `pipeline.output` block or even the `guardrails` array itself.

```ts
import { openai } from '@ai-sdk/openai';
import { loadPipelineConfig, runGuardrails } from 'ai-sdk-guardrails/config';

const pipeline = await loadPipelineConfig('./guardrails_config.json');

if (pipeline.output) {
  await runGuardrails('model response text', pipeline.output, {
    llm: openai('gpt-4o-mini'),
  });
}
```

## 3. Wrap AI SDK models with wizard configs

Prefer the ergonomic `withGuardrails()` middleware? Convert the OpenAI schema into AI SDK's format with the provided mapper and keep stacking your own guardrails on top:

```ts
import { withGuardrails, sensitiveDataFilter } from 'ai-sdk-guardrails';
import {
  mapOpenAIConfigToGuardrails,
  loadPipelineConfig,
} from 'ai-sdk-guardrails/config';
import { openai } from '@ai-sdk/openai';

const openAIConfig = await loadPipelineConfig('./guardrails_config.json');
const guardrailsFromWizard = mapOpenAIConfigToGuardrails(openAIConfig, {
  llm: openai('gpt-4o-mini'), // Runs the LLM checks
});

const model = withGuardrails({
  model: openai('gpt-4o'),
  ...guardrailsFromWizard,
  outputGuardrails: [
    ...(guardrailsFromWizard.outputGuardrails ?? []),
    sensitiveDataFilter(), // Extend with AI SDK–specific guardrails
  ],
});
```

An unknown guardrail name or invalid config throws here, so a typo can't leave a check out. You also get the ability to mix in AI SDK Guardrails features such as:

- Streaming-aware guardrails, retries, and stop conditions
- Tool guardrails and MCP security layers
- Custom guardrails built with `defineInputGuardrail` / `defineOutputGuardrail`

## Tips

- **Context matters**: Guardrails like Prompt Injection Detection or Jailbreak checks need an `llm` inside the context so they can call an LLM. Pass your AI SDK model (e.g., `openai('gpt-4o-mini')`) when running stages.
- **File vs string**: `loadPipelineConfig()` detects file paths automatically. Passing a JSON string or object works the same way for configs stored in a database.
- **Validation**: `validatePipelineConfig()` lists every problem in an uploaded config: a wrong shape, unknown guardrails and invalid guardrail settings.
- **Partial execution**: You can run only the pre-flight stage for filtering before you invoke other guardrails, or run `pipeline.output` asynchronously after streaming completes.

`checkPlainText(text, bundle)` throws a `GuardrailsInputError` when a check blocks the text. Read `error.guardrailResults` for the full results.
