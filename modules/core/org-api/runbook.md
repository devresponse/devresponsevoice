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

Error line with `alert: org_sync`, one per organization per run (every 5 minutes) while it lasts. The sync never suspends on a failed read, so calls go on as before; only a kit suspension or deletion made meanwhile is not yet applied. The line before it (`organization sync could not read the kit`) names the `reason`: the same codes as for people lookups above, plus `not_found` (the kit answered 404: an ID it never had, never taken for a deletion). With so many organizations that a full round takes longer than 30 minutes, one failed read is enough for the line: `organization sync done` says how many a run reads. For `not_found`, check the organization's ID in the kit; if the kit really deleted it without its deletion record, suspend it by hand (`POST /v1/ops/orgs/{id}/suspend`).

## Enabling an organization

`PUT /v1/ops/orgs/{id}` with its time zone and locale. The kit must answer `active` for it: 404 means the kit has no such ID, 409 that the kit has it suspended or deleted, 503 that the kit couldn't be read (see above). No billing account is opened: it starts on Free until a plan or managed terms are set.

## A product's enrolments are refused

AlloPages' server opens a business's account with `PUT /v1/orgs/{id}/enrolment`. What each refusal means:

- 403 `insufficient_scope`: the product's OAuth client lacks `voice.enrolments.manage`. Give the client that scope in the kit.
- 403 "Only another DevResponse product's own organization may do this": the token's organization isn't in `VOICE_PRODUCT_ORG_IDS`. Add the product's kit organization ID to it on the edge and the runner, and restart both.
- 409: that organization already stands for another business, or for another product's. Look at `billing.enrolments` for it, and settle with the product which business it is. Nothing here changes it by itself.
- 502 or 503: the kit didn't answer for the organization. The product sends it again.

## Suspending an organization

`POST /v1/ops/orgs/{id}/suspend` with a reason: inbound calls go to its safety net and outbound tasks pause (6.4). `resume` undoes it. A suspension by the kit (its status `suspended` or `deleted`) is separate and only the kit lifts it.

## Greeting conversion (`greetings.convert`)

Queued when an agent is saved with a new recorded greeting. It writes one clip per engine clip format next to the upload (`orgs/{org}/files/{upload}/clip-*`). Log lines:

- `greeting given up after the parser was killed on it`: the parser was killed twice on that file. It is not retried. Ask the organization to upload the greeting again, as a short plain WAV or MP3; meanwhile calls speak the greeting's text.
- `greeting could not be converted` with a `code`: the file isn't valid audio of its type, or runs past 60 s. Same advice.
- Attempts failing with `GreetingRetryError` or a parser `unavailable` error: the parser role is down or the original isn't in any store yet. The job retries with backoff; check the parser role's health.

The job does nothing when the agent no longer holds that upload, so a replaced greeting is never converted late.

## Buying and releasing numbers

- `no platform trunk at the carrier: set VOICE_PLATFORM_TRUNK_NAME on the runner`: buying answers 503 until the operator's trunk exists in the operator's carrier account. The runner's job `server.platform_trunk` makes it within a minute once the variable is set (apps/server runbook).
- `VOICE_PUBLIC_ORIGIN is not set, so no number can be bought`: set it on the edge (the address carriers send webhooks to).
- `a number bought and not kept could not be released at the carrier: release it by hand`: a purchase raced the allowance or another organization's number and the automatic release failed. Release the number (`carrier_number_id` in the log line) in the carrier's console, in the account the line names, or it stays billed.
- `released a number whose carrier account was removed`: the organization removed its own carrier credential first. The number is still in their own carrier account; they release it there.
- An organization with its own carrier account or OpenAI project gets a trunk named `voice-<org id>` in the account that buys its numbers. In the operator's account it gets the platform trunk's safety net. In the organization's own carrier account it gets none at first, until the safety net's sync points it at that account's own Function (modules/calls/safety-net). From then on, the organization's numbers go on that trunk, even while its key is refused, and the trunk's origination follows the organization's OpenAI key (next section). Numbers already on the platform trunk stay there when the organization adds its own OpenAI project later: moving them is not automatic yet (briefs Q13).

## Numbers a plan has no room for (`numbers.release_due`, daily)

When a plan ends or gets smaller, the organization's newest numbers beyond it are kept for 30 days, or 14 when it never paid, as after a trial. Its billing managers get an email at once and another a week before. Then the job releases the number at the carrier. `releases_at` of `GET /v1/numbers` shows the day.

- **A customer wants to keep the number.** Any plan with room for it clears the day at the next look, which is once a day: a paid plan, an extra number, or terms you agree with them (`PUT /v1/ops/billing/accounts/{org}/managed`). Once it is released, nobody can bring it back for certain: look for it among the numbers on sale and buy it again at once.
- **`nobody to tell that a phone number is released soon`**: the organization has no member with `voice.billing.manage`. The number is released all the same. Call the business if it is still in use.
- **`released a phone number beyond the plan`** with the number's ID: done.
- **Attempts of `numbers.release` fail**: the email service or the carrier doesn't answer. Nothing is released before both emails went out. The next day's run goes on.
- Numbers in the organization's own carrier account are never touched, and nothing happens while the organization is suspended.

