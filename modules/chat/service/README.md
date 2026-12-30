# modules/chat/service

`@devresponse/voice-chat` (W2-CHAT; design 21): the text chat an organization puts on its website and in messaging apps (Telegram so far). It answers from the same hours, services, FAQs and documents as the phone agent, instantly from Postgres or with a streamed AI answer that costs an AI credit. The panel visitors see is `modules/chat/widget`.

## What's here

| Path | What |
| --- | --- |
| `src/routes.ts` | The public chat (`/chat/v1`), `/v1/chat/...` and `/v1/ops/chat/...` |
| `src/answer.ts` | `answerEvents`: one message answered as AG-UI events |
| `src/instant.ts`, `src/words.ts`, `src/texts.ts` | The instant answers: what a question asks for, the words that matter in it, and the chat's own words in English and French |
| `src/prompt.ts` | What the model is given |
| `src/team.ts` | The team: a visitor's message or appointment request, replies, who answers, and the staff email (contracts Q276) |
| `src/channels.ts`, `src/channels/telegram.ts` | An organization's accounts in messaging apps, and the adapter of each app (contracts Q277) |
| `src/app-chats.ts` | What people write there: the webhook stores it, and the job `chat.app` answers it and sends what waits |
| `src/allowance.ts` | What bounds AI replies: the organization's credits (held, charged, given back), the platform's day, and an operator's monthly limit |
| `src/conversations.ts` | Sessions, conversations and messages |
| `src/widgets.ts` | Widgets, and what a visitor sees of one |
| `src/assets.ts` | The website widget's files (`modules/chat/widget`): the loader, the panel's page and its security policy |
| `src/limits.ts`, `src/human-check.ts` | Limits per address and conversation; the optional human check |
| `src/jobs.ts` | `chat.app`, `chat.staff_email`, and `chat.retention`, nightly at 04:07 UTC |
| `src/env.ts`, `src/runtime.ts` | The settings, all optional, and what is kept per process |
| `src/tables.ts`, `src/scope.ts` | The `chat.*` tables and the core tables chat reads; `scoped()` runs a query as the chat module |
| `src/events.ts` | The chat events written to `chat.outbox`: conversation started, updated (also when its channel moves to another widget) and deleted; message created and updated; hand-off requested, handled, and deleted with its conversation |
| `src/contacts.ts`, `src/consumers.ts` | A conversation's contact: found in `core.contact_identities` when it starts, kept up to date by the consumer `chat_contacts` on `core.contact.*`, and checked again by `chat_conversation_links` on the conversation's own events once its change committed; `chat_inbox_replies` sends the team's replies from the unified inbox |
| `src/handoffs.ts` | Hand-off requests in `chat.handoff_requests`: read, list and mark handled |
| `db/migrations/20261229000300_chat_baseline.sql` | The `chat` schema (in the repository's `db/migrations/`) |

## How a message is answered

1. The session token's hash finds the conversation. The message is stored, and the conversation is held for this answer, so it has one at a time.
   While the team answers the conversation, it goes no further: the run ends without an answer, and staff get an email if the message still waits 5 minutes later.
2. A greeting, thanks, or a wish to reach a person is answered at once, the last with the form for it (`offer`).
3. On an `ai` widget a reply is counted and its credit held, the hours, services and best passages are read, and the model is asked through `withFailover('llm.chat', …)`. Its words are passed on as they come.
4. If the credits, the day's limit or the operator's monthly limit is used up, or the model fails before its first word (the reply and its credit are then given back), the answer is an instant one: the hours, the list of services, or the passage that has at least half of the question's words. Otherwise the chat says it found nothing.
5. The answer is stored with its sources, model and tokens before the stream ends, and an AI reply is charged with it; one that broke off costs nothing. A visitor who leaves stops the model, and what was written is kept.

No transaction is open while an answer streams.

## In a messaging app

1. The app posts to `/hooks/chat/{routeToken}` with the connection's secret. The message, or the chat's own line about it, is stored in one transaction with the job; a repeat is known by the app's ID for it.
2. `chat.app` runs once at a time per conversation. It sends what waits, answers what nobody answered yet with the same `answerEvents`, and sends that, until nothing is left.
3. A failure is retried with growing delays. A refused key is noted on the connection (`failed_at`); a person who blocked the account ends the delivery; a rate limit waits as long as the app says.

To add an app: its kind in the contracts and the two `CHECK`s, an adapter in `src/channels/` that passes `chatChannelContract`, and its line in `src/runtime.ts`.

## Using the API from another client

Any AG-UI client can talk to it: `POST /chat/v1/sessions` with a widget's key gives a token and a conversation ID; `POST /chat/v1/messages` takes AG-UI's `RunAgentInput` with that ID as `threadId`, and streams AG-UI events. `test/public.test.ts` checks the request and every event against `@ag-ui/core`'s own schemas.

## Devices

`bun run devices` opens the website widget on every phone, tablet and window size of `test/devices/matrix.ts`, over this package's real pages and the test database. On each it presses the button, reads answers, types with an on-screen keyboard up, sends the form, turns the screen and closes the chat. It fails when something is cut off, covered, too small to touch, or makes the page scroll sideways.

It needs `DATABASE_URL`, the built widget (`bun run build` in modules/chat/widget) and Playwright's browsers (`bunx playwright install`). `--engine webkit`, `--only iPad` and `--shots <folder>` narrow it and keep screenshots; `--any` runs an engine on every device. `.github/workflows/devices.yml` runs it in Chromium, WebKit and Firefox on each pull request that touches the widget, and keeps the screenshots for 14 days.

Not covered: a real device. The keyboard is a stand-in that shrinks the visual viewport as phones do, and Playwright's WebKit is Safari's engine without Safari's own bars.

## Wiring

The server discovers the routes, jobs, migrations and settings. The package uses `knowledge` (W1-KNOW), `failover` (W1-FAIL), `events` (W1-EVT; the public `message.created` for a hand-off), `people` (W1-API) and `keys` (the key wrapper) through `domain(services, key)`. Every query runs inside `inModule(tx, 'chat')`; core is only read.
