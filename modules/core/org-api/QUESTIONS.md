# Questions: W1-API

What the design and the brief don't answer, with the reading this package takes (AGENTS.md rule 9). Each is flagged in the pull request that introduces it.

### Q1. Who answers `GET /v1/me`?

**Design.** W1-API's card lists `/v1/me`. The API kit already answers it from the verified token (`packages/api-kit/src/catalog/v1/me.ts`, `builtinRouter`), and `createApiApp` refuses a route two routers implement.

**Reading.** The API kit's answer stands: it holds everything `MeSchema` shows, and needs nothing from the database. This package doesn't implement it again. If `/v1/me` should later show more (the organization's name, say), that is a catalog change for the integrator.

### Q2. How long does Voice wait for the kit?

**Design.** 6.4 gives the sync's interval (5 minutes), its alert (30 minutes) and the people cache (10 minutes), and no timeout for one request.

**Reading.** 5 seconds per request (`KIT_REQUEST_TIMEOUT_MS`), the token exchange included. A request that times out is a failed read: the sync changes nothing and the people lookup throws `PeopleLookupError`. The token is renewed a minute before `expires_in` runs out (or at half its life when shorter), and exchanged once more when the kit answers 401 to a token it gave.

### Q3. What does the people lookup give for a deleted organization?

**Design.** Contracts Q208 and `PeopleDirectory.list`: "Empty when the list is, which includes a deleted organization".

**Reading.** When the kit answers `deleted`, every list is empty, whatever the kit lists, so nobody is emailed about an organization that no longer exists; the callers then alert the operator (Q209).

### Q4. A contact with no number

**Design.** 8 `contacts.e164` is nullable ("A contact may have no number"), while the contracts' `ContactRecord.phone` and the API's `Contact.phone` are required.

**Reading.** Every contact this package makes has a number: `/v1/contacts` and `findOrCreate` require one. No other path creates contacts in Wave 1, so a row without a number can't occur yet. If an import adds them later, `ContactRecord.phone` needs a contract change first.

### Q5. Which contacts may be deleted?

**Design.** 10.4 "Contacts": CRUD. Other owners' tables (tasks, consents, bookings, messages) point at contacts with foreign keys of their own, which they declare.

**Reading.** `DELETE /v1/contacts/{id}` deletes the row in one statement and lets those foreign keys decide: one that keeps the contact refuses, and the API answers 409 `conflict`. Do-not-call entries survive a contact's deletion (L-2), which W2-CONS's table already provides.

### Q6. How does `GET /v1/org` show a window half with no calls?

**Design.** `orgs.outbound_window` can hold null for weekdays or weekends ("no calls on those days", contracts `OrgCallingWindow`), while the API's `CallingWindow` has four times and no way to say "none".

**Reading.** `PATCH /v1/org` never writes a null half: it always stores both halves, each checked to lie within L-3's window with its start before its end. A null half that reached the column some other way is shown as an empty window, start equal to end (both L-3's start), so no client reads it as permission to call. A null column shows L-3's window.

### Q7. When does a patch "change" an outbound setting under `DR-Act-As`?

**Design.** Contracts Q242: "`PATCH /v1/org` refuses a change to the outbound settings" under the header.

**Reading.** When the outbound settings as `GET /v1/org` would show them differ after the patch. Sending back the values in force, defaults included, is no change, so an operator saving the settings form for another field isn't refused. `auto_callback` counts as an outbound setting (it places calls).

### Q8. Which organizations does `GET /v1/ops/orgs?suspended=true` list?

**Design.** 10.4 gives the filter; `OpsOrg.suspended_at` is the operator's suspension. Contracts Q255: an organization is suspended in Voice by the operator or by the kit's explicit `suspended` or `deleted`.

**Reading.** Suspended in Voice, by either: `true` lists those, `false` lists organizations neither the operator nor the kit has suspended.

### Q9. What does `PUT /v1/ops/orgs/{id}` do for an organization already enabled?

