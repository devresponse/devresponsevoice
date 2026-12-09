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
