# packages/adapters/llm-anthropic

`@devresponse/voice-adapter-llm-anthropic` (W1-SUPA; design 7.1): Anthropic, the fallback model of LLM jobs such as call summaries and translations, as the contracts' `TextModel`, over the Messages API, registered under the ID `anthropic`. Its `vendor` is `null`: it runs on the platform's key and ignores any binding (contracts Q17). Not the voice engine.

| Path | What |
| --- | --- |
| `src/index.ts` | The text model and `createAnthropicTextModel` |
| `src/chat.ts` | The chat model (`llm.chat`; design 21.1): `createAnthropicChatModel`, on `ANTHROPIC_CHAT_MODEL` (default `claude-haiku-5-5`) |
| `src/account.ts` | The API version, and how Anthropic says an account can't be used, for both models |
| `src/stream.ts` | A streamed answer over server-sent events, with its time limits. The same file is in `llm-openai` |
| `src/http.ts` | JSON requests with a time limit, and failures. The same file is in each W1-SUPA adapter (QUESTIONS.md Q1) |
| `src/env.ts`, `src/model.ts` | `ANTHROPIC_API_KEY` and `ANTHROPIC_TEXT_MODEL`, and the default model |
| `test/fake-anthropic.ts` | An HTTP-level fake of the Messages API, built from its API reference |
| `test/anthropic.test.ts` | `textModelContract` against the fake with every feature, the automatic failover, and the adapter's own tests |
| `test/sandbox.ts` | The suite against the real API, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

- `complete` sends `POST /v1/messages` with `anthropic-version: 2023-06-01`: the system prompt as a text block, the prompt as the user message, `max_tokens` and `temperature`, and aborts at `timeoutMs` as `timeout`. `format: 'json'` adds a system block asking for one JSON object (QUESTIONS.md Q4). It returns the answer's text blocks as they are.
- A model that refuses `temperature` gets the request again without it, and never again (QUESTIONS.md Q6).
- `check` is `GET /v1/models/{model}`: it asks the model nothing (13.4).
- Failures are `VendorError`s: a spent credit balance or `billing_error` is `quota` whatever the status, a plain 429 `rate_limited`, 401 and 403 `auth`, 529 and other 5xx and network errors `unavailable` (Q6, Q194; QUESTIONS.md Q5).
- It logs each completion's purpose, model and token counts, for costs; never the prompt or the reply.

## Settings

`ANTHROPIC_API_KEY` and `ANTHROPIC_TEXT_MODEL` (default `claude-haiku-5-5`, QUESTIONS.md Q3), for the edge and the runner, never the parser. Both optional, so every role starts without them (`bun run smoke`); until the key is set, every call fails as `auth`, naming it (QUESTIONS.md Q2).

## Wiring

The integrator registers it in `apps/server` (packages/jobs README, "The adapter lookup"):

```ts
import { createAnthropicTextModel } from '@devresponse/voice-adapter-llm-anthropic';

const anthropic = createAnthropicTextModel(); // reads ANTHROPIC_API_KEY and ANTHROPIC_TEXT_MODEL once
const adapters = { 'llm.jobs': { anthropic: () => anthropic /* , openai */ } };
```

## Testing

`bun test packages/adapters/llm-anthropic` and `node toolchain/testing/src/run-node.ts packages/adapters/llm-anthropic`. No key or network is needed: the model sends every request to `test/fake-anthropic.ts` through its `fetch` option; the fake checks the key on every request. Every feature of the suite runs; none is skipped. The failover tests register the adapter and the contracts' `FakeTextModel` (as `openai`) in a `FakeAdapterLookup` and send jobs through `FakeFailover`.

## Running the suite on a sandbox

Until the protected GitHub environment exists (AGENTS.md, "Where keys live"), the operator runs the suite against the real API from a shell that holds a test key:

```sh
ANTHROPIC_API_KEY=... bun test ./packages/adapters/llm-anthropic/test/sandbox.ts
```

A live account can't fail on demand, script the model's answer or show its requests, so `failures`, `scripted-replies` and `vendor-requests` are skipped there. It makes about 20 short completions.