## Organization trunks (`orgs.keep_trunks`, every minute)

An organization's own trunk (`voice-<org id>`, a `trunks` row with an `org_id`) sends its calls to the project that `credentialFor` answers for the organization. That is its own OpenAI project while its key is `valid` and the breaker on its account is closed, and the operator's project otherwise (7.5 "Trunks"; QUESTIONS.md Q34). Once a minute, the runner's job `orgs.keep_trunks` compares every such trunk with that answer and changes the ones that differ, at the carrier and then in the row. So while an organization's key is refused (its owners and the operator are alerted), its calls ring in the operator's project and are taken with the operator's key. Once a re-check passes, the next pass points the trunk back. A call that rang before the switch went to the safety net. The operator's own trunk (`org_id` null) is kept by the server's `server.platform_trunk` (apps/server runbook), never by this job.

- `organization trunk origination changed`: one trunk was pointed elsewhere. `own` lists the engines now at the organization's own project, and `operator` those at the operator's.
- `organization trunk pass done`, with `changed`, `unchanged` and `failed` counts: logged only by a pass that changed or failed something.
- `organization trunk left as it was; the next pass tries again`: the carrier refused the change (`error` starts with the kind), the account that holds the trunk has no credential any more (the organization removed its own carrier account), or the origination couldn't be worked out (an engine's operator key isn't set). The row keeps its old origination, so every pass tries again until it works. For a refusal, check that carrier account's health and credential. For a removed account, the trunk and its numbers stay in the organization's own account, where Voice can't reach them until the organization adds that account's credential again.
- After a quota failure, the breaker on the key's account opens at once and the trunk moves to the operator's project. It stays there while the breaker is half-open, and points back once other work on the key, such as a call's summary, closes the breaker (QUESTIONS.md Q34).
- The job sends the carrier only the origination, so the trunk's disaster recovery URL stays the one the safety net set.
- To check a trunk by hand: `select id, org_id, name, carrier, credential_id, origination, updated_at from core.trunks where org_id = '<org id>';` (as `voice_core_platform`) shows the origination last sent and when the row last changed. In the carrier's console, the trunk named `name` in the account of `credential_id` (`env:twilio` is the operator's account) should list the same addresses. Each address names the OpenAI project in its user part (`sip:<project id>@…`).

## Calls and recordings

Moved to the calls module with `/v1/calls` and `calls.delete_recording`: modules/calls/history runbook.md.

## Health and the heartbeat

`GET /v1/ops/health` lists edge and runner copies whose heartbeat is under 90 s old. A copy missing from the list while it runs logs `heartbeat could not be written` (the database is unreachable from it, or the ops baseline with `ops.instances` isn't applied). Parser copies never appear: check them with the parser checks. `leases.lapsed` above 0 for more than a minute means a runner copy died holding calls; the runner's own takeover settles them.

## Retention purge (`retention.purge`, 03:17 UTC)

Logs `retention purge done` with the usage rows it deleted (older than 7 years, `billing.usage`). The recordings, turns and summaries are purged by the calls module's `calls.retention_purge` (modules/calls/history runbook.md). To run it now, send the job from `drv` or retry its last run in `/v1/ops/jobs`.

## Organization purge (`orgs.purge_sweep`, 03:47 UTC, and `orgs.purge`)

An organization the kit deleted is purged once it has been deleted for its transcript retention (1 calendar year by default). The sweep logs `organization purge sweep done` with how many it `started` and how many are `running`. Each purge has a `core.deletions` row (subject `org`) and entries in the deletion log; `orgs.purge` logs `organization purge done` with outcome `verified`.

- A purge can't start while the deletion log's bucket is down: the sweep fails and tries again (contracts Q245).
- `orgs.purge` attempts failing with `OrgPurgeIncompleteError`: a store failed to delete objects under `orgs/<org>/`, or a table still had rows after its batches (the message names the table and its counts). Check that store's health, or for a table (named `<schema>.<table>`), whether something still writes rows for a deleted organization. Each module's tables are deleted as that module's platform role; a table that role may not delete from fails the same way. Failures of the number release (Q31) or of `knowledgePurge.dropSpaces` (a search index) also fail the attempt.
- The job retries for about a day, then becomes a dead letter (`job.dead`). The next night's sweep queues every `running` purge again, so fixing the cause is enough; to run it sooner, retry it in `/v1/ops/jobs`.
- After a restore, the replay writes logged purges back as `running`; the next sweep finishes them (infra QUESTIONS.md Q2). To finish sooner, send `orgs.purge_sweep` from `drv`.
- The organization's `core.orgs` row, its `billing.usage` and its `core.deletions` record stay (QUESTIONS.md Q32).
- `organization purge left a number in the organization's own carrier account`: the number is theirs and stays in their carrier account; only its row is gone (Q31). Numbers in the operator's account are released.

## A bad prompt has gone live (13.4)

What the model is told on a call, and where each part changes:

- **The platform's rules**, the same for every organization: `INBOUND_RULES` and `OUTBOUND_RULES` in `modules/calls/setup/src/plan.ts`, the fixed notice and the outbound opening (contracts), and what the runner tells the model mid-call (`modules/calls/runner/src/texts.ts`). They change only with a deploy.
- **One agent's settings**, through `/v1/agents/{id}`: `instructions` (added after the platform's rules), the greeting's `text` and recording (`upload_id`), `voices`, `languages` and `transfer_targets`.
- **The organization's facts**: its name (copied from the kit by the organization sync), its opening hours and closures (`/v1/hours`, `/v1/closures`, W1-KNOW), and on an outbound call the call task's purpose and goal.

