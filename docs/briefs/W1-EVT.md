# W1-EVT: Events and webhooks

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-EVT "Events and webhooks" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-evt-events, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-EVT reads" in docs/briefs/W1-EVT.md; and
design sections 8 (the `events` row), 10.5 and 10.9 (the live events stream) in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: modules/webhooks/service/. Write nowhere else. Need a contract change? Open a contract change request.
Build: emit(tx, event); the safe-horizon reader; one wake-up NOTIFY per transaction plus 1-second
polling; GET /v1/events/stream and the ops stream; outgoing webhooks with Standard Webhooks
signatures, 72-hour retries and a payload copy per delivery. emit is the contracts' EventSink and
passes eventSinkContract on Bun and Node 24. The /v1/webhooks routes are yours too (the notes in
docs/briefs/W1-EVT.md say why).
Done when: the out-of-order commit test passes; one organization never sees another's events;
replay from Last-Event-ID works, plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in modules/webhooks/service/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W1-EVT reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines, and most of it is other interfaces' fakes and suites.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite is run ("Contract suites") |
| `src/events.ts` | `EVENT_CATALOG` (each event's audience, payload and whether it goes on the stream, the operator stream or webhooks), `EventEnvelope`, `STANDARD_WEBHOOK_HEADERS`, `compareEventIds` and `EventSink`, the interface `emit` implements |
| `eventSinkContract` in `src/suites/events.ts`, with `src/suites/instance.ts` | The suite `emit` passes on Bun and Node 24, and the driver it needs (`inTransaction`, `inOperatorTransaction`, `readEvents`) |
| `src/fakes/events.ts` and `test/events.test.ts` | `FakeEventSink`, which other packages use in place of yours, and how the suite is run against it |
| `EVENT_DELIVERY` in `src/constants.ts` | Retention (24 hours), the 1-second poll, the 15-second heartbeat and the 72-hour retry window. Use the constants, never the numbers |
| `streamEventRouteGroup`, `isRequestAllowed` and the `webhooks` group in `src/permissions.ts` | Which events a token may see on the organization stream (Q45), and the keys and act-as rule of the webhook routes |
| `src/vendors/key-wrapper.ts` and `src/fakes/key-wrapper.ts` | How to keep each endpoint's signing secret encrypted (notes below) |
| `QUESTIONS.md` entries Q27 to Q32, Q40, Q41, Q45 and Q242 | The readings behind the catalog: what the operator stream carries, where operator webhooks go, which events are stream-only or webhook-only, how `emit` and its IDs behave, who may open a stream, and that webhooks are read-only under `DR-Act-As` |

## Notes for this repository as it is today

- `modules/webhooks/service/` doesn't exist yet. Its name, kind and allowed imports are in `workspace-layout.json`: `@devresponse/voice-events`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API.
- Read the READMEs of `packages/core`, `packages/db`, `packages/api-kit` and `packages/jobs`, not their sources. Every query runs inside `withOrg` or `withPlatform`; a pooled connection starts with no privilege at all.
- **Tables.** `events` is F2's (`packages/db/SCHEMA.md`, "events"; migration `20261208220100_db_shared_tables.sql`): `xid` defaults to the writing transaction's `pg_current_xact_id()`, `org_id` is null for operator events, organizations may only read and insert, and the platform may delete (the 24-hour purge is yours, as a job). `webhook_endpoints` and `webhook_deliveries` are yours: SCHEMA.md lists their columns, and your own migrations create them with `voice_org_table(...)`, which forces row-level security and keeps a null `org_id` (the operator's endpoints) out of every organization's reach. CI refuses a migration that sorts before or with the latest one on `main` (AGENTS.md rule 5).
- **emit.** Domain services take an `EventSink<OrgTransaction>` and pass the transaction `withOrg` gives them. Operator events (`vendor.*`, `job.dead`, `credential.invalid`) are emitted in `withPlatform`'s `PlatformTransaction` (`packages/db`): F5's `startJobs` already takes `events: EventSink<PlatformTransaction>` for `job.dead`. The runner role doesn't start jobs until your sink exists; the integrator wires it into `apps/server` after your merge (STATUS.md, F5's row). Your pull request says what the edge and the runner must call.
- **The streams.** Use the catalog's own route objects (`streamEvents`, `streamOpsEvents`) with `createRouter` from the API kit, in `src/routes.ts`. `LISTEN` needs one direct connection per edge copy, outside the pool and never through a transaction-mode pooler (10.9 "Wake-up"); the first read of each poll takes every open stream's rows in one query. The stream closes when the token expires (10.9 "Auth"). Note that `bun run smoke` starts the edge against a database without migrations (STATUS.md, F5's row): an edge that can't `LISTEN` must still start and answer `/healthz`, and keep retrying.
- **Why the `/v1/webhooks` routes are yours.** The catalog declares seven: `listWebhooks`, `createWebhook`, `getWebhook`, `patchWebhook`, `deleteWebhook`, `listWebhookDeliveries` and `replayWebhookDelivery` (`packages/api-kit/src/catalog/v1/calls.ts`). Your card lists the delivery side only, and no other card names these routes, but you own the two tables they read and write, so the integrator assigns them to you (`docs/briefs/QUESTIONS.md` Q6). Under `DR-Act-As` they are read-only; the API kit enforces that from the contracts.
- **Signing secrets.** A Standard Webhooks secret is shown once, when the endpoint is created, and kept encrypted in `secret_ciphertext`. Encrypt it as an envelope: a fresh data key per row, wrapped by the contracts' `KeyWrapper` with the row's ID in its context, and the envelope (key ID, wrapped key, nonce, ciphertext) in the column. W1-CRED builds the real `KeyWrapper`; use `FakeKeyWrapper` in tests, and take the wrapper as a parameter, which `apps/server` passes in. Record the envelope's format in your `QUESTIONS.md`.
- **Where a webhook may point.** The design doesn't say. Take the conservative reading and record it: `https` only, and refuse a URL whose host is or resolves to a loopback, private, link-local or otherwise internal address, both when the endpoint is saved and before each delivery, since a name can resolve differently later. Delivery follows no redirect and has a time limit.
- **Operator webhooks.** 10.4 has no route for the operator's own endpoints (contracts Q31: "which W1-EVT registers as it chooses"). Choose the conservative way, such as rows with a null `org_id` written only by a platform function or configuration, and record it.
- **Delivery.** A job in `src/jobs.ts` (`defineJob` from `packages/jobs`, whose README shows schedules, `job.send` and singleton keys) delivers each `webhook_deliveries` row with its own payload copy, retries with backoff until `EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS` has passed, and then marks it failed. The `webhook-id` is the event's ID, the same one the stream sends (10.5). Job data carries IDs only.
- **Tests on both runtimes.** Run them against Postgres 18 (packages/db README, "Testing"). The out-of-order commit test holds an earlier transaction open while a later one commits and shows that neither the stream nor `Last-Event-ID` replay skips the earlier event. The isolation test opens two organizations' streams and shows that neither sees the other's events, and that an operator event reaches only the ops stream.
