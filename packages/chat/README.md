# packages/chat

`@devresponse/voice-chat` (W2-CHAT; design 21): the text chat an organization puts on its website. It answers from the same hours, services, FAQs and documents as the phone agent, instantly from Postgres or with a streamed AI answer within a monthly allowance. The panel visitors see is `packages/chat-widget`.

## What's here

| Path | What |
| --- | --- |
| `src/routes.ts` | The public chat (`/chat/v1`), `/v1/chat/...` and `/v1/ops/chat/...` |
| `src/answer.ts` | `answerEvents`: one message answered as AG-UI events |
| `src/instant.ts`, `src/words.ts`, `src/texts.ts` | The instant answers: what a question asks for, the words that matter in it, and the chat's own words in English and French |
| `src/prompt.ts` | What the model is given |
| `src/allowance.ts` | The free AI replies per month and per day: counted, given back, read and set |
| `src/conversations.ts` | Sessions, conversations and messages |
| `src/widgets.ts` | Widgets, and what a visitor sees of one |
| `src/assets.ts` | The website widget's files (`packages/chat-widget`): the loader, the panel's page and its security policy |
| `src/limits.ts`, `src/human-check.ts` | Limits per address and conversation; the optional human check |
| `src/jobs.ts` | `chat.retention`, nightly at 04:07 UTC |
| `src/env.ts`, `src/runtime.ts` | The settings, all optional, and what is kept per process |
| `migrations/` | The seven `chat_*` tables of design 21.5 |

## How a message is answered

1. The session token's hash finds the conversation. The message is stored, and the conversation is held for this answer, so it has one at a time.
2. A greeting or thanks is answered at once.
3. On an `ai` widget a reply is counted, the hours, services and best passages are read, and the model is asked through `withFailover('llm.chat', …)`. Its words are passed on as they come.
4. If the allowance or the day's limit is used up, or the model fails before its first word (the reply is then given back), the answer is an instant one: the hours, the list of services, or the passage that has at least half of the question's words. Otherwise the chat says it found nothing.
5. The answer is stored with its sources, model and tokens before the stream ends. A visitor who leaves stops the model, and what was written is kept.

No transaction is open while an answer streams.

## Using the API from another client

Any AG-UI client can talk to it: `POST /chat/v1/sessions` with a widget's key gives a token and a conversation ID; `POST /chat/v1/messages` takes AG-UI's `RunAgentInput` with that ID as `threadId`, and streams AG-UI events. `test/public.test.ts` checks the request and every event against `@ag-ui/core`'s own schemas.

## Wiring

The server discovers the routes, jobs, migrations and settings. The package reads `knowledge` (W1-KNOW) and `failover` (W1-FAIL) through `domain(services, key)`.