**Every organization's calls went wrong at once**, after a promotion (the probe calls may fail at the greeting or the passphrase, [probe-failed.md](../../../docs/runbooks/probe-failed.md)): it is the platform's rules. Roll back to the previous image ([infra: deploys and promotion](../../../infra/runbook.md#deploys-and-promotion-93), "Roll back"), then confirm as in step 4.

**One organization's calls:**

1. **Find the change.** `GET /v1/ops/audit?org=<org id>` (`voice.ops.read`) lists its audit log, newest first; add `actor=<user id>` for one person's requests. `POST /v1/agents/{id}` and `PATCH /v1/agents/{id}` in `action` are agent changes: `target_id` is the agent, `user_id` and `source` who made it and with which credential, `operator: true` a change by DevResponse staff acting as the organization, and `at` when. Changes to hours and closures appear the same way. The log holds every write that was answered, refused ones (409, 412, 422) included, and the API doesn't show the status; when it matters, read it as the platform: `select at, actor, method, route, target_id, status from audit_log where org_id = '<org id>' and route like '/v1/agents%' order by at desc limit 20;`. `GET /v1/agents/{id}` with `DR-Act-As: <org id>` shows the agent as it is now, its `updated_at` the last change; `GET /v1/numbers`, the same way, shows which agent answers each number.
2. **Put the previous settings back.** The API keeps no earlier version of an agent: a `PATCH` replaces the fields it names, the audit log records who, when and which agent but never the values, and no log line holds them.
   - When the organization, or whoever made the change, has the previous text: `PATCH /v1/agents/{id}` with `DR-Act-As: <org id>` (`voice.ops.manage`) and only the fields to put back, such as `{"instructions": "<previous text>"}`. Send `If-Match` with the ETag of your `GET`, so a change the organization makes meanwhile isn't overwritten (412: read it again). The organization sees your change in `/v1/audit` as the operator's.
   - When nobody has it: `{"instructions": null}` removes the organization's own instructions, and the agent runs on the platform's rules, its greeting and its facts alone until the organization writes them again. Don't restore the database for a prompt: a restore takes every organization's data back to that minute ([infra](../../../infra/runbook.md#restore-to-a-chosen-minute-77-restores)).
   - A replaced recorded greeting can't be attached again: the change released its upload, and its files go with the drift job's next run. `{"greeting": {"upload_id": null}}` removes the recording, and calls speak the greeting's `text` (contracts Q201); the organization uploads the old recording again if it wants it back.
   - To stop the agent answering until it is fixed, suspend the organization ("Suspending an organization" above): inbound calls go to its safety net and outbound tasks pause, until `resume`.
3. **Calls in progress keep the old settings.** Call setup fixes the instructions, the voice and the greeting when it answers an inbound call or bridges an outbound one, so a call already under way keeps them until it ends, and the next call gets the new ones. Two things are read later: a transfer reads the agent's `transfer_targets` when the agent asks for it, so a fixed target applies at once, and the greeting nudge uses the greeting as the runner read it when it started following the call. To end a call that must not go on: `GET /v1/ops/calls?org=<org id>&status=in_progress`, then `POST /v1/ops/calls/{id}/hangup` with a `reason` (202: the runner ends it as the agent's own hang-up does).
4. **Confirm it's fixed.**
   - `GET /v1/agents/{id}`, acting as the organization, shows the settings back and your change's `updated_at`.
   - Read the organization's next calls: `GET /v1/calls`, then `GET /v1/calls/{id}` for the transcript and summary, acting as the organization (read-only with `voice.ops.read`; audited, and the organization sees it).
   - A test call to one of its numbers gets the new settings. It is a real call of theirs: it appears in their calls and their usage.
   - The probe calls (`GET /v1/ops/probes`, one every 5 minutes when the probe settings are set) ring the test organization, never this one: after a rollback they confirm the platform's rules (`ok: true` again), not an organization's agent.
   - `GET /v1/ops/slos` counts the month across every organization: after a platform fault, `inbound_answered_by_agent` and its `error_budget_remaining` stop falling. One organization's prompt seldom moves it.
