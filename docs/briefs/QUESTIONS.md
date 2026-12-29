# Questions: the briefs

Questions the design didn't answer while the integrator filled in and corrected the briefs after the review of 5 December 2026, with the reading chosen (AGENTS.md rule 9). The integrator or Yuri can overrule any of them.

### Q1. Must an agent read all of `packages/contracts`?

**Design.** The template in 20.8 says "Read first: AGENTS.md, packages/contracts (all), and design sections \<list\>". The package as merged is about 59,000 lines, most of them other interfaces' fakes and suites, and its README ("What to read") says not to read it whole (review defect 45).

**Reading.** The template here and every brief name the contracts files and the `QUESTIONS.md` entries the package needs, after the contracts README. This differs from the design's template on purpose. The design itself is not edited here: the wording proposed for 20.8 is "Read first: AGENTS.md, packages/contracts/README.md and the contracts files your brief lists, and design sections \<list\>", and it waits for Yuri's approval of a design change.

### Q2. What may P0-1 write outside `phase0/`, and what does "fixtures the fakes can replay" ask for?

**Design.** 20.2 gives P0-1 `phase0/`. The P0-1 card asks for "a traffic recorder that saves every webhook and sideband message as fixtures for the fakes". The P0-2 card has the integrator update the fakes in `contracts/` from the recordings. The fakes are in-memory implementations with test controls and load no file. The first brief said "Write nowhere else" and also asked for fixtures "the fakes can replay" (review defects 23 and 60).

**Reading.** P0-1 writes only in `phase0/`, with one exception that is already used: the `"phase0"` line in the root `workspaces` list (root `QUESTIONS.md` Q7). P0-1 never edits `packages/contracts`. "Replay" means that `phase0/src/replay.ts` returns a recording as the contracts' own types (`RawRequest`, `VoiceEvent`), which a test passes to a fake through the fake's test controls. Folding recordings into the fakes is P0-2, done by the integrator in a contract change request. The recording format, its folders and what is removed before anything is written are in `phase0/QUESTIONS.md` Q1 to Q3 and Q15, and the brief repeats the rules.

### Q3. Where may the keys for the phase 0 scripts be kept?

**Design.** The P0-1 card says nothing about keys. AGENTS.md says never to commit secrets. The design does not say whether a real key may be stored in GitHub, where every agent that can push a branch could read it.

**Reading.** Decided by Yuri on 8 December 2026 (review item 7): phase 0 keys stay only on the computer that runs the scripts, in `phase0/.env.local` or the shell. Production keys live only in the hosting platform's secret store. The only real keys GitHub may ever hold are test keys with a spending cap, in a protected GitHub environment that only `main` can read, which Yuri creates; until it exists, no real key goes into GitHub in any form, and no workflow uses one. AGENTS.md ("Where keys live") and the P0-1 brief say so.

### Q4. Do the F2 and F4 briefs ask for the fields the review proposed?

**Design.** The contracts already use three values on a managed account that design 14.6 and 14.7 give no column or route field for: the "may go past the allowance" switch (contracts `QUESTIONS.md` Q128), the outbound level and the per-call limit (Q65). The review also proposed other additions to design 8 and 10.4, each waiting for an answer from Yuri.

**Reading.** The F2 and F4 briefs ask only for what the design and the merged contracts require today. They do ask for the two credential columns of contracts Q5, which the review found do not depend on any answer. The F2 brief also asks for the columns and the table that the contract fixes after the review need (its request 4: contracts Q232, Q233, Q235, Q239 and Q241), because the merged contract suites already require the stored values. Yuri decided Q241 on 8 December 2026 (review item 21), and the other readings still await Yuri's answers. Yuri decided the per-call limit the same day (review item 47): design 14.3, 14.6 and 14.7 now carry it, so the F2 brief puts it in the spec for `billing_plans` and `billing_accounts`, and the F4 brief declares it on the catalog's plans and on the managed-account route (contracts Q196). The briefs do not ask for the other two managed-account fields or for any other proposed addition: each is an added column or an added optional field, so it can follow as a change request without breaking the frozen schema or the OpenAPI document. Until then calls stop at the allowance for every managed organization, as the merged limits rules have it. This reading awaits the owner's answer to review item 49.

### Q5. Which packages wait for phase 0, and which rows does the P0-1 brief still ask for?

**Design.** 20.1 row 10 says no agent waits for phase 0, and the H1 card opens the Ultravox, ElevenLabs, Telnyx and turbopuffer accounts before Wave 3. The design's principle 3 and its roadmap put the smoke tests of the fallback vendors in phase 0. The review asked Yuri whether to hold the phone-path packages and whether to open the three accounts now.

**Reading.** The build plan stands: the briefs hold no package for phase 0, and the P0-1 brief asks for the fallback vendors' scripts when their accounts are open, before Waves 3 and 4. The integrator does not start the fallback adapters early. This reading awaits the owner's answers to review items 1 and 2.

### Q6. Who builds the `/v1/webhooks` routes?

**Design.** 10.4 lists webhooks ("CRUD; delivery log and replay"), and the catalog declares seven routes for them. W1-EVT's card builds the delivery side ("outgoing webhooks with Standard Webhooks signatures, 72-hour retries and a payload copy per delivery") and owns `webhook_endpoints` and `webhook_deliveries` (packages/db `SCHEMA.md`), but no card names the routes. W5-API's card gives whatever 501s remain to their owners, assigned by the integrator. Phase 5 of the roadmap is when customers get outgoing webhooks (17).

**Reading.** W1-EVT builds the seven routes in Wave 1, because it owns both tables and its delivery tests need endpoints. When customers see them is still the roadmap's phase 5 (17). Under `DR-Act-As` they stay read-only (contracts `QUESTIONS.md` Q242).

### Q7. Who keeps a trunk's termination password?

**Design.** 7.3 gives trunks termination credentials, and 12 rotates them monthly. 8 gives `trunks` no column for a password. Contracts `QUESTIONS.md` Q9 has `drv ops prepare` and a monthly rotation job make the password, kept envelope-encrypted with the `KeyWrapper`, and leaves open whether W1-CRED or W1-FAIL owns it (review finding V01). 6.2 lists no rotation job.

