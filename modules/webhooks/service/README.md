# modules/webhooks/service

`@devresponse/voice-events` (W1-EVT, design 8, 10.5, 10.9; card 20.5): every event Voice emits, the live events streams, and outgoing webhooks. Decisions the design left open are in [QUESTIONS.md](QUESTIONS.md).

| Path | What |
| --- | --- |
| `src/sink.ts` | `createEventSink()`: `emit(tx, event)`, the contracts' `EventSink`, for an organization's transaction and for the platform's. Writes the `events` row, queues the webhook deliveries, and sends one wake-up per transaction |
| `src/reader.ts` | The safe-horizon reader: committed rows below the oldest running transaction, in `(xid, id)` order (QUESTIONS.md Q1) |
| `src/hub.ts` | `EventHub`: one per edge copy; every open stream's cursor, one read per poll, fan-out, wake-ups |
| `src/stream.ts` | One server-sent events response: events, heartbeats, the end at token expiry |
| `src/webhooks.ts` | Webhook endpoints and their delivery logs, for an organization (`withOrg`) or the operator (`withPlatform`) |
| `src/operator.ts` | The operator's own endpoints (QUESTIONS.md Q5) |
| `src/delivery.ts` | The dispatcher's lease and one delivery attempt, with the backoff |
| `src/secrets.ts`, `src/signing.ts` | The signing secret, sealed with api-kit's `sealRowSecret` (Q3), and Standard Webhooks signatures |
| `src/url-guard.ts` | Where a webhook may point (Q7) |
| `src/routes.ts` | `GET /v1/events/stream`, `GET /v1/ops/events/stream` and the seven `/v1/webhooks` routes |
| `src/jobs.ts` | `events.webhook_dispatch` (every 5 s), `events.webhook_deliver`, `events.purge` (every 10 minutes) |
| `db/migrations/20261229001000_webhooks_baseline.sql` | The webhooks module's tables: `webhooks.events` (the public log), `webhooks.endpoints` and `webhooks.deliveries` |

## Emitting

Domain services take an `EventSink<OrgTransaction>` and pass the transaction `withOrg` gave them; the event commits or rolls back with their change. Operator events (`vendor.*`, `job.dead`) are emitted in `withPlatform`'s transaction.

```ts
await withOrg(db, orgId, async (tx) => {
  // … the change …
  await events.emit(tx, { type: 'message.created', data: { message_id, call_id, urgent, callback_task_id } });
});
```

`emit` refuses data the catalog refuses, an organization's event outside its transaction and an operator event inside one, and resolves to the event's ID. It passes the contracts' `eventSinkContract` against Postgres on Bun and Node 24.

## Wiring (apps/server)

Routes read `services(c)` and jobs `jobServices(job)` (api-kit README, "Services"). This package uses `db`, `now`, `logger` and W1-CRED's key wrapper, `domain(s, 'keys')`; until that is wired, the webhook routes and the delivery job fail with `ServiceNotWiredError` (a logged 500, and a retried attempt). The streams need no key wrapper.

The two sinks, for the `DomainServices` keys:

```ts
import { createOrgEventSink, createPlatformEventSink, stopEventHub } from '@devresponse/voice-events';

domains.events = createOrgEventSink();            // EventSink<OrgTransaction>: emit(tx, event) in withOrg
domains.platformEvents = createPlatformEventSink(); // EventSink<PlatformTransaction>: emit(tx, event) in withPlatform
// on the edge's shutdown: stopEventHub(services)
```

Each factory takes one optional argument, `{ notify?(trx) }`, which replaces the `pg_notify('events', '')` sent once per transaction (tests count it). The server passes nothing. Both roles wire both sinks; the runner also uses `platformEvents` for `job.dead`.

- **Edge:** serves the streams and `/v1/webhooks` (discovered from `src/routes.ts`). The stream hub is made on the first stream request, one per `Services`, so the runner never has one. Without a database the hub logs and keeps retrying; `/healthz` still answers.
- **Runner:** works the jobs (discovered from `src/jobs.ts`); it needs the key wrapper to sign deliveries.
- **Wake-ups:** the hub listens on channel `events` through `services.notifications` while streams are open, and reads at once on each notification and after each reconnect. It also polls once a second, so it keeps working while LISTEN is down.
- `overrideEvents(services, { hub, lookup, fetch })` is how tests hand in a hub, a host lookup and a fetch.

## Streams

`GET /v1/events/stream` sends an organization's own events that its token may read (`streamEventRouteGroup`, contracts Q45), and `GET /v1/ops/events/stream` the operator stream (contracts Q30). Each event is `id`, `event` and `data` (the envelope as JSON); a `: heartbeat` comment every 15 seconds; the stream ends when the token expires. `Last-Event-ID` resumes, up to 24 hours back.

## Metrics

`voice.events.stream_lag` (13.4 "Events stream lag: p95 under 2 s"): for each live event written to an open stream, the time from the event's `at` to the write, with `stream` set to `org` or `ops`. It includes the wait for the safe horizon. Events replayed after a reconnect aren't counted (QUESTIONS.md Q16).

## Webhooks

Each endpoint has a Standard Webhooks secret, shown once at creation and kept encrypted. Every delivery is the event's envelope as the body, with `webhook-id` (the event ID, as on the stream), `webhook-timestamp` and `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `id.timestamp.body`). Receivers verify like this (or with any Standard Webhooks library):

```ts
import { verifyWebhook } from '@devresponse/voice-events';
verifyWebhook(secret, headers['webhook-id'], Number(headers['webhook-timestamp']), rawBody, headers['webhook-signature']);
```

Retries back off from 30 seconds to 6 hours for 72 hours (QUESTIONS.md Q9). A delivery can arrive after a later one: receivers ignore an event older than the last they applied to the same object, or re-read it (10.5).

## Testing

`bun test modules/webhooks/service` and `node toolchain/testing/src/run-node.ts modules/webhooks/service`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). The tests use the contracts' fakes only: `FakeKeyWrapper`, a recording `fetch` and a fixed host lookup; nothing goes to the network.
