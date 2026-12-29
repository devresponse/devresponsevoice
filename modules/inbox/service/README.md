# modules/inbox/service

`@devresponse/voice-inbox-service` (W2-INBOX; db/README.md "The inbox"): one Gmail-style inbox across
every channel. A conversation is one person's (one contact's, or before core knows them, one number's,
address's or chat visitor's); its items are their calls, voicemails, messages taken on calls, chats,
chat hand-offs, texts and emails, with the team's notes. The inbox is a read model: it is built only
from the events of calls, chat, sms, email and core, applied by its consumers, so it is eventually
consistent with them, and it never writes another module's tables. What the team asks of a channel
(a reply, closing what waits) goes out as an inbox event that the channel's consumer applies.

## What's here

- `src/consumers.ts`: the projection, one consumer per source module (`inbox_calls`, `inbox_chat`,
  `inbox_sms`, `inbox_email`, `inbox_contacts`), each run by the relay as the inbox module in the
  event's organization (inbox.consumed_events). `src/sources/*` read each module's events into items;
  `src/projection.ts` applies them (`inbox.upsert_item`: an item changes only for a newer
  `source_version`, so an event applied twice or late changes nothing) and links threads to contacts
  (`inbox.link_contact`). `src/contacts.ts` applies core's contact events. Every event is counted in
  `inbox.projection_state`.
- `src/conversations.ts`, `src/labels.ts`, `src/views.ts`, `src/routes.ts`: the `/v1/inbox` routes
  (catalog `packages/api-kit/src/catalog/v1/inbox.ts`, route group `inbox`: reads need
  `voice.calls.read`, changes `voice.calls.manage`).
  A conversation's `person_name` is its contact's name (read from core), else the name the person gave
  on their latest item; `GET /v1/inbox/teammates` is the kit's list of members who may read calls
  (`PeopleDirectory`, cached 10 minutes); a note comes back whole in its item's `note_text`.
- `src/events.ts`: the inbox's events.
- `src/jobs.ts`, `src/unsnooze.ts`, `src/rebuild.ts`: `inbox.unsnooze` (every minute),
  `inbox.partitions` (daily), `inbox.rebuild` (on demand).

### Conversation rules

- One open or snoozed conversation per contact, else per identity key (`phone:+1…`, `email:…`,
  `telegram:…`, `whatsapp:…`, `chat:<chat conversation>`); a call or thread with neither is its own.
- A new incoming item in a thread whose conversation is done (or trash) starts a new conversation;
  an update of an item already shown, or an outgoing message, stays where it is.
- `needs_action`: an item asks for it (an unhandled safety-net voicemail, a message taken on a call, a
  chat visitor's request for the team), or the latest message in a messaging channel (chat, Telegram,
  WhatsApp, SMS, email) is the other party's. Recomputed from the items (`inbox.refresh_conversation`),
  so the same in any arrival order. The preview is the latest message's, never a note's.
- A contact linked later (core.contact.created/updated) moves the thread into the contact's open
  conversation, or makes its conversation the contact's; a merged contact's conversations merge into
  the survivor's; a deleted contact's conversation goes back to its number or address.
- A new incoming message wakes a snoozed conversation (inbox.conversation.updated.v1).
- A deleted source takes its items with it: a deleted call, chat conversation or thread its thread's
  items, a deleted chat hand-off (`chat.handoff.deleted.v1`, with its conversation or by the messages
  retention purge) its own item; the conversation is recomputed from what is left.
- Reopening a conversation folds the person's other open conversation into it.

### Events

| Event | When | Who applies it |
| --- | --- | --- |
| `inbox.conversation.updated.v1` | status, snooze, assignee or subject changed (a person, unsnooze, a new message) | nobody yet (webhooks may) |
| `inbox.conversation.closed.v1` | marked done; `requests` lists the waiting voicemails, messages and chat requests | calls/messages `calls_inbox_closed` marks them handled |
| `inbox.reply.requested.v1` | POST …/replies (shape fixed in the channels brief) | chat `chat_inbox_replies`; sms and email modules |
| `inbox.note.created.v1` | POST …/notes | nobody yet |

A channel that can't send a reply emits `<module>.reply.failed.v1 { reply_id, conversation_id, code,
message }`; the inbox shows it as a failed activity in the conversation.

### Other modules' tables

One nested read (`src/sources/calls.ts` `readCallsRecord`): calls' public events carry no caller
number, so the inbox reads the call, voicemail or message row by ID as the calls module
(`inModule(tx, 'calls', …)`). A richer internal calls event would remove it.

## Wiring

None: apps/server finds `src/routes.ts`, `src/jobs.ts` and `src/consumers.ts`.

## Tests

`bun test modules/inbox/service` (needs `DATABASE_URL`, packages/db/README.md "Testing"):
`test/consumers.test.ts` (every source, repeats, order, deletion, contacts, done, snooze, failed
replies, organizations), `test/routes.test.ts` (every route and scope, another organization),
`test/jobs.test.ts`.