**Reading.** W1-CRED owns it, because it already owns the `KeyWrapper` and every other stored secret (7.5). It keeps the password in a table of its own keyed by trunk, encrypted as an envelope, never in a `trunks` column; it builds the rotation job (at least every `TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS` days); and it proposes, by contract change request, the interface through which `prepare` (W1-FAIL) and `ensureTrunk` store a new password and the dialer (W2-DIAL) reads it back. Nothing dials out through a termination before Wave 2, so the change request comes first and the storage can follow in a later pull request.

### Q8. Who writes the first rows of `vendor_bindings`?

**Design.** 7.2 gives each dependency one row, which `adapterFor` reads, and 7.1 and 7.4 give each dependency's adapters and their order. F2 created the table with no rows, and F5's lookup answers `no vendor binding` for a dependency without one. No card writes the first rows.

**Reading.** The integrator does, in a migration in `apps/server/migrations/`, when it wires the adapter lookup into the roles (STATUS.md, F5's row). Each row lists 7.1's whole order, with the live adapter `live` and the others `coded`, and mode `auto`, except `manual` for `carrier.numbers` and `payments` (`MANUAL_ONLY_DEPENDENCIES`). The lookup skips an adapter in the order that no build codes yet, so a later fallback needs no new row; `prepare` (W1-FAIL) makes one Ready. A dependency gets its row once its live adapter is coded, and the insert never replaces a row that exists, so it can't undo a switch. The adapter IDs are those the contracts fix (`EngineId`, `CarrierId`, `BlobStore.id`, `SearchIndex.id`, `DocumentExtractor.id`, `BillingProviderId`) and, where the contracts leave them open, those the briefs name, such as `openai`, `cohere` and `voyage` for embeddings (W1-SUPB). W1-FAIL's tests write their own rows.

### Q9. Who serves `/v1/messages`?

**Design.** W1-API's card lists messages among its routes, and W1-APPT's card builds "messages (with callback requests creating tasks through the TaskService interface)" and the endpoints. `messages` is W1-APPT's table (packages/db `SCHEMA.md`), and `MessageService` (contracts `src/domains/messages.ts`) has only `takeMessage` and `get`: nothing another package could list or change a message through.

**Reading.** W1-APPT serves `listMessages` and `patchMessage` (10.4 "Messages": list; update status), as the owner of the table, so no package writes into another's table (AGENTS.md rule 5). W1-API builds no message route.

### Q10. Which routes that no card names does W1-API build?

**Design.** 10.4 gives calls "archive; delete" and the operator "Usage and costs" (`GET /v1/ops/usage`) and "Audit" (`GET /v1/ops/audit`). W1-API's card names "calls (list, detail, recording URL)" and "/v1/ops/orgs, jobs, calls, health", and no other card names these four routes. W5-API's card gives the 501s still left to their owners.

**Reading.** W1-API builds all four in Wave 1: it owns the calls, usage and audit routes of `/v1`, and the operator's two read the same tables across organizations. Archiving sets `calls.archived_at` (contracts Q252). The operator's usage shows quantities only, as `OpsUsageSchema` does: costs come with Wave 4's cost ledger.

### Q11. Where does `/v1/ops/health` find the running copies?

**Design.** 10.4 "Health": `GET /v1/ops/health` shows "copies, leases, queue depth, versions", and the catalog's `HealthSchema` gives each copy's ID, role, runtime, version, start and last sighting. Section 8 has no table of running copies, and the parser role never reaches the database (7.7).

**Reading.** W1-API keeps a platform table of its own, written by a heartbeat it exports: each edge and runner copy writes its row when it starts and refreshes `last_seen_at` on a short interval, and the route lists the copies seen within a few intervals. The integrator starts the heartbeat in `apps/server` with the copy's role, runtime and version. Parser copies aren't listed, since the parser has no database; W1-OPS's probes and the parser checks cover it (13.4). Leases are counted from `call_state` (held: a holder whose `lease_until` is ahead; lapsed: a holder whose `lease_until` has passed), and the queue depth is each queue's `ready` count from `jobs.metrics()` (packages/jobs).

### Q12. How does the operator hang up a call?

**Design.** 10.4 "Calls": `POST /v1/ops/calls/{id}/hangup`. The runner (W1-RUN) holds each live call, and hangs up when an `end` command is queued, as the agent's `endCall` does (9.1; 10.3; contracts `CallCommands`).

**Reading.** W1-API's handler finds the call with `withPlatform`, then queues an `end` with the operator's reason through `CallCommands.endCall` (`domain(services, 'calls')`, W1-RUN's) in the call's organization transaction, with a `CallContext` built from the `calls` row, and answers 202. The runner then ends the call as it ends any other, so one writer settles it. A call that has ended (`ended_at` set) answers 409, and an unknown ID 404. Until the runner's service is wired, the route answers 500 (`ServiceNotWiredError`).

### Q13. Which trunk is a number bought on, and with which text URL?

**Design.** `Carrier.buyNumber(e164, trunk, smsUrl)` (10.6) takes a `TrunkRef` and the URL the carrier sends texts to. 7.5 "Trunks": "An organization's own OpenAI project needs its own trunk, because the project ID is in the SIP address. On an organization's own Twilio account, its trunk, termination credentials and numbers are created there." `drv ops prepare carrier` (W1-FAIL) makes the platform's trunks (7.3), and contracts Q250 leaves who creates the others to the briefs. (Since 9 December 2026 the runner's job makes the platform's trunk at a live carrier, as `prepare` readies only fallbacks: apps/server QUESTIONS.md Q12.) Carrier webhooks arrive at `/hooks/{carrier}/{routeToken}/{kind}` (10.1).

**Reading.**

- On the platform's carrier account with the platform's OpenAI project, a number goes on the platform's trunk at that carrier: the `trunks` row with `org_id` null and the default credential. When there is none, buying answers 503 and the log tells the operator to set `VOICE_PLATFORM_TRUNK_NAME` on the runner, whose job makes it (apps/server QUESTIONS.md Q12).
- An organization with its own OpenAI project, or its own carrier account, gets a trunk of its own. W1-API creates it with `ensureTrunk` before the organization's first number, in the account the number is bought in, named from the organization's ID, and writes the row with `org_id` set once `ensureTrunk` succeeds; `ensureTrunk` patches a trunk of the same name, so a retry is safe. Its origination is each coded `voice.inbound` adapter's `sipUri` for the organization's engine credential, in the binding's order, and its disaster recovery URL is the platform trunk's (the safety net, 9.1). It has no termination until the dialer needs one (W2-DIAL; contracts Q244).
- The text URL is `{VOICE_PUBLIC_ORIGIN}/hooks/{carrier}/{routeToken}/sms`, with the API kit's `VOICE_PUBLIC_ORIGIN` (#62) and the route token of the credential whose account holds the number. Without that setting, buying answers 503.
- Moving an organization's numbers when it adds or removes its own OpenAI project later is open, for the integrator with W1-CRED.

### Q14. What do the retention purge and the organization purge delete, and when?

**Design.** 12 "Retention": recordings 90 days; transcripts, turns and summaries 1 year; usage, ledger and invoices 7 years; consents in use plus 3 years; do-not-call entries 1 year; knowledge documents until the organization deletes them; "A nightly job purges what has expired". W1-API's card has the retention purge job. 6.4: a deleted organization's "Voice data is purged after its retention period", and 7.7 "Organization purge" gives the steps. Contracts Q192 leaves who runs the organization purge, and how it reaches each package's rows, to the integrator.

**Reading.**

- The nightly retention purge is W1-API's for the call content in F2's tables: recordings (the object, then `calls.recording_key` set to null), turns and summaries, and usage past 7 years. Each later owner purges its own tables on the same schedule: consents and do-not-call entries W2-CONS, the ledger and invoices Wave 4's owners.
- The organization purge is W1-API's too, as the card's purge job and 6.4's lifecycle. It starts once an organization the kit deleted (`kit_status` `deleted`) has been deleted for its transcript retention, the longest period of its call content (`transcript_retention_days`, or 1 calendar year), counted from `kit_status_at`. It follows 7.7's order: the `deletions` row as `running` with its log entry (contracts Q245); the organization's index spaces in every search index; its objects, prefix by prefix in every store, in a loop until a pass deletes nothing; its rows in batches with `withPlatform`, in every organization table the database's catalog lists, children before parents, so a table added later is covered too; the index rebuild; and the record `verified` with each store's counts. It keeps the organization's `usage`, kept 7 years (12), and its `deletions` record. What becomes of the `orgs` row, which `usage` references, is the builder's to record.
- It drops W1-KNOW's index spaces, so it comes in its own pull request after W1-KNOW's first one, and W1-KNOW's brief names its spaces, generations and index rebuild.

### Q15. Which package builds the operator's search index routes?

**Design.** 10.4 "Operator endpoints", "Search index": `GET /v1/ops/search-index` (the active adapter, each organization's generation and counts, outbox lag) and `POST /v1/ops/search-index/orgs/{id}/resync`. W1-KNOW's card builds the index outbox, the generations and the drift job, and no card names the two routes.

**Reading.** W1-KNOW builds both in Wave 1, since it owns everything they read: the active `search.index` binding, `kb_index_state` and `kb_index_outbox`. Resync queues the rebuild of one organization's index from the database and answers 202, as the catalog declares. While Postgres is the active index there is nothing to rebuild, because it searches the tables themselves; the builder records what the route does then.

### Q16. Does the parser's private endpoint appear in `/v1/openapi.json`?

**Design.** 7.7 "Parser service": the `parser` role serves "a private endpoint taking one file", reached over the private network. 10.8: "Every route is declared through `@hono/zod-openapi` and appears in `/v1/openapi.json`", and the edge routes only `/v1`, `/hooks`, `/mcp`, `/tools` and `/healthz`.

**Reading.** No. 10.8's rule is about the API the edge serves to UIs and integrations, and the parser's endpoints are neither: only the `local` `DocumentExtractor` and `GreetingConverter` call them, from inside the service. W1-PARSE still declares them with `@hono/zod-openapi` in its own app, so they are typed and checked, and documents them in its README; they never join the edge's `/v1/openapi.json`, and the edge never routes them.

### Q17. Where do staff, availability rules and a contact's keypad PIN come from?

**Design.** W1-APPT's card builds availability rules and PIN verification; section 8 has `availability_rules` and `contact_pins`, whose lock only staff setting a new PIN lifts (`packages/db/SCHEMA.md`); `findOpenings` and `/v1/appointments` name a staff member. 10.4 lists no route for staff, for availability rules or for a PIN, and contracts Q242 has a contact's `PATCH` set its PIN, which `ContactPatchSchema` doesn't carry.

**Reading.** Decided by Yuri on 9 December 2026: all three are added (design 10.4, "Staff and availability" and "Contacts"). `/v1/staff` and `/v1/availability-rules` (list, create, get, patch and delete) are in the facts group (`voice.agents.manage`; read and write under `DR-Act-As`, as for the other facts). `PUT` and `DELETE /v1/contacts/{id}/pin` are in the contacts group, and `DR-Act-As` may make both, as corrections of a contact (contracts `ACT_AS_WRITES`, Q242). The PIN is written and never shown, and setting one lifts its lock. The integrator declared the routes in the catalog (`catalog/v1/org.ts` `staff` and `availabilityRules`, `catalog/v1/outbound.ts` `putContactPin` and `deleteContactPin`), and W1-APPT implements them with the functions it already has (`src/availability.ts`, `src/verification.ts`). An availability rule's `day`, `starts` and `ends` follow the opening hours: a weekday name, and `ends` 00:00 for midnight at the end of the day.

### Q18. Who answers the carriers' webhooks, and the webhooks of vendors without an adapter yet?

**Design.** W1-SETUP's card has the "Webhook handlers in 10.1". 10.1 lists the engines' webhooks (OpenAI, Ultravox, ElevenLabs) and the carriers' (Twilio's `sms`, `call-status` and `amd`, and Telnyx's), each idempotent on the provider's event ID. Phase 1 codes GPT-Live and Twilio; the Ultravox, ElevenLabs and Telnyx adapters come in phase 3 (17). A carrier's events belong to other packages: a leg's status to the dialer (W2-DIAL; 9.2), text segments to the limits (W1-LIM; 14.5), and a reply to a text to consent (W2-CONS; 11.3 "Opt-out").

**Reading.**

- W1-SETUP serves every route of 10.1, which the API kit's call route catalog declares (#93). One handler is written against `VoiceEngine` for every engine route, and one against `Carrier` for every carrier route, each with the adapter the route names. A route whose vendor has no adapter registered answers 404, as an unknown route token does, so phase 3 adds adapters without changing W1-SETUP.
- W1-SETUP passes each carrier event to its owner's service and keeps nothing of its own: `call.status` to `DialerProgress.report`, and only through the credential the dialer placed that leg with (contracts Q174); `amd` answered with the adapter's own response; `sms.status` to `BillingLimits.countTextSegments` once the segments are known; `sms.received` to `ConsentService.record` as a withdrawal (channel `sms`, purpose `any`, source `message`) when the whole text is an opt-out word: STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, ARRET or ARRÊT, in any case, with spaces around ignored. Any other text is dropped, logged without its body, because phase 1 has no inbox. Recording an opt-out the person may not have meant is the safe side: it only stops calls and texts until they agree again.
- Engine events that arrive by webhook (Ultravox's call events, ElevenLabs' post-call webhook) reach the runner through `CallHandoff.deliverEvents` (contracts Q260).

### Q19. Do opening hours ever refuse a call?

**Design.** W1-SETUP's card and 6.2 have call setup check "block, minutes and hours". IN-7 lists every refusal: a blocked caller (603), a number not served (404), and an organization out of minutes or suspended (to its safety net, IN-10). No section says what happens to a call outside the opening hours.

**Reading.** No. IN-7 names every refusal and the hours aren't one, so a call outside the hours is answered like any other. The hours check feeds the instructions: whether the organization is open now and when it next opens (`KnowledgeService.openingHours`, in the organization's time zone), so the agent says it is closed, answers what it can from the facts, and offers to take a message. An organization that wants calls refused after hours would need a new setting and a design change, for Yuri.

### Q20. Which refused calls leave a call row?

**Design.** IN-7 and 9.1 give the refusals. 8 `calls` holds "one row per call", and its `agent_id` is required. 10.4 lists calls and IN-8 gives each an outcome, but no section says whether a refused call is one.

**Reading.**

- A number not served (404) leaves no row: there may be no agent to name, and the call isn't the organization's.
- A blocked caller (603), and a call passed on because the organization is out of minutes or suspended (503), leave one row, so the organization sees in its calls what it missed and why: `status` `ended`; `outcome` `blocked`, or the limits' own reason (`suspended`, `out_of_minutes` or `cap_reached`: `InboundLimitReason` in contracts `src/domains/billing-limits.ts`); `ended_at` equal to `started_at`; `billed_seconds` 0; and no token. The row is written in the transaction that decides the refusal, which raises `call.ended` (with that outcome and 0 seconds) and never `call.started`, since the call never began. The row's `engine` and `engine_call_id` also make a retried webhook answer the same refusal (10.1).
- A refused call is never counted (contracts Q261) and is never handed to the runners.

### Q21. When is the call row written, and what if the engine's answer fails?

**Design.** 9.1 steps 3 to 5: the edge writes the credential, the checks, the call row and the token, accepts with the plan, then writes the attach job. 6.3: the tool server checks the token on every request, and contracts Q259 has it read the token's call. Contracts Q7: `answer` can come back `ok: false`.

**Reading.**

- The call row is written as `ringing` and committed before `answer`, so the tool server finds the call as soon as the engine starts and calls a tool, and the runner finds it when the hand-over arrives. Holding a transaction open across the engine's answer would keep a connection busy for a vendor's round trip and would hide the row from both.
- On `ok`, one transaction records the answer (`status` `in_progress`, `answered_at`), raises `call.started` and hands the call over (`CallHandoff.handOff`, contracts Q258), so the runners see the call only once it was answered.
- On `ok: false`, the row ends as `status` `failed`, `outcome` `engine_failed`, with `ended_at`, and raises `call.ended` (0 seconds, never `call.started`); the engine gets a health sample (7.3); and the webhook answers `reject(call, PASS_ON)`, so the carrier tries the next engine or ends at the safety net (IN-10). A call that a fallback engine then answers is a new row, on that engine.

### Q22. Which statuses does `call_commands` take?

**Design.** 8 has `call_commands` with a status, and 10.3 has the transfer and end tools queue a command. F2 created the table with the default `pending` and an index on `pending` rows, before the contracts named the statuses: `queued`, `running`, `done` and `failed` (`CallCommandStatusSchema` in `src/domains/calls.ts`; contracts Q148 and Q149).

**Reading.** The contracts' four. An integrator migration (`20261209220000_db_call_commands_status.sql`) moves any `pending` row to `queued`, makes `queued` the default, adds a check that allows only the four, and replaces the index with one on the open commands (`queued` and `running`), which the runner reads in order. Nothing had written commands yet. W1-TOOLS queues them through W1-RUN's `CallCommands`, and only the runner moves them on: `running` while a transfer waits for its outcome, then `done` or `failed`.

### Q23. Which failure kind does a leg that failed before ringing report?

**Design.** 9.2: before ringing, the dialer moves an attempt to the next route, and the route's breaker counts the failure (7.3). `LegProgress` `failed` (contracts `src/domains/dialer.ts`) carries the SIP code and a `VendorFailureKind`, but the engine's `failed` event and the carrier's `call.status` carry only the SIP code, and no section maps one to the other. Contracts open item Q12 leaves the mapping to W1-RUN, W1-SETUP and W2-DIAL.

**Reading.** In Wave 1 both reporters, the runner for an Out-A leg and call setup for an Out-B leg, pass the SIP code as received and `failure` null, so no early SIP failure counts toward a breaker, or marks a credential invalid as `auth`, on a guess. Outbound calls are phase 2, the dialer is a fake until W2-DIAL, and phase 0 records which codes the trunk and the engine actually send (20.1). Before outbound calls go live, the integrator adds one mapping to the contracts from phase 0's recordings, with W2-DIAL, and both reporters call it, so they never differ.

### Q24. Where does the safety net run, and how does a trunk in an organization's own Twilio account reach it?

**Design.** 9.1: when every origination address fails, Twilio requests the trunk's disaster recovery URL, "a Twilio Function hosted at Twilio", which looks the dialled number up "in a small map that Voice keeps in Twilio (Sync or the Function's environment)". 7.5 "Trunks": an organization with its own Twilio account has its trunk and numbers created there. Twilio signs each request with the auth token of the account the trunk is in, and a `protected` Function accepts only requests signed for its own account. No section says how many Functions there are.

**Reading.** One Functions service, with its own Sync service, in each Twilio account that holds Voice's trunks or numbers: the operator's (`env:twilio`) and each organization's own. Its functions are `protected`. One Function in the operator's account would have to be public to answer trunks in other accounts, and would then hand anybody who asks the map's backup numbers and accept made-up voicemails. W1-SAFE's job deploys each service, redeploys it only when the Function's code changes, and points every trunk in the account at its URL with `ensureTrunk({ name, disasterRecoveryUrl })`, writing the same URL in `trunks.disaster_recovery_url`; W1-API's copy of the operator trunk's URL onto a new trunk (Q13) is corrected for a trunk in an organization's own account within a minute. A forward that fails or isn't answered within 30 seconds continues as a voicemail, a voicemail lasts at most 2 minutes, and the Function never forwards to a number in its own map. Phase 0's `disaster-recovery` check and the monthly staging drill (16, "Safety net") confirm what 9.1 marks *(verify)*.

### Q25. What is in the safety net's map, and when is it pushed?

**Design.** 9.1: "The map holds only numbers, modes and languages, and is pushed whenever an organization changes them." 8 `orgs` has `safety_net_mode` (`forward`, `voicemail` or `message`), `backup_number` and `locale`. 13.4 lists "the safety-net map sync" among the dead man's switches.

**Reading.** One Sync map item per number the account holds, keyed by its E.164: the mode, the backup number and the language, `fr` for a locale starting with `fr` and `en` otherwise. A job every minute works out each account's map from the database, compares it with what it last pushed, and writes only the items that changed, so a change reaches Twilio within a minute without W1-SAFE hooking into another package's transaction. Once a day it rewrites every item. A number not in the map, or a map that can't be read, gets the message in English then in French and a voicemail. The job records when each account's map was last confirmed, which W1-OPS's dead man's switch reads once its contracts exist.

### Q26. How does a safety-net voicemail reach Voice, and how is it imported only once?

**Design.** 9.1: "A job imports the recordings into Voice as `messages` once Voice is back." Contracts Q266: `recordVoicemail` stores a new message every time it is called, and W1-SAFE's `safety_net_voicemails` row, unique on `(carrier, carrier_call_id)`, stops a second import.

**Reading.** The Function adds an item to its account's Sync list when a recording is ready, from Twilio's recording status callback, with the call's SID, the dialled and calling numbers, the recording's SID and its length, and no URL Voice would follow. The import finds the organization by the dialled number, inserts or finds the row, downloads the recording by its SID from the account's own API, stores it at `orgs/{org}/voicemails/{vm}/recording.{ext}`, then, in one transaction that locks the row, calls `recordVoicemail` and sets `message_id` only if the row has none, and after that commit deletes the item and the recording at Twilio. Each step can be repeated after a crash. A recording for a number Voice doesn't know stays at Twilio for the operator. Voicemail recordings follow the organization's recording retention, purged by W1-SAFE as W1-API purges calls' recordings. Whether staff can play one is Yuri's (contracts open item Q266).

### Q27. When does the safety net page a person?

**Design.** 13.4: pages go to a person "only when callers are affected (a fast SLO burn, a failed probe twice in a row, the safety net taking calls, a dead man's switch)". IN-7: an organization that is out of minutes or suspended is passed to its safety net on purpose.

**Reading.** The Function adds an item to its account's list for each call it takes. After each pass, the import logs one operator alert, an error line with a fixed message naming the organization and the count, for the calls the safety net took for it, and never a caller's number. A call that call setup passed on because of the organization's limits (a refused `calls` row of the same organization, `suspended`, `out_of_minutes` or `cap_reached` (Q20), from the same caller, started within a minute before) is counted in a warning line for the daily digest instead, since nothing is broken. An outage that stops Voice itself is caught first by W1-OPS's probes; the line then records, once Voice is back, what the safety net took meanwhile.

### Q28. How does the Voice UI get the generated API client?

**Design.** 10.9 "Contract": the Voice UI uses `@devresponse/voice-api-client`, generated from `/v1/openapi.json`. AGENTS.md rule 6: the client is never committed by a pull request; the merge bot regenerates it on `main`. The package is private, and `devresponseapps` is another repository. Check 0 built it there as a workspace package.

**Reading.** W1-UI vendors it: a workspace package in `devresponseapps` holding a byte-for-byte copy of `packages/api-client/package.json` and `packages/api-client/src/` from one commit of Voice's `main`, with a pin file naming that commit and each file's SHA-256, a script that copies a new commit, and a CI step that checks the hashes. A change to Voice's API reaches the Voice UI as a pull request in `devresponseapps` that moves the pin, so a screen never builds against an API that isn't merged, and the copy can't be edited by hand without CI noticing. Publishing the package to a registry would need a registry token in GitHub, which no workflow holds yet (AGENTS.md "Where keys live").

### Q29. How does the Voice UI hold the Voice token?

**Design.** 10.8 "Sign-in for the Voice UI": the Voice UI's server exchanges the kit session for a 15-minute Voice token "and hands it to the page, which keeps it in memory and repeats the exchange before expiry". Spec `kit-token.json` rule 7 (counting from 0): the session grant takes the cookie's value as `session_token` and an `organization_id`, and refuses an impersonated session with `invalid_grant`.

**Reading.** The organization is the one the kit shell has active. The page gets its token from the server's first render and renews it through a server action or a same-origin route that refuses cross-site requests, and keeps it only in memory: never in local or session storage or a cookie, so a script injected into another app under the shared cookie domain can't read a stored copy. Voice menus follow the token's scope, which is what the API enforces. An `invalid_grant` shows a message and no Voice data, and is never retried in a loop.

### Q30. Where do the SLO metrics go, and what reads them?

**Design.** 13.4 sets six SLOs over a month and alerts on each one's error budget by burn rate. 20.5 gives W1-OPS "OpenTelemetry setup; SLO metrics; ... `/v1/ops/slos`; alert rules as code". 7.1's table has "Monitoring: One provider; OpenTelemetry export to another; Configuration". Contracts Q269: packages record through core's helpers, and W1-OPS registers the SDK and decides where the data points go.

**Reading.** Voice keeps its own copy of the SLO metrics in its database. Each edge and runner process exports every minute, with delta temporality, into a platform table of W1-OPS: one row per minute, metric and attribute set, written insert-only so copies never lose each other's counts, rolled up into hours after a few days and kept 13 months. `/v1/ops/slos` and the burn-rate rules read only that store, so the SLOs and the pages don't depend on a monitoring provider's query language or its uptime. When the standard `OTEL_EXPORTER_OTLP_*` variables are set, the same metrics and the traces also go to the monitoring provider by OTLP, for dashboards; nothing reads the provider back, so changing it stays configuration (7.1). A process that crashes loses its last minute; a clean stop exports it. The parser role has no database and records no SLO metric, so it gets the OTLP export alone.

### Q31. How does a page reach a person before the paging tool is chosen?

**Design.** 13.4: "One paging tool. Pages go to a person only when callers are affected (a fast SLO burn, a failed probe twice in a row, the safety net taking calls, a dead man's switch). Everything else goes to a daily digest." The paging tool and the status page are H1's, a human task, and nobody has picked them yet.

**Reading.** A page is an email, sent through the `email` dependency with `withFailover`, so the fallback mailer carries it when the first is down, to addresses in W1-OPS's settings: the paging tool's email address once Yuri picks one, the on-call person's until then. Code never names the tool. A page goes out when an alert fires and when it resolves, under a subject that stays the same for one alert, and names the runbook. The digest goes the same way to its own addresses. The evaluator runs on a timer in the runner copies, one at a time, not as a pg-boss job, since the queue's age is one of the switches it watches; and when a heartbeat URL is set, it requests it after each run in which every page went out, so the paging tool's own heartbeat check pages a person when Voice can't evaluate or send at all. The status page and the email to the affected organizations stay steps of the incident runbook for a person.

### Q32. Where do probe calls go, and what do they check?

**Design.** 13.4: "A real call from a test number to a test organization every 5 minutes on the live path, and hourly on each Ready fallback. It checks the greeting, one tool and the hang-up." Contracts Q270: the carrier places the call and runs a short script, and the prober learns what the agent did from Voice's own records.

**Reading.** The test organization is made in the kit like any other and set up through Voice's API by the operator: an agent, a number on the live carrier, a knowledge document that holds a passphrase, safety-net mode `message`, and managed terms that cover the probes. A probe is placed from a number of the operator's own account that no organization holds, on the active carrier adapter, with a script of about 30 seconds: a pause for the greeting, a question only the knowledge document answers, a pause for the answer, a goodbye. One probe runs at a time. Once the carrier reports the call over, W1-OPS reads the test organization's `calls` and `call_turns` rows: the call reached Voice (matched by its numbers and time, since the carrier's call ID isn't the one Voice records), the agent spoke first (the greeting), the agent's answer holds the passphrase, which only the knowledge search tool can give (one tool), and Voice recorded the end (the hang-up). Probes of a Ready fallback engine wait until one exists, in phase 3, with the question of how a probe call reaches it.

### Q33. What do the probe calls and the API checks feed?

**Design.** 13.4: "Results feed the breakers, where three failed in a row open the platform account's breaker (7.3), and the switch-back screen." "API checks against each vendor run every minute." Contracts `HealthSample.probe`; Q195.

**Reading.** Both record health samples with `probe: true` on the platform account. An API check runs `check()` on every adapter that some dependency binds at Ready or Live, once a minute, and records a sample for each such dependency; Coded adapters aren't checked. A probe call that was never placed or never answered records a failed sample on the `carrier` adapter that placed it; one that was answered but failed a check records a failed `voice.inbound` sample on the engine its call ran on, as `unavailable`; one that passed records a passing sample on both. A call can't tell the engine's fault from Voice's own, and the engine's API check can, so the runbook reads the two together. W1-FAIL resets the count of failed probes on any passing probe, so a fault that only probe calls see opens no breaker by probes alone; it pages after two failed probe calls. `GET /v1/ops/probes` lists the probe calls of the last 24 hours, with the first check that failed (`failure`, a field the catalog gained for it).

### Q34. When does an SLO's burn page?

**Design.** 13.4: "Alerts on the burn rate of each SLO (fast burn pages, slow burn goes to the digest)." The design gives no rates or windows.

**Reading.** The multiwindow burn rates of Google's SRE workbook, for a month's budget. A page when 2% of the budget burns in an hour (a burn rate of 14.4 over the last hour and over the last 5 minutes) or 5% in 6 hours (6 over 6 hours and over 30 minutes); the digest when 10% burns in 3 days (1 over 3 days and over 6 hours). A page also needs at least 3 bad events in its long window, so at the pilot's volume one failed call doesn't wake anybody; a real outage still pages through the probes, two failed in a row. An alert resolves after its condition has been false for 5 minutes in a row. The numbers are constants in `modules/ops/observability`, for Yuri to change.

**Decided** (Yuri, 9 December 2026, item 13 of the open decisions after Wave 1): as read.

### Q35. Do probe calls count in the SLOs?

**Design.** 13.4's availability SLOs count "inbound calls". Probe calls are real inbound calls on the live path, and the runner can't tell one from a caller's.

**Reading.** They count, as the runner records them like any call. At 288 a day they will be most of the pilot's calls: that keeps the availability SLOs meaningful at low volume, but dilutes a fault that only real callers meet, such as one organization's settings. Leaving them out would need an attribute on `voice.inbound.calls` for probes, a contracts change, and the runner knowing the test organization. Yuri decides; until then they count.

**Decided** (Yuri, 9 December 2026, item 7 of the open decisions after Wave 1): probe calls stay every 5 minutes and count in the SLOs during the pilot, at about 8,640 calls and roughly US$475 a month for both legs, against the design's US$150 to 200 for probes, paging and the status page together. Yuri decides again before production, when real calls outnumber the probes.

### Q36. How are the queue and WAL switches measured, and what of an environment without them?

**Design.** 13.4's dead man's switches include "pg-boss's queue age" and "WAL-G's last archived segment"; contracts `DEAD_MANS_SWITCHES` gives both to W1-OPS, reported every minute.

**Reading.** `job_queue` reports the largest `oldestReadySeconds` among `jobs.metrics()`, in milliseconds: 0 when nothing is ready, and pg-boss's null, a queue its monitor hasn't counted yet, as nothing measured, not as 0. `wal_archive` reports the age of `pg_stat_archiver.last_archived_time` by the database's clock. Both are reported by the evaluator's timer, not by a pg-boss job, so a stuck queue can't silence its own switch. An environment that doesn't run a switch's work, such as local runs and CI without WAL archiving, or a staging without backups, names those switches in a W1-OPS setting, and the evaluator leaves them out. A switch with no row at all fires once the evaluator has run for its `staleAfterMs`.

### Q37. How do log lines reach the rules, and what goes in the digest?

**Design.** 13.4 "Detection" lists the parser's kills, restarts and `parse_limit_exceeded` failures, and vendor signals (breaker openings, 429s, credentials turning invalid), for the digest. Several packages already raise operator alerts as error lines with fixed messages, which their briefs say W1-OPS's rules watch: W1-SAFE's (briefs Q27), W1-FAIL's "paging the operator", W1-KNOW's `knowledge.deletion_overdue`.

**Reading.** W1-OPS exports a tap for the logger's `write` option, which the integrator puts on each role's logger. It passes each line through unchanged and counts warning and error lines by message, keeping nothing of a line but its level and message, with a bounded number of distinct messages per process and the rest counted as `other`. The counts reach the evaluator through W1-OPS's own metric in the same store. A page quotes the message and the count, and the lines stay in the host's logs. Two log rules page: W1-SAFE's calls for numbers Voice doesn't hold and W1-FAIL's breaker whose new work couldn't move. The safety net's other calls page from the `safety_net` count in `voice.inbound.calls`. The digest lists every other error and warning message with its count, slow burns, single failed probes, failed API checks, automatic switches, 429s from `vendor_health`, credentials turning invalid, dead-lettered jobs, documents failed by their error code (the parser's kills and limits, from `kb_docs` as the schema spec gives it), and what is off for lack of a setting.

