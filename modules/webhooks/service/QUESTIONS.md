# modules/webhooks/service: questions

What the design (8, 10.5, 10.9) and the brief left open, with the reading W1-EVT took (AGENTS.md rule 9). Each is the most conservative reading found; the integrator or Yuri may change any of them.

### Q1. In what order does the stream send events, and what does "below the cursor" mean?

**Design.** 10.9 "Ordering": readers take only events of transactions older than the oldest one still running (`pg_snapshot_xmin(pg_current_snapshot())`), "so nothing below the cursor can still appear". "Reconnect": each `id` "is only ever sent once everything below it is committed".

**Reading.** The xid horizon alone doesn't make an ID cursor safe: a transaction can take its xid early and write its event late, so a lower ID can come from a higher xid. Transaction A (xid 100) writes event 5 and commits while B (xid 101), which wrote event 4, is still open: the horizon is 101, event 5 is read, an ID cursor moves to 5, and event 4 is skipped for good when B commits. So the reader walks rows in `(xid, id)` order with a cursor of that pair: every transaction still running or yet to start has an xid at or above the horizon, so nothing can appear behind the cursor. The stream may therefore send a higher ID before a lower one; 10.5 already tells receivers to expect that. A test reproduces the case above (`test/stream.test.ts`). Each stream keeps its own cursor in memory; the client's `Last-Event-ID` is turned back into one (Q2).

**Decided** (Yuri, 9 December 2026): the stream may send a higher ID before a lower one, and clients drop an ID they already have. Design 10.9 "Ordering" and "Reconnect" say so, and the Voice UI keeps the IDs it has seen.

### Q2. How does Last-Event-ID resume?

**Reading.** The stream looks the ID up in its own scope (as the organization for `/v1/events/stream`) and resumes from that row's `(xid, id)`. When the row is gone (older than 24 hours) or isn't the organization's, it resends every kept row with a higher ID that the stream may see. Another organization's ID therefore reveals nothing.

### Q3. How is a webhook's signing secret kept?

