# packages/adapters/llm-openai

`@devresponse/voice-adapter-llm-openai` (W1-SUPA; design 7.1, 7.5): OpenAI, the live model of LLM jobs such as call summaries and translations, as the contracts' `TextModel`, over the Responses API, registered under the ID `openai` with `vendor: 'openai'`. Not the voice engine.

| Path | What |
| --- | --- |
| `src/index.ts` | The text model, `createOpenAiTextModel` and `openAiTextModelFactory` |
| `src/chat.ts` | The chat model (`llm.chat`; design 21.1): `OpenAiChatModel` and `openAiChatModelFactory` |
| `src/account.ts` | Whose key a request carries, and how OpenAI says an account can't be used, for both models |
| `src/stream.ts` | A streamed answer over server-sent events, with its time limits. The same file is in `llm-anthropic` |
| `src/http.ts` | JSON requests with a time limit, and failures. The same file is in each W1-SUPA adapter (QUESTIONS.md Q1) |
| `src/env.ts`, `src/model.ts` | `OPENAI_TEXT_MODEL` and `OPENAI_TEXT_REASONING_EFFORT`, and the default model |
| `test/fake-openai.ts` | An HTTP-level fake of the Responses API, built from its API reference |
| `test/openai.test.ts` | `textModelContract` against the fake with every feature, the automatic failover, and the adapter's own tests |
| `test/sandbox.ts` | The suite against the real API, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

- Whose key (7.5; contracts Q4, Q17): it reads no key from the environment. Bound to `{ orgId }` it asks `credentialFor(orgId, 'openai')` at every request, bound to `{ credential }` it uses exactly that one, and unbound it uses the operator's default, `byId('env:openai')`. Every request, `check` included, carries the credential's key (`Authorization`) and its project (`OpenAI-Project`).
- `complete` sends `instructions` (the system prompt), the prompt as the user message, `max_output_tokens`, `temperature`, `reasoning.effort` and `store: false`, and aborts at `timeoutMs` as `timeout`. `format: 'json'` maps to `text.format: json_object` (QUESTIONS.md Q4). It returns the text of the answer's message items as it is.
- A model that refuses `temperature` gets the request again without it, and never again (QUESTIONS.md Q3).
- `check` is `GET /v1/models/{model}`: it asks the model nothing (13.4).
- Failures are `VendorError`s: `insufficient_quota`, `billing_hard_limit_reached`, `billing_not_active`, `access_terminated` and a 429 that speaks of the quota are `quota` whatever the status; a plain 429 `rate_limited`; 401 and 403 `auth`; 5xx and network errors `unavailable` (Q6, Q194).
- It logs each completion's purpose, model, who paid (`org` or `default`) and token counts, for costs; never the prompt or the reply.

## The chat model

`OpenAiChatModel` answers text chats (design 21) by the same keys and the same failures. It sends the instructions and the conversation with `stream: true` and `store: false`; `open` resolves at the first text. `OPENAI_CHAT_MODEL` (default `gpt-6.2-sol`) and `OPENAI_CHAT_REASONING_EFFORT` (default `low`, QUESTIONS.md Q8) set it. `test/chat.test.ts` runs `chatModelContract`.

## Settings

`OPENAI_TEXT_MODEL` (default `gpt-6-luna`, QUESTIONS.md Q2) and `OPENAI_TEXT_REASONING_EFFORT` (default `none`), for the edge and the runner. Both optional. The keys are W1-CRED's: `OPENAI_API_KEY` and `OPENAI_PROJECT_ID` make the operator's default credential.

## Wiring

The integrator registers the factory in `apps/server` (packages/jobs README, "The adapter lookup"), with the process's CredentialResolver:

```ts
import { openAiTextModelFactory } from '@devresponse/voice-adapter-llm-openai';

const adapters = {
  'llm.jobs': { openai: openAiTextModelFactory({ credentials: domain(services, 'credentials'), logger }) /* , anthropic */ },
};
```

## Testing

`bun test packages/adapters/llm-openai` and `node toolchain/testing/src/run-node.ts packages/adapters/llm-openai`. No key or network is needed: the model sends every request to `test/fake-openai.ts` through its `fetch` option, and `FakeCredentialResolver` stands in for W1-CRED's. Every feature of the suite runs; none is skipped. The failover tests register the adapter and the contracts' `FakeTextModel` (as `anthropic`) in a `FakeAdapterLookup` and send jobs through `FakeFailover`.

## Running the suite on a sandbox

Until the protected GitHub environment exists (AGENTS.md, "Where keys live"), the operator runs the suite against the real API from a shell that holds a test project's key:

```sh
OPENAI_API_KEY=... OPENAI_PROJECT_ID=proj_... bun test ./packages/adapters/llm-openai/test/sandbox.ts
```

A live account can't fail on demand, script the model's answer or show its requests, so `failures`, `scripted-replies` and `vendor-requests` are skipped there. It makes about 20 short completions.
