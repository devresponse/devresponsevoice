# Runbook: organization and operator API

## People lookups fail (`PeopleLookupError`)

W1-CRED's, W1-LIM's and W1-APPT's emails go through the people lookup, which reads the kit with the platform client. Their jobs log the failure and retry. The message names what failed:

- `not_configured`: `KIT_PLATFORM_CLIENT_ID` or `KIT_PLATFORM_CLIENT_SECRET` is unset on the edge or the runner. Register the client in the kit (kit `docs/configuration.md`, "Connecting Voice, step by step", step 5) and set both in the hosting platform's secret store, then restart.
- `token_refused` (HTTP 401 or 400 from `/api/v1/auth/token`): the client was revoked or its secret rotated. Rotate it in the kit (`POST /api/v1/admin/oauth-clients/{id}/rotate-secret`) and set the new secret.
- `timeout`, `unreachable`, `status` (a 5xx): the kit is down or slow. Nothing to do on the Voice side: answers less than 10 minutes old are still used, and the jobs retry.
- `malformed`: the kit answered something the contracts refuse (a version mismatch between the kit and Voice). Compare the kit's spec version with `packages/contracts/spec/kit-token.json`.

## The audit log

Every write through `/v1`, every `/v1/ops` request and every act-as request is a row in `audit_log`. If the insert fails, the request answers 500 and the log has `audit write failed`: the database refused the row. Check the database first; no request succeeds without its row.

## `organization sync has had no good read from the kit for 30 minutes`

Error line with `alert: org_sync`, one per organization per run (every 5 minutes) while it lasts. The sync never suspends on a failed read, so calls go on as before; only a kit suspension or deletion made meanwhile is not yet applied. The line before it (`organization sync could not read the kit`) names the `reason`: the same codes as for people lookups above, plus `not_found` (the kit answered 404: an ID it never had, never taken for a deletion). For `not_found`, check the organization's ID in the kit; if the kit really deleted it without its deletion record, suspend it by hand (`POST /v1/ops/orgs/{id}/suspend`).

## Enabling an organization

`PUT /v1/ops/orgs/{id}` with its time zone and locale. The kit must answer `active` for it: 404 means the kit has no such ID, 409 that the kit has it suspended or deleted, 503 that the kit couldn't be read (see above). No billing account is opened: it starts on Free until a plan or managed terms are set.

## Suspending an organization

`POST /v1/ops/orgs/{id}/suspend` with a reason: inbound calls go to its safety net and outbound tasks pause (6.4). `resume` undoes it. A suspension by the kit (its status `suspended` or `deleted`) is separate and only the kit lifts it.

## Greeting conversion (`greetings.convert`)

Queued when an agent is saved with a new recorded greeting. It writes one clip per engine clip format next to the upload (`orgs/{org}/files/{upload}/clip-*`). Log lines:

- `greeting given up after the parser was killed on it`: the parser was killed twice on that file. It is not retried. Ask the organization to upload the greeting again, as a short plain WAV or MP3; meanwhile calls speak the greeting's text.
- `greeting could not be converted` with a `code`: the file isn't valid audio of its type, or runs past 60 s. Same advice.
- Attempts failing with `GreetingRetryError` or a parser `unavailable` error: the parser role is down or the original isn't in any store yet. The job retries with backoff; check the parser role's health.

The job does nothing when the agent no longer holds that upload, so a replaced greeting is never converted late.

## Buying and releasing numbers

- `no platform trunk at the carrier: run \`drv ops prepare carrier\``: buying answers 503 until the operator's trunk exists in the operator's carrier account.
- `VOICE_PUBLIC_ORIGIN is not set, so no number can be bought`: set it on the edge (the address carriers send webhooks to).
- `a number bought and not kept could not be released at the carrier: release it by hand`: a purchase raced the allowance or another organization's number and the automatic release failed. Release the number (`carrier_number_id` in the log line) in the carrier's console, in the account the line names, or it stays billed.
- `released a number whose carrier account was removed`: the organization removed its own carrier credential first. The number is still in their own carrier account; they release it there.
- An organization with its own carrier account or OpenAI project gets a trunk named `voice-<org id>` in the account that buys its numbers, with the platform trunk's safety net. Moving numbers when the organization adds or removes its own OpenAI project later is not automatic yet (briefs Q13).

## Calls and recordings

- `a call names a recording that is in no store`: the call's `recording_key` points at an object neither store has. The API answers 404 for its recording. Check the runner's recording upload for that call.
- `an object could not be deleted from a store` with a `key` under `orgs/<org>/recordings/`, from `calls.delete_recording`: a call was deleted for good and its recording is still in that store. The `calls.delete_recording` job that logged it fails and is tried again on its own (60 s doubling to an hour, for about a day), so check that store's credentials and health. A `calls.delete_recording` job that becomes a dead letter (`job.dead`) has given up: fix the store, then retry it in `/v1/ops/jobs`, or delete the key in that store by hand.

## Health and the heartbeat

`GET /v1/ops/health` lists edge and runner copies whose heartbeat is under 90 s old. A copy missing from the list while it runs logs `heartbeat could not be written` (the database is unreachable from it, or the migration `org_api_copies` isn't applied). Parser copies never appear: check them with the parser checks. `leases.lapsed` above 0 for more than a minute means a runner copy died holding calls; the runner's own takeover settles them.

## Retention purge (`retention.purge`, 03:17 UTC)

Logs `retention purge done` with its counts. `retention purge left recordings a store could not delete` means a store failed deletes: check that store's credentials and health; the keys stay on the calls and the next night tries again. To run it now, send the job from `drv` or retry its last run in `/v1/ops/jobs`.

## Organization purge (`orgs.purge_sweep`, 03:47 UTC, and `orgs.purge`)

An organization the kit deleted is purged once it has been deleted for its transcript retention (1 calendar year by default). The sweep logs `organization purge sweep done` with how many it `started` and how many are `running`. Each purge has a `deletions` row (subject `org`) and entries in the deletion log; `orgs.purge` logs `organization purge done` with outcome `verified`.

- A purge can't start while the deletion log's bucket is down: the sweep fails and tries again (contracts Q245).
- `orgs.purge` attempts failing with `OrgPurgeIncompleteError`: a store failed to delete objects under `orgs/<org>/`, or a table still had rows after its batches (the message names the table and its counts). Check that store's health, or for a table, whether something still writes rows for a deleted organization. Failures of the number release (Q31) or of `knowledgePurge.dropSpaces` (a search index) also fail the attempt.
- The job retries for about a day, then becomes a dead letter (`job.dead`). The next night's sweep queues every `running` purge again, so fixing the cause is enough; to run it sooner, retry it in `/v1/ops/jobs`.
- After a restore, the replay writes logged purges back as `running`; the next sweep finishes them (infra QUESTIONS.md Q2). To finish sooner, send `orgs.purge_sweep` from `drv`.
- The organization's `orgs` row, its usage and its `deletions` record stay (QUESTIONS.md Q32).
- `organization purge left a number in the organization's own carrier account`: the number is theirs and stays in their carrier account; only its row is gone (Q31). Numbers in the operator's account are released.
