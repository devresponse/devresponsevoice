# modules/calls/history

`@devresponse/voice-calls-history` (W1-API; design 10.4 "Calls", "Operator endpoints", 12 "Retention"): the call history, moved out of the org API (modules/core/org-api) when the database was split by module, so that every query on `calls.calls`, `calls.legs` and `calls.turns` runs as the calls module (`inModule(tx, 'calls', …)`, `src/db.ts`). Behaviour, routes, scopes and job names are those of the org API before the split, except where "Changes" says otherwise.

| Path | What |
| --- | --- |
| `src/calls.ts` | `pageCalls` (newest first; archived left out unless asked, Q252; an organization's own or, in a platform transaction, every organization's), `callDetail` (turns and legs), `recordingUrl` (a signed URL from the first store that holds the recording), `archiveCall`, `deleteCall` (the row with its children, `calls.call.deleted.v1`, and job `calls.delete_recording` queued in the same transaction; 409 while the call is in progress), `deleteRecording`. |
| `src/ops.ts` | `hangUp`: an `end` for a live call through W1-RUN's `calls` CallCommands, in the call's organization transaction (briefs Q12). |
| `src/retention.ts` | `purgeExpiredCalls`: recordings, turns and summaries past each organization's retention (`calls.org_settings`, or RETENTION_DEFAULTS). |
| `src/routes.ts` | `GET /v1/calls`, `GET /v1/calls/{id}`, `GET /v1/calls/{id}/recording`, `POST /v1/calls/{id}/archive`, `DELETE /v1/calls/{id}`, `GET /v1/ops/calls`, `POST /v1/ops/calls/{id}/hangup`. |
| `src/jobs.ts` | `calls.delete_recording` (retried about a day while a store fails) and `calls.retention_purge`, nightly at 03:17 UTC. |

## Events

`calls.call.deleted.v1` (calls.outbox), emitted by `DELETE /v1/calls/{id}` in the delete's transaction: aggregate `call`, version one past the row's last, payload `{ call_id, contact_id }`. Other modules drop what they keep about the call.

## Changes from the org API

- The purge of call content is its own job, `calls.retention_purge`, at the same time as `retention.purge` was (03:17 UTC). The org API's `retention.purge` keeps the purge of usage past 7 years.
- A call's detail shows the caller's and the agent's turns, the only speakers the API's schema has; a `staff` turn, which `calls.turns` now allows, is left out until CallDetailSchema has it.
- `contact_id` stays null in the API's call, as before the split.

## Wiring

Discovered by apps/server: `src/routes.ts` and `src/jobs.ts`. The hang-up needs W1-RUN's `calls` domain service; recordings need the storage adapters.

## Tests

`bun test modules/calls/history`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing").
