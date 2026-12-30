# Runbook: text chat

## An organization's AI replies stop

Each AI reply costs an AI credit, from the balance that calls and texts use too. With none left, visitors get instant answers and the form for the team. `GET /v1/chat/usage` shows how many replies the month still pays for; the runbook of `modules/billing/service` says how to read and raise the credits.

An operator with `voice.ops.manage` and `voice.billing.manage` can also set a monthly limit for one organization, whatever its credits: `PUT /v1/ops/chat/orgs/{id}` with `{ "monthly_ai_replies": 1000 }`, or `null` for none. It applies from the next reply. The setting `monthly_ai_replies` of `/v1/ops/chat/settings` limits nothing any more.

## The AI bill rises, or the chat is abused

1. Lower the platform's daily limit: `PATCH /v1/ops/chat/settings` with `{ "daily_ai_replies": 0 }` turns AI answers off everywhere at once; instant answers go on. `GET` shows today's count.
2. Find who: `select org_id, ai_replies from chat.usage where month = '2027-01' order by ai_replies desc limit 20;` as `voice_chat_platform`.
3. For one organization, set its monthly limit to 0.
4. Turn on the human check (below).

The daily count is per UTC day and starts at 2,000 (QUESTIONS.md Q3).

## Turn on the human check

It works with any service that has the common `siteverify` request. Set all five on every role that serves the chat, and restart it. For Cloudflare Turnstile:

| Variable | Value |
| --- | --- |
| `CHAT_HUMAN_CHECK_URL` | `https://challenges.cloudflare.com/turnstile/v0/siteverify` |
| `CHAT_HUMAN_CHECK_SCRIPT_URL` | `https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit` |
| `CHAT_HUMAN_CHECK_OBJECT` | `turnstile` |
| `CHAT_HUMAN_CHECK_SITE_KEY`, `CHAT_HUMAN_CHECK_SECRET` | The widget's two keys from Turnstile's dashboard, made for the chat's own domain |

With only some of them set, the chat answers 500 and the log says so. While the service can't be reached, no new chat starts (503); chats under way go on.

## Answers are instant where AI answers are expected

- The month or the day is used up: `GET /v1/ops/chat/orgs/{id}` and `GET /v1/ops/chat/settings`.
- The model fails: the log line `chat: no AI answer, so an instant one` gives the `kind`. `auth` means the OpenAI key (`OPENAI_API_KEY`, or the organization's own). The dependency is `llm.chat`; switching it is as for any other.
- The widget's `answer_level` is `instant`.

## Visitors are told to wait

Limits are kept per address. If every visitor seems to share one, the proxy's header isn't the one in `CHAT_CLIENT_IP_HEADER` (default `x-real-ip`).

## A chat isn't shown

`GET /chat/v1/widgets/{key}` answers 404 for a key that is unknown, off or deleted, and for an organization that is suspended.

## Staff got no email about a chat visitor

Each request for the team, and each visitor's message that waits 5 minutes for it, has a job `chat.staff_email` (`/v1/ops/jobs`). Its log line `chat staff email` gives the outcome: `sent`, `answered` (the team answered or handed the chat back first), `no_recipients` (nobody may read calls in the kit), or `gone` (the conversation was erased). `GET /v1/chat/conversations?waiting=true` lists the visitors who wait.

## The assistant stays silent in a chat

The team answers it: `answering` is `staff`. `PATCH /v1/chat/conversations/{id}` with `{ "answering": "agent" }` hands it back; it also goes back by itself 24 hours after the team last wrote.

## Find what the knowledge base lacks

`GET /v1/chat/conversations?unanswered=true` lists the chats with a question nothing was found for, and `?unhelpful=true` those with an answer the visitor marked as not helpful.

## Someone asks for their chat to be erased

`DELETE /v1/chat/conversations/{id}` deletes it at once, with its messages and what the visitor left for the team. Otherwise `chat.retention` deletes a conversation 90 days after its last message.

## Put the chat on a website

Create a widget (`POST /v1/chat/widgets`) with the site's origins in `websites`, then add to the site's pages:

```html
<script async src="https://VOICE_ORIGIN/chat/v1/loader.js" data-widget="wk_…"></script>
```

`data-language="fr"` chooses a language, and `data-side="left"` the other corner. `https://VOICE_ORIGIN/chat/v1/frame/wk_…` is the same chat as a page of its own, for a link.

- No button: the browser's console says why, such as a site that isn't in `websites`, or a chat that is off. Also check that `loader.js` answers: 503 means the widget isn't built (`bun run build` in modules/chat/widget; the image's build runs it).
- The button shows but the panel stays blank: the site was taken off `websites` in the last minute, or the page is itself in another site's frame (the console names `frame-ancestors`).
- A site with a Content-Security-Policy needs our origin in `script-src`, `connect-src` and `frame-src`.