### Q38. Which part of W2-TASK is built for the pilot, and what does a task do before outbound starts?

**Design.** 20.5, "Start with Wave 1, for the pilot": "W2-CONS in full, and the held-callback half of W2-TASK: `call_tasks`, the `TaskService` that `takeMessage` creates callbacks through, and the staff's view of them. Until outbound is released, every callback is held for the staff (`staff_will_call`). [...] Scheduling, retries, expiry, auto-callback, booking reminders and the dialer stay in Wave 2."

**Reading (integrator, 9 December 2026).** W2-TASK builds the whole `TaskService` now, with `call_tasks` and the four `/v1/call-tasks` routes: the contract suite defines every method, and the attempt methods only change W2-TASK's own rows, which nothing calls until W2-DIAL exists. Booking reminders, the dialer and the inputs it gathers for mayCall wait for Wave 2. The service asks mayCall through a function the server passes in (contracts Q113, Q160, Q231). In Wave 1 the server passes a stand-in that answers `outbound_disabled` with no next time for every task, which the rules engine would answer anyway, since nothing sets `orgs.outbound_enabled_at` before Wave 2. So every callback is held and its message says `staff_will_call`, `POST /v1/call-tasks` answers 422 `not_callable` with the reason `outbound_disabled`, and nothing dials. Staff close a held callback they made themselves with `POST /v1/call-tasks/{id}/cancel`. In Wave 2 the integrator passes W2-DIAL's gatherer over W2-RULES's mayCall instead, with no change to W2-TASK.