**Reading.** The secret is Standard Webhooks' form, `whsec_` and 32 random bytes in base64, shown once in the `201` of `POST /v1/webhooks`. `webhook_endpoints.secret_ciphertext` holds an envelope: a fresh 256-bit data key per row encrypts the secret with AES-256-GCM, with `webhook_endpoints:<id>` as additional data, and the contracts' `KeyWrapper` wraps the data key with the context `{ table: 'webhook_endpoints', id }`. Layout, version 1, lengths big-endian: 1 byte version; 2 bytes key ID length and the key ID (UTF-8); 4 bytes wrapped key length and the wrapped key; 12 bytes nonce; the ciphertext with its 16-byte tag (api-kit's `src/sealed-secret.ts`, which modules/chat/service uses too). An envelope copied to another row doesn't open.

### Q4. Where does `secret_last4` come from?

**Done:** the change request merged in PR #43 (`events (xid, id)` index, migration 20261209012600; `secret_last4` and `retry_until` in the schema spec).

**Design.** The catalog's `WebhookSchema` shows `secret_last4`; SCHEMA.md lists no column for it.

**Reading.** A column `secret_last4` (4 characters), so listing endpoints never unwraps a key. Additive, on a W1-EVT table. **Change request for the integrator:** add it to `packages/db/src/spec/tables.ts` (with `retry_until`, Q6) and regenerate SCHEMA.md.

### Q5. How are the operator's own endpoints registered?

**Design.** 10.5 sends `vendor.*` and `job.dead` to the operator; 10.4 has no route for that (contracts Q31: "which W1-EVT registers as it chooses").

**Reading.** Rows in `webhook_endpoints` with a null `org_id`, written only through `addOperatorWebhook`, `updateOperatorWebhook` and `removeOperatorWebhook` (`src/operator.ts`), which run as the platform. Row-level security keeps them out of every organization's reach, and an organization can't write one (tested). No route and no environment variable: a new route needs a design change, and a URL in the environment would bypass the URL check. A small CLI needs the real `KeyWrapper` (W1-CRED), so the integrator adds it to apps/server, or the runbook's one-off script runs these functions. They receive only operator events; an endpoint's `events` list narrows them as for an organization.

### Q6. How long is a delivery retried, and what does replay do?

**Done:** the change request merged in PR #43 (`events (xid, id)` index, migration 20261209012600; `secret_last4` and `retry_until` in the schema spec).

**Reading.** 72 hours from when the delivery was queued (`retry_until`, a column beyond SCHEMA.md; see Q4). `POST …/deliveries/{id}/replay` makes the delivery pending at once with a fresh 72-hour window and its attempts counted from zero, from its own payload copy, even after the event is purged. Its `webhook-id` stays the event's ID, so a receiver that got it before discards it.

### Q7. Where may a webhook point, and how is it sent?

**Reading.** `https` only, no user name or password in the URL, at most 2,000 characters, and never a host that is or resolves to a loopback, private, shared, link-local, multicast, reserved or documentation address, IPv4 or IPv6, including IPv4 inside IPv6 (mapped, NAT64, 6to4). `localhost` and single-label names are refused. Checked when an endpoint is saved or its URL changed (a `422`) and again before every attempt; a name that doesn't resolve counts as refused. Each attempt follows no redirect (a `3xx` is a failure), and stops after 10 seconds (`WEBHOOK_TIMEOUT_MS`). Success is any `2xx`. A residual risk stays: the address is checked by a lookup just before `fetch`, which resolves again, so a host that answers differently within that moment could still reach inside. Closing it needs an egress proxy or pinning the checked address, which is W6-SEC's to judge.

### Q8. Where does the LISTEN connection come from?

**Done:** `Services.notifications` (packages/db, PR #38). The hub listens on `events` through it (`notificationsWake`), and a reconnect wakes it too.

**Design.** 10.9 "Wake-up": one `pg_notify('events')` per transaction; `LISTEN` on one direct connection per edge copy, never through a transaction-mode pooler.

**Reading.** `emit` sends the notification once per transaction (tested). A domain package may not import a database driver (`workspace-layout.json`, `imports.database`), and Kysely has no way to listen, so the hub takes an `EventWakeSource` (`subscribe(onWake)`) from the composition root. **Change request:** `packages/db` adds a `listen(channel)` helper on one direct `pg.Client` outside the pool, reconnecting with backoff, and apps/server passes it to `new EventHub({ wake })`. Until then the hub polls once a second, which the design already relies on ("a missed notification costs a second, never an event").

### Q9. What is the retry schedule?

**Reading.** The first attempt is at once. After the n-th failed attempt the next waits 30 s × 2^(n−1), at most 6 hours: 30 s, 1, 2, 4, 8, 16, 32 minutes, about 1, 2 and 4 hours, then every 6 hours, about 20 attempts in 72 hours. No jitter: each delivery's schedule starts at its own time already. The `webhook_deliveries` row is the schedule (`next_attempt_at`); a dispatcher job every 5 seconds leases due rows for 2 minutes and sends one delivery job per row with only its ID (packages/jobs: IDs only), and the delivery job writes the outcome. A delivery whose window has passed is marked failed. When the key service can't open the secret, the delivery is tried again a minute later without counting an attempt (`KEY_OUTAGE_RETRY_MS`), and the job doesn't throw, so no `job.dead` queues an operator delivery that would fail the same way. pg-boss retries a delivery job only when it throws (the key service isn't wired, or the database failed), at most twice.

### Q10. How long does the delivery log keep finished deliveries?

**Design.** None given. 8 keeps `events` 24 hours; deliveries keep "their own payload copy".

**Reading.** Pending deliveries are kept until they finish. Delivered and failed ones are deleted 30 days after they finished (`DELIVERY_LOG_RETENTION_MS`), so the log shows a month and the payload copies don't pile up. The `events.purge` job runs every 10 minutes for both.

### Q11. Does `events` need another index?

**Done:** the change request merged in PR #43 (`events (xid, id)` index, migration 20261209012600; `secret_last4` and `retry_until` in the schema spec).

**Reading.** The reader's query walks `(xid, id)` below the horizon. F2's `events` table has indexes on `(org_id, id)` and `at` only, so the per-second read scans the table, which holds 24 hours of events: fine for the pilot, not for load. **Change request to F2's table:** `CREATE INDEX events_xid_id ON events (xid, id)`. W1-EVT doesn't add it, since the table isn't its own (AGENTS.md rule 5).

### Q12. When are deliveries created?

**Reading.** In `emit` itself, in the change's own transaction: one row per enabled endpoint of the event's scope that wants it, each with its own copy of the envelope. They commit or roll back with the event (tested), and no second reader of `events` is needed. An organization's event reaches only its own endpoints (row-level security); an operator event only the operator's.

### Q13. What happens with a disabled endpoint, or one that answers `410 Gone`?

**Reading.** A disabled endpoint gets no new deliveries, and its pending ones wait; they are sent if it is enabled again within their window, else they fail. `410` is a failure like any other: Voice never changes a customer's settings on its own. A deleted endpoint takes its deliveries with it.

### Q14. What if a stream's client reads too slowly?

**Reading.** Once 1,000 events wait for one client, its stream closes (`STREAM_MAX_QUEUED`), and the client resumes with `Last-Event-ID` (10.9 "Reconnect"), so the edge's memory stays bounded and nothing is lost.

### Q15. How does the server hand this package its dependencies?

**Answered** by the integrator's services convention (PR #31): routes read `services(c)`, jobs `jobServices(job)`, and the key wrapper is `domain(s, 'keys')`. The stream hub is this package's per-process state, one per `Services` (a WeakMap), made on the first stream request. The server wires `createOrgEventSink()` and `createPlatformEventSink()` as `events` and `platformEvents`.

### Q16. Which events count toward the events stream lag (13.4, contracts Q269)?

**Reading.** `voice.events.stream_lag` is recorded where an event is written to an open stream, from the event's `at` (its transaction's time) to that write, so the wait for the safe horizon counts. One data point per event and stream, `stream` = `org` or `ops`. Not counted: an event a stream opened with `Last-Event-ID` replays, meaning every row below the horizon when it opened (`HubDelivery.replay`); and an event not written because the stream was closing (a slow client, an expired token). The clock is the edge's, so the lag also holds any skew between the edge and the database; a negative lag counts as 0. A row that committed before a stream opened, but above the horizon then (a transaction elsewhere on the server held it back), is live, not a replay: a stream already open would have waited for the same horizon, so the wait is real lag. Tests that expect a replay wait for the horizon to pass the rows first.