## Connect a Telegram bot

The server needs `VOICE_PUBLIC_ORIGIN` with an https address Telegram can reach. The organization needs a widget; the bot answers as that widget does.

1. In Telegram, write `/newbot` to @BotFather, and choose a name and a username. It gives the bot's token. The token is a password: put it only in the request below.
2. `POST /v1/chat/channels` with `{ "kind": "telegram", "widget_id": "chw_…", "key": "<the token>" }`, with `voice.credentials.manage`. The answer has the bot's link (`url`) to share.
3. Optional, with @BotFather: `/setdescription` for what people read before they start, `/setcommands` with `team - Reach our team`, and `/setuserpic`.
4. Try it: open the link, press Start, ask for the opening hours, then write "team". The conversation is in `GET /v1/chat/conversations` with `channel: telegram`, and a reply to it arrives in Telegram.

A bot that another program already reads stops sending its messages there: use a new bot.

## A messaging app gets no answers

`GET /v1/chat/channels` first.

- **`failed_at` has a time:** the app refuses the key, for example after `/revoke`. `PATCH /v1/chat/channels/{id}` with the bot's new `key`.
- **Nothing arrives:** no log line `chat app message` when somebody writes. `PATCH` with the same key again points the app here anew. A `401` on `/hooks/chat/…` in the access log is a request without the secret; a `404` an old address.
- **`outcome` is `too_many`:** one person wrote more than 10 messages in a minute.
- **Messages arrive but no answer goes out:** the jobs `chat.app` (`/v1/ops/jobs`), which run on the runner. The log line `chat: a messaging app did not take a message` gives the `kind`.
- **A message has `delivery: failed`:** the person blocked the bot, the key was refused, or the app was down for 24 hours.
- The widget is off, or the team answers the conversation ("The assistant stays silent in a chat").

## Connect a site with many businesses

For a site such as allopages.com, where each business has a page. Each business is one organization in the kit, which owns its people, its status and its API keys; Voice learns of it from the kit.

1. **Create its widget once.** From the site's server, never a page: `POST /v1/chat/widgets` with a kit token of the organization, or a token of the operator's with `DR-Act-As: <org id>`, and an `Idempotency-Key` made from the business's ID. Put the site's origins in `websites` (`https://www.allopages.com`). Keep the answer's `key` with the business. It is public: it only opens that business's chat.
2. **Give it something to answer with.** `PUT /v1/hours`, `POST /v1/services`, `POST /v1/faqs` and documents (`/v1/knowledge/documents`), the same facts the phone agent uses.
3. **Show the chat.** The script tag above on the business's page, with its key. Or draw your own panel over `/chat/v1` (README, "Using the API from another client"); it speaks AG-UI, and any site may call it.
4. **Its credits.** AI replies use the business's AI credits: 300 a month on Free. Past them, the chat still answers from the business's facts, without a model.

The operator's token stays on the site's server. A page that calls `/v1` itself needs its origin in `API_BROWSER_ORIGINS` and a kit token of the signed-in person.