### Q39. How are the do-not-call HMAC keys set and rotated?

**Design.** 8 `do_not_call`: "HMAC-SHA-256 with a secret key, because a plain hash of a phone number can be reversed by trying every number". 20.5 W2-CONS: "HMAC key rotation tested". Contracts Q162: entries and scrubs keep their key version, and lookups try every key, newest first.

**Reading (integrator, 9 December 2026).** `DO_NOT_CALL_HMAC_KEYS`, W2-CONS's own variable, read by the edge and the runner and required by both: one or more `kid:secret` pairs separated by commas, newest first, written as `CALL_TOKEN_KEYS` is (a kid of 1 to 64 letters, digits, `_` or `-`; a secret of at least 43 base64 characters, such as `openssl rand -base64 32` prints; no kid twice), but with no limit on how many. The first key makes every new HMAC, a lookup tries every key, and each `do_not_call` and `dncl_scrubs` row keeps its kid in `key_id`. A number added again under an older key moves to the newest in the same transaction, so it has one row. To rotate, put a new pair first and keep the old ones. A pair may leave the variable only once no row names its kid: an entry lasts a year, so at least a year after the rotation, and W2-CONS's runbook gives the query. A row whose kid is missing can't be found by any lookup, so the nightly purge counts such rows and logs an error line that pages. The secrets live only in the hosting platform's secret store; `apps/server/check-env.json` holds a made-up one for the checks. Staging and production need the variable set before W2-CONS's first merge deploys, or the edge and the runner won't start.