**Reading.** The same checks (the kit must answer `active`), then it sets the name, time zone and locale given, as a PUT does, and answers 200. It never clears a suspension. A kit that can't be read answers 503 and enables nothing.

### Q10. Where does a suspension's reason go?

**Design.** `POST /v1/ops/orgs/{id}/suspend|resume` take a `reason`; `orgs` has no column for it.

**Reading.** It is logged with the organization and the staff member (`organization suspended by the operator`), and the request is in the audit log. No column is added: the audit row and the log are the record.

### Q11. Which organizations does the sync read?

**Reading.** Every `orgs` row, deleted ones included, every 5 minutes, four at a time, in one exclusive job that is never retried (the next run reads again). The kit answers a deleted organization from its own record, so reading it again costs nothing and keeps an explicit change visible. The alert counts from `kit_synced_at`, or from when the organization was enabled if it was never read.

### Q12. Which kit client does a job use?

**Reading.** The server may register one per `Services` with `useKitClient(services, client)`, so the people lookup and the sync share one token; without it, one is built from this package's settings and `KIT_URL` the first time, and kept for that `Services` object.

### Q13. What happens to an agent's numbers when the agent is deleted?

**Design.** 10.4 lists `DELETE /v1/agents/{id}`; `phone_numbers.agent_id` is nullable (8). Nothing says whether deleting an agent that still answers numbers is refused.

**Reading.** The delete goes through, and its numbers are left without an agent in the same transaction, so call setup answers them with the safety net until the organization assigns another agent, with `PATCH /v1/numbers/{id}` (30 December 2026; before, only releasing the number and buying another one did it). That call costs nothing, so it takes `voice.agents.manage` alone. Design 10.4 does not list it yet: for Yuri, with the next change of the design. The numbers stay bought. An agent with calls is only marked `deleted_at` (10.4); one without is removed.

### Q14. Where is a greeting's converted clip stored, and how does call setup find it?

**Design.** Briefs: "storing the clip in the upload's folder (`uploadFolder`), where the drift job leaves it (Q182)". `GreetingPlan.fixtureUrl` is call setup's (W1-SETUP); no contract names the clip's key.

**Reading.** `orgs/{org}/files/{upload}/clip-{rate}-{channels}.{wav|mp3}` (`greetingClipKey`), one per distinct `fixtureFormat` of the coded `voice.inbound` engines that play clips, written through `withFailover('storage')`. A missing clip means the engine speaks the text. **Resolved:** the change request was accepted as contracts Q256, and this package imports `greetingClipKey` from `packages/contracts` (domains/uploads.ts), as call setup does.

### Q15. How are parser kills on a greeting counted?

**Design.** Contracts: "The caller counts kills per greeting and, at PARSER_LIMITS.KILLS_BEFORE_FAILURE, rejects it as `parse_limit_exceeded` without another try" (7.7 "Limits"). No column holds a greeting's state.

**Reading.** Within one run, per format: a killed conversion is tried again at once, and at the second kill that format is given up, logged, and the job completes without a retry, so a bomb is opened at most twice per format per queued conversion. Other retryable failures (the parser unreachable, a retryable code) fail the attempt and the job retries it with backoff (5 retries). A final failure is logged and the job completes; no clip is stored, so the greeting's text is spoken.

### Q16. What limits does a greeting conversion run under?

**Design.** Contracts Q16: the design gives no numbers for audio beyond the 5 MB upload cap.

**Reading.** The contract suite's own defaults: 60 s per conversion (PARSER_LIMITS.DOCUMENT_TIMEOUT_MS), 512 MB per child (PARSER_LIMITS.CHILD_MEMORY_MIN_BYTES) and greetings of up to 60 s (`GREETING_LIMITS`).

### Q17. Kysely types for `agents.voices` and `agents.transfer_targets`

**Design.** F2's `AgentsTable` declares them `Generated<JSONColumnType<...>>`. Kysely leaves the select type of that wrapped, so a selected row's `voices` is typed as the column type, not the object.