**Decided** (Yuri, 9 December 2026, item 1 of the open decisions after Wave 1): Yuri sets `DO_NOT_CALL_HMAC_KEYS` and `CALL_TOKEN_KEYS` on staging and on production before their first deploy of this build, with a secret of its own for each variable and each environment and a kid such as `2026-12` (infra runbook, "The app services' variables").

### Q40. Why could the consent, do-not-call and call-task schemas change inside `/v1`?

**Design.** 10.4: "Additive changes only within `/v1`". The catalog declared these operations in Wave 0, and they have answered 501 since.

**Reading (integrator, 9 December 2026).** An operation that has only answered 501 has served no client, so the OpenAPI check compares only the operations a router implements (apps/server QUESTIONS.md Q9), and the integrator corrected these before W2-CONS and W2-TASK build them. A consent's `source` is `{ kind, ref }`, its `wording` is never null and it has `in_writing`; `POST /v1/consents` requires `wording` and `source_ref` and takes `in_writing`. A do-not-call entry has no `id`, since the list is keyed by the number's HMAC, a `source` like a consent's and an `expires_at` that is never null. A call task has `phone` and `allow_transfer`, and its `not_after` may be null, as a callback's is; `POST /v1/call-tasks` takes both. A 422 `not_callable` problem carries the rules engine's `reason` (core `API_PROBLEM_CODES`; api-kit `ApiProblem`). The tables in the schema spec were corrected with them: `call_tasks` gained `last_attempt_outcome`, `agent_outcome` and `note`, `consents.wording` became required, and `do_not_call` and `dncl_scrubs` gained `key_id`.

### Q41. What happens to a contact's call tasks when someone deletes the contact?

**Design.** L-2: the do-not-call list "survives contact deletion". 10.4 lets staff delete a contact. Nothing says what happens to its tasks.

**Reading (integrator, 9 December 2026).** The task keeps its contact: `call_tasks.contact_id` references `contacts` with no action on delete, as `appointments` does, so `DELETE /v1/contacts/{id}` answers 409 for a contact with any task, open or closed (W1-API turns the foreign key's refusal into a conflict). The contact's consent records and its do-not-call entry are kept by number and by HMAC, never by contact, so they survive its deletion either way. That leaves no way through the API to erase a person who has a task or an appointment: an open item for Yuri. The alternative is to delete the tasks with their contact (`ON DELETE CASCADE`), which a later migration can switch to.

**Decided** (Yuri, 9 December 2026, item 10 of the open decisions after Wave 1): before production, an "erase this person" step deletes the person's closed tasks, cancels and deletes their open ones, and removes their name and number from their appointments. The integrator drafts it into the design, and it is built before production; the pilot keeps the 409.

### Q42. Are consent records purged in Wave 1?

**Design.** 12 "Retention": "consents as long as they're in use plus 3 years"; "A nightly job purges what has expired". Contracts `RETENTION_DEFAULTS.CONSENTS_AFTER_LAST_USE_YEARS`.

**Reading (integrator, 9 December 2026).** No. No record made in the pilot can be due before it has been out of use for 3 years, and the design doesn't say when a record stops being in use. W2-CONS builds the consent purge in Wave 2, once Yuri says what "in use" means; until then, only the organization purge deletes consent records. The do-not-call list's own purge of expired entries is built now.

**Decided** (Yuri, 9 December 2026, item 11 of the open decisions after Wave 1): a consent record is in use until it is withdrawn, replaced by a newer record for the same number and purpose, or expires, and it is purged 3 years after that. Records have no expiry yet (8 `consents`), so today a record stays in use while `ConsentService.status` still reads it for some purpose of its number and channel. W2-CONS builds the purge in Wave 2, as read: no record made in the pilot can be due before December 2029.

### Q43. How long are closed call tasks kept?

**Design.** 12 "Retention" lists recordings, transcripts, usage, consents, do-not-call entries and knowledge documents, but not call tasks.

**Reading (integrator, 9 December 2026).** Until the organization purge, for now: W2-TASK purges nothing in Wave 1, and a held callback stays until staff cancel it. A task holds the goal of a call and the agent's note, which are words about the call, so the reading proposed to Yuri is the organization's transcript retention for tasks that are `done`, `expired`, `not_callable` or `cancelled`, purged nightly from Wave 2.

**Decided** (Yuri, 9 December 2026, item 12 of the open decisions after Wave 1): as proposed. A task that is `done`, `expired`, `not_callable` or `cancelled` is kept for the organization's transcript retention, counted from when it closed, and W2-TASK purges it nightly from Wave 2.

### Q44. How does a page come before the database volume fills?

**Design.** 13.4: pages go to a person only when callers are affected. A full volume stops Postgres, and calls then go to the safety net until someone grows the volume (infra runbook, "The database is full"). Nothing in Voice watches the volume's size.

**Decided** (Yuri, 9 December 2026, item 8 of the open decisions after Wave 1): a page at 80% of the volume, with the volume's size as a setting, so the warning doesn't depend on someone opening Railway's dashboard.

**Reading (integrator, 9 December 2026).** The Postgres container measures what the volume holds every 10 minutes in its backup loop, as the bytes its files take (`du -sB1 /var/lib/postgresql`: the data, the WAL and the loop's marker), and reports it with the volume's size, `VOICE_VOLUME_BYTES` on the `postgres` service, through the socket as the superuser, as it reports the `backups` switch (infra QUESTIONS.md Q14), to a function of the `db` package that keeps the newest report. W1-OPS's evaluator pages while the newest report is at 80% of the size or more, and the page resolves as any other does. With no size set, or no report for an hour, nothing pages and the digest says why. The integrator builds the report and the function, W1-OPS the rule, before staging takes the pilot's calls; the infra runbook's "The database is full" then names the page.

**Built (integrator, 9 December 2026).** packages/db `volume_reports` with `voice_report_volume(volume, used_bytes, size_bytes)` (granted to `voice_platform`; the loop calls it as the superuser) and `readVolumeReports`/`reportVolume` (src/volumes.ts); contracts `DATABASE_VOLUME` (volume `postgres`, every 10 minutes, stale after an hour, page at 0.8); the backup loop's `report_volume` with infra/postgres/voice-volume-report.sql, every round before the backup check, sending an empty size when `VOICE_VOLUME_BYTES` isn't a whole number of bytes; `VOICE_VOLUME_BYTES` kept on the postgres service (infra topology); the runbook's "The database is full" names the page `volume:postgres`, which W1-OPS's rule raises.