**Reading.** This package spells the row type out (`AgentRow` in src/agents.ts) and casts. **Change request for F2:** declare them `ColumnType<T, string | undefined, string>` so readers get `T`.

### Q18. When is a number a verified caller ID?

**Design.** `PhoneNumberSchema.verified_caller_id`: "It may be shown as the caller ID on outbound calls." `phone_numbers.verified_caller_id_on` lists the carriers where the number is verified (11.3).

**Reading.** True for a number bought here (it has a trunk, and the account that holds it shows it as caller ID), and for any other number where `verified_caller_id_on` names its own carrier. Caller-ID verification itself is W2-CID's.

### Q19. Who may buy a number, and how is the allowance counted?

**Design.** Briefs: "until Wave 4's plans exist a number is bought only on a managed account and within it." `ManagedAllowances.phoneNumbers`.

**Reading.** Since W4-BILL the tier decides: Starter and Pro have one number, a managed account what the operator sets, and Free none. One more is refused with 403 `plan_required`, which names the tier that has room (before, an account that wasn't managed got 409). Every `phone_numbers` row counts, forwarding numbers too. The count is checked before buying and again, with the organization's row locked, before the number is recorded; a number bought that can't be kept is released at the carrier at once, and a failed release is logged as an error for the operator.

### Q20. What does releasing a number do when its carrier account was removed?

**Reading.** `CredentialResolver.byId` answers null once the organization removed its own carrier credential. The number is in the organization's own account, which Voice can no longer reach, so only the row is deleted, with a warning. A carrier that answers `not_found` already released it, so the row is deleted too. Any other carrier failure keeps the row and answers 503.

### Q21. What does `GET /v1/numbers/available` answer for `locality` and `region`?

**Reading.** Null: `Carrier.searchNumbers` answers numbers only. A country other than CA or US is refused with 422; the carrier contract sells in those two.

### Q22. Which settings does a number's text URL read?

**Reading.** The API kit's `VOICE_PUBLIC_ORIGIN`, read when a number is bought (or set per `Services` with `usePublicOrigin`). Without it, buying answers 503 and logs an error, as briefs Q13 says.

### Q23. Which status does the API show for a call?

**Design.** `CallStatusSchema` is `ringing`, `in_progress`, `ended` or `failed`; `calls.status` is the call packages' own code (packages/db SCHEMA.md: "checked as codes, not listed").

**Reading.** A stored code that is one of the four is shown as it is. Any other is read from the call's times: ended once `ended_at` is set, in progress once answered, ringing before. The call packages may map their codes to the four themselves later; this stays correct for them.

### Q24. `contact_id` and `carrier` on a call

**Design.** `CallSchema` has `contact_id` and a non-null `carrier`; `calls` has no contact column, and `carrier` is null until known.

**Reading.** `contact_id` is null until a column holds it (a change request for F2 if a call package needs it). A null carrier is shown as an empty string. Since the split by module, `/v1/calls` is modules/calls/history's, which keeps this reading.

### Q25. Can a call in progress be deleted?

**Design.** 10.4: "Delete a call for good, with its transcript and recording".

**Reading.** No: a call not ended or failed answers 409, because the runner is still writing its turns and recording. Deleting removes the row (its legs, turns, state and commands go with it; its usage stays with `call_id` null) and, in the same transaction, queues `calls.delete_recording` with the organization, call and object key only. That job deletes the key in every store and throws while any store fails, so pg-boss tries it again (60 s doubling to an hour, 30 retries, about a day); a store that no longer has the object counts as deleted. The answer is 204 once the row is gone. A job that still fails after its retries is a dead letter, and the runbook says what to do. Since the split by module, the route and the job are modules/calls/history's.

### Q26. What do an audit entry's `action`, `path` and `operator` hold?

**Design.** `AuditEntrySchema` has `action`, `method` and `path`; `audit_log` stores the route template (`route`) and the method.

**Reading.** `path` is the stored route (a template such as `/v1/agents/{id}`, or the path of a replayed request), and `action` is `<method> <route>`. `operator` is true for staff acting as the organization and for every `/v1/ops` request that named it. `?operator=true|false` filters on the same rule. Newest first, by the row's ID.

### Q27. Which month does `/v1/ops/usage` count?

**Design.** `GET /v1/ops/usage?period=YYYY-MM`; `/v1/usage` counts the organization's month in its time zone.

**Reading.** Each organization's own month in its own time zone, so the operator's line for an organization equals what that organization sees for the same period. Without `period`, the current month in UTC.

### Q28. The heartbeat's interval and the copies listed

**Design.** Briefs Q11: "refreshes `last_seen_at` on a short interval, and the route lists the copies seen within a few intervals".

**Reading.** A beat every 30 s (`HEARTBEAT_INTERVAL_MS`); a copy is listed while its last beat is within 90 s; a stopped copy deletes its row; rows not seen for a day are deleted by any copy's next beat. The copy's ID is random per start. A failed beat is logged as a warning and never stops the copy.

### Q29. What does an operator's hang-up say, and what if the runner's service isn't wired?

**Reading.** The `end` command's reason is `Ended by DevResponse staff: <reason>`, cut to 200 characters (`EndCallInput`). A call row with `ended_at` set answers 409 and an unknown ID 404; an outbound call without a task (which the table forbids) 409. Until W1-RUN's `calls` service is wired the route answers 500 (`ServiceNotWiredError`), as briefs Q12 says. Since the split by module, the route is modules/calls/history's; the audit log still files it under the call's organization (`callOrg`).

### Q30. Retention purge: when, from what, and what if a store fails?

**Design.** 12: recordings 90 days, transcripts, turns and summaries 1 year, usage 7 years; "A nightly job purges what has expired".

**Reading.** Job `retention.purge` at 03:17 UTC, exclusive. Ages count from the call's start. An organization's own setting in days counts in days; the defaults count calendar years in the database (`make_interval`). A recording is deleted from every store, then its key is cleared; one a store failed on keeps its key and is tried the next night, with an error line for the operator. Turns are deleted and summaries cleared together. Usage older than 7 calendar years is deleted for all organizations. Archived calls are purged the same way. Since the split by module, the calls' part is modules/calls/history's `calls.retention_purge` (same time and rules), and `retention.purge` deletes old usage only (`billing.usage`).

### Q31. What becomes of a purged organization's phone numbers?

**Design.** 7.7 "Organization purge" deletes the organization's rows, objects and index spaces. It says nothing of the numbers it still holds at a carrier, which stay billed while they are held.

**Reading.** Only numbers held in the operator's carrier account (their credential's `source` is `default`) are released, before any row is deleted, as `DELETE /v1/numbers/{id}` does, a number already gone counting as released; a release that fails fails the attempt, and the job tries again. A number in the organization's own carrier account is their property, possibly ported in, and releasing gives it up for good, so it is never released: only its row goes, with the rest of step 4, and a log line names it (as when the organization removed that account, Q20). Their own trunk stays in their account too. The integrator's conservative reading (review of #82).

### Q32. What becomes of the `orgs` row?

**Design.** 12 keeps usage 7 years, and `usage` references `orgs`. Briefs Q14 leaves the row to the builder.

**Reading.** It is kept, with `kit_status` `deleted`, so the usage and the `deletions` record keep their organization. The purge replaces its name with its ID and clears its backup number, the only columns that describe the organization; its settings stay, since they say nothing about anyone. Since the split by module, the backup number and the call settings are in `calls.org_settings`, an organization table of the calls module, which step 4 deletes; `core.orgs` keeps the scrubbed name, time zone and locale.

### Q33. When does the purge start, and what does its record list?

**Design.** Briefs Q14: once the kit deleted the organization longer ago than its transcript retention. Brief: pick up every `running` purge, not only the ones the job queued (infra Q2).

**Reading.** A nightly sweep, `orgs.purge_sweep` at 03:47 UTC (after the retention purge), starts every due organization that has no `deletions` row of subject `org` yet, and queues `orgs.purge` again for every `running` one; `orgs.purge` is keyed by the organization, so one run at a time. The tables are every table with an `org_id` column, read from the catalog at each run, but `core.orgs`, `billing.usage` and `core.deletions`; since the split by module, read per module schema (every module but core first, then core, since only core's tables are referred to across schemas) and deleted as that module's platform role. The database store counts each table as `<schema>_<table>` (the contracts' counts take snake_case names), and `afterPurge` gets those keys. `core.deletions.stores` is a JSON object (its check) keyed `<store>:<adapter>`, each entry with its place in the list; `deletionRecord` gives the list back. The record lists the `search_index` stores `knowledgePurge.dropSpaces` answers, as they are (each call answers for every index, so the last call's answer replaces an earlier one; none when nothing lives outside the database); one `object_storage` store per storage adapter with its `objects`; and one `database` store with the rows of each table that had any. A store's counts are saved on the row as its step ends (the database's after each table, verified once the last is done) and summed on a retry, and `knowledgePurge.afterPurge` gets the record's totals, every attempt included, and every change of the row is logged after it commits (contracts Q245).

### Q34. How do an organization's trunks follow its OpenAI key?

**Design.** 7.5 "Trunks" (9 December 2026, design PR #174): while the organization's OpenAI key is `invalid`, its trunks point at the operator's project, so its calls ring there and are taken with the default; they point back once a re-check passes. apps/server QUESTIONS.md Q11 (decided by Yuri, 9 December 2026): a keeper works out each organization trunk's origination every minute with `credentialFor`, as `chooseTrunk` does, and calls `ensureTrunk` when it changed, as the runner keeps the platform trunk.

**Reading.**

- Job `orgs.keep_trunks` (`src/org-trunks.ts`), every minute, `stately` (one pass running and at most one waiting), never retried: the next minute's pass compares again. It reads every `trunks` row with an `org_id`; the operator's own trunk (`org_id` null) is the server's. The wanted origination is `orgOrigination` (`src/numbers.ts`), the same function `chooseTrunk` uses for a new trunk: every `voice.inbound` engine in the binding's order, at the SIP address of the credential `credentialFor` answers for the organization. It is worked out once per organization in each pass.
- `credentialFor` answers the operator's default while the key isn't `valid` or the breaker on its account is open. So a refused key (`invalid`) moves the trunks, and so does a quota failure, which opens the account's breaker at once (contracts Q6; open decisions item 18). They move back once the key is `valid` again (W1-CRED's re-check) or the breaker closes.
- The carrier is asked only about a trunk whose row differs, in the account that holds it: the carrier is bound to exactly the credential of `trunks.credential_id` (`byId`, whatever its status), as `CredentialBinding` says for a trunk in an organization's own account. It doesn't go through `withFailover`, since a trunk can't move to another carrier, and it records no health sample, as for the operator's trunk. The row is written only after the carrier answers, so a refusal leaves the old origination in the row, with an error line, and the next pass tries again. A trunk whose account's credential was removed gets the same error line at every pass.
- `ensureTrunk` gets the name and the origination only, not the platform trunk's disaster recovery URL that the brief named. `ensureTrunk` patches (`TrunkSpec`), so leaving the URL out keeps the one the safety net set. The platform trunk's URL is wrong for a trunk in an organization's own Twilio account, whose safety net is that account's own Function (modules/calls/safety-net `pointTrunks`), so sending it would point such a trunk at the operator's Function until the safety net's next sync. `chooseTrunk` follows the same rule (integrator, 9 December 2026): a trunk of the organization's own in the operator's account gets the platform trunk's URL, as before, and one in the organization's own carrier account gets none from `chooseTrunk`, whether it makes or patches it, so the safety net's sync gives it that account's own Function and a later purchase keeps it.
- A number bought while the organization's own key is refused goes on the trunk of its own it already has in that account, not on the operator's trunk, so the keeper brings it back to the organization's project with the trunk (integrator, 9 December 2026). `chooseTrunk` decides `own` from that trunk as well as from what `credentialFor` answers. This covers only an organization that already has a trunk of its own there: numbers bought before it had its own project, and moving numbers when it adds or removes one, stay the open item at the end of briefs Q13.
- **The breaker's probe place** (contracts Q272). Once a breaker has been open for `BREAKER_RULE.OPEN_MS` (5 minutes), a plain `credentialFor` admits the next caller as the account's one probe, and the first sample on the account then closes or reopens the breaker. The keeper and `chooseTrunk` record no outcome on the key, so `orgOrigination` reads it with `credentialFor(orgId, vendor, { probe: false })`, which counts a half-open breaker as open and takes no probe place. After a quota failure, the trunks stay on the operator's project until work that reports its outcome on the key closes the breaker, such as a call's summary or delegation (`withFailover('llm.jobs', …, { orgId })`). So no call rings in a project whose credit may still be out. An `invalid` key never involves the breaker.

### Q35. What exactly does `GET /v1/dashboard` count?

**Design.** NF-21: a figure the API can't return is added to the API and to an MCP tool before it goes on a screen. The lists give no totals and take no dates (calls, chats), so a screen that counted pages itself could differ from what Claude counted.

**Reading.**

- **Period.** The last `days` days in the organization's time zone, today included, up to now. The span before it is the same days earlier and ends at the same time of day, so half a Wednesday is compared with half a Wednesday. "Now" figures (`*_now`, `scheduled`, `setup`, `documents`) ignore the period.
- **Calls** are incoming calls that were answered, by when they started. Archived calls count: archiving hides a call from the list, it doesn't undo it. Deleted calls don't exist to count.
- **Chats** count by when they began and only once their visitor wrote, as `/v1/chat/conversations` lists them. Replies, ratings and staff's part are those of the counted chats, whenever they were written.
- **Texts and emails** count single messages, by when they came or went. Spam, verification codes and what failed or bounced are left out.
- **The inbox** (`inbox.needs_action_now`) counts open conversations flagged `needs_action`, exactly those `/v1/inbox/conversations?needs_action=true` lists, so a snoozed one isn't counted until it comes back. `texts` and `emails` are the ones whose latest message is an unanswered text or email. The rest wait because of a voicemail, a message or a chat, which `messages.new_now` and `chats.waiting_now` count as well. How many are unread is left out: it differs per person, and every other figure is the organization's. Yuri asked for these counts on 29 December 2026; the row "Dashboard" in design 10.4 names them since pull request 229.
- **Appointments** count by when they were made, not when they take place. `to_approve_now` leaves out requests whose time has passed.
- **A voicemail** is a message, but no agent's: the agent couldn't pick up.
- **Permissions.** Each section follows the rule of the list it counts (`isRequestAllowed` on that route group) and is null without it. Agents' results need the calls' and the agents' permissions, because they name agents.
- All figures come from one repeatable-read snapshot, so they add up. The tables belong to other packages; this one only counts their rows.
- **Since the split by module**, each module's figures are read as that module, one after another in the same transaction, and added up in TypeScript. The old `messages` are calls.callback_requests taken on a call, calls.voicemails (with the urgency and callback of the request taken from the voicemail, if any) and chat.handoff_requests; a callback is asked for when `callback` isn't `none`. Facts are knowledge.facts (hours and closures), services appointments.services (a service deleted since shows no name), documents knowledge.docs and placed calls calls.tasks. A contact merged into another isn't counted.

### Q36. Who merges contacts, and what do the contact events carry?

**Design.** Port brief rule 6: contacts publish `core.contact.created.v1`, `.updated.v1`, `.merged.v1` and `.deleted.v1` with `{ contact_id, identities: [{ kind, value_norm }], merged_into_id? }`, so calls and chat set their own `contact_id` (the old triggers could not cross modules). The core baseline has `core.contacts.merged_into_id`; no route merges contacts.

**Reading.** `PgContactService.merge(tx, loser, winner)` moves the loser's identities to the winner (each stays primary only where the winner has none of that kind), sets the loser's `merged_into_id`, and publishes `merged` for the loser (the identities it gave) and `updated` for the winner (all its identities now). `updated` is published only when the identities change (phone or email added, changed or removed), not for a name, time zone, locale or block. Each event's version is the contact's row version after the change; `deleted` takes the next version, since a delete leaves the row's version where the last change left it. A merged contact leaves `/v1/contacts` and the dashboard's count, and can't be merged again. A route for merging is left to a later change. Since review item 27 (2026-12-29): a merge locks both contacts in ID order and points contacts merged into the loser earlier at the winner, so a chain is one step long; `/v1/contacts/{id}` answers a merged ID with 404 `not_found` whose detail names the contact it was merged into (as the list leaves merged contacts out), for GET, PATCH, DELETE and block, so a patch can never give a merged contact identities again; `ContactService.get` (other modules) answers the survivor for a merged ID; deleting a contact deletes the contacts merged into it first, with a `deleted` event each; making an identity the merge brought the primary is no conflict; and the organization purge clears `merged_into_id` before deleting contacts in batches.

### Q37. Which usage kinds does `/v1/usage` show?

**Design.** `billing.usage` keeps `voice_in_seconds`, `voice_out_seconds`, `transfers`, `sms_segments`, `mms`, `emails`, `ai_chat_replies` and `amd`, one row per source and kind (`source_module`, `source_id`); the API's kinds are `voice_in_seconds`, `voice_out_seconds`, `transfers`, `sms` and `amd`.

**Reading.** `sms_segments` is shown as `sms`; `mms`, `emails` and `ai_chat_replies` are left out of `/v1/usage` and `/v1/ops/usage` until the API lists them (a contracts change). Nothing is lost: the rows stay in `billing.usage`. Since AI credits (docs/briefs/W4-BILL.md, step 3) the API lists every kind that is counted; only `mms` is left out.

### Q38. How many agents may an organization have, and what does `paused` mean?

**Design.** [Billing design](../../../docs/design/billing-design.md), section 3: agents per tier, and after a downgrade "nothing is deleted".

**Reading.** Creating one more than the tier allows is refused with 403 `plan_required`; two made at once count one after the other, on the organization's row lock. When a tier with fewer agents applies, the oldest ones (by when they were made) keep working and the others answer `paused: true`: they can be read, changed and deleted, and the organization's first agent takes their calls and chats. Deleting a working one brings the next one back. `paused` is part of the ETag, so a change made on a page from before the tier changed answers 412.

### Q39. Which numbers are released after a downgrade, and when?

**Design.** [Billing design](../../../docs/design/billing-design.md), section 3: "Extra phone numbers keep working for 30 days, then they are released after two warnings." Section 4, after a trial: "Its number is kept for 14 more days in case it subscribes."

**Reading.**

- **Which.** The oldest numbers stay, as the oldest agents do (Q38), and the newest beyond the plan go. The emails name them and say how to keep another one: release the one that isn't needed.
- **Only ours.** A number in the organization's own account at the carrier is theirs. It doesn't count here and is never released.
- **When.** The days count from the daily look that finds the number, so from the first warning. The second goes out a week before the end. An organization that never paid has 14 days, any other 30.
- **After two warnings** is meant word for word: while an email can't be sent, the number stays, and a late second email still leaves its week.
- **When there is room again** in time, the number stays and nothing is left of the countdown.
- **Suspended** organizations keep their numbers until they are back or deleted. **Agreed plans** release nothing by themselves: an operator who lowers the number has talked to the customer.
