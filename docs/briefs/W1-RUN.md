# W1-RUN: Call runner

Wave 1, fourth batch. Ready: Wave 0 is merged, Check 0 passed, and what the runner calls is merged: the handoff contract and the call routes (#93), the GPT-Live adapter with its sideband (W1-OA, #49), credentials (W1-CRED), failover and health (W1-FAIL), events (W1-EVT), limits and the clock (W1-LIM, #66), knowledge (W1-KNOW) and caller verification (W1-APPT, #89). Call setup (W1-SETUP) and the tool server (W1-TOOLS) are built in the same batch, and the dialer is Wave 2's (W2-DIAL): use their fakes. Card: design section 20.5.

```text
You are building work package W1-RUN "Call runner" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-run-<slug>, from main, one per pull request.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-RUN reads" in docs/briefs/W1-RUN.md; and
design sections 4.4, 6.2 (the "Call runner" row), 9.1, 9.3, 10.2 (the GPT-Live sideband) and 14.5
("During a call"), and requirements IN-4, IN-6 and IN-8, in docs/design/devresponse-voice-design.md.
Read nothing else of the design unless a question forces you to.
You own: packages/calls/runner/. Write nowhere else. Need a contract change? Open a contract change
request.
Build: the CallHandoff that call setup and the dialer hand calls to, and the CallCommands that the
transferCall and endCall tools queue commands through; leases with epochs in call_state, renewed
while a runner follows the call, and a sweeper on every copy that takes over lapsed ones; following
each call (the GPT-Live sideband through VoiceEngine.follow, and the events call setup delivers from
webhooks); transcript turns; the greeting nudge; silence, goodbye and call-limit hang-ups, with the
warning; the keypad PIN; the commands, once the agent stops speaking; usage and the running clock;
the call's finish, with its summary and recording jobs; drain mode for deploys.
Done when: a crashed runner's calls are taken over within 10 s; a drained runner keeps its calls to
the end and takes no new ones; the whole loop works against the GPT-Live fake; your CallHandoff passes
callHandoffContract and your CallCommands passes callCommandsContract on Bun and Node 24; plus the
definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in packages/calls/runner/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W1-RUN reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 60,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites") |
| `src/domains/call-handoff.ts`; `callHandoffContract` in `src/suites/call-handoff.ts`, with `src/suites/instance.ts`; `src/fakes/call-handoff.ts` and `test/call-handoff.test.ts` | The CallHandoff you build: `handOff` and `deliverEvents` (Q258, Q260) |
| `src/domains/calls.ts`; `callCommandsContract` in `src/suites/calls.ts`; `src/fakes/calls.ts` and `test/calls.test.ts`; `transferCall` and `endCall` in `src/tools.ts` | The CallCommands you build, the `call_commands` payloads and statuses, and the tools' input and output |
| `src/vendors/voice-engine.ts`: `VoiceEngine` (`follow`, `hangUp`, `transfer`, `recording`), `LiveSession`, `VoiceEvent`, `EngineCapabilities`, `inboundNotice`, `inboundGreetingText`, `RecordingState`; `src/fakes/voice-engine.ts` | Following a call, the events you handle, and what you send back |
| `AdapterLookup`, `CredentialBinding` and `HealthRecorder` in `src/vendors/dependency.ts`, with `src/fakes/adapter-lookup.ts`; `byId` in `src/vendors/credentials.ts`; `src/vendors/text-model.ts` and `src/vendors/blob-store.ts`, with their fakes | The call's own engine and credential (7.5 "Per call"), the summary's model and the recording's store |
| `clock` and `countCall` in `src/domains/billing-limits.ts`, with `src/fakes/billing-limits.ts`; `submitKeypad` and `state` in `src/domains/appointments.ts`, with `src/fakes/appointments.ts`; `warm` in `src/domains/knowledge.ts`; `report` in `src/domains/dialer.ts`, with `src/fakes/dialer.ts`; `ToolDispatcher` in `src/domains/tool-dispatcher.ts` | The running clock and the count (Q261), the keypad PIN, the search warm-up, an Out-A leg's progress, and client delegation |
| `call.updated`, `call.turn`, `call.ended` and `call.transfer_failed` in `src/events.ts`, with `EventSink`; `FakeEventSink` in `src/fakes/events.ts` | The events you emit |
| `CALL_TIMING`, `CALL_TOKEN_LIMITS` and `PLAN_CALL_LIMIT_SECONDS` in `src/constants.ts` | Every number this package uses: use the constants, never the numbers |
| `QUESTIONS.md` entries Q12, Q23, Q148, Q149, Q196, Q198, Q201, Q237 and Q258 to Q262 | Webhook events, delegation questions and recordings (Q12), transfers on outbound calls (Q23), a second command (Q148, Q149), the call limit (Q196), the vendor's copy (Q198), the greeting (Q201), transfers past the allowance (Q237), the hand-over (Q258), the token's revocation (Q259), events by webhook (Q260), who counts a call (Q261) and the default greeting (Q262) |

Also read `packages/adapters/engine-gptlive/QUESTIONS.md`, entries Q2, Q12, Q19 and Q20: GPT-Live can't be given the call limit, so the runner hangs up at it; how events are numbered and replayed after a re-attach; and how a session ends.

## Notes for this repository as it is today

- **Several pull requests.** One branch per pull request, each `wp/w1-run-<slug>` (AGENTS.md rule 8). A suggested order: the CallHandoff and CallCommands with their suites, which call setup, the dialer and the tool server wait for; then leases, the sweeper and following, with crash takeover; then turns, the nudge and the hang-ups; then commands, the keypad and the clock; then the finish and its jobs; then drain mode.
- **The folder doesn't exist yet.** `packages/calls/runner/` is `@devresponse/voice-calls-runner`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API (`workspace-layout.json`). Read the READMEs of `packages/core`, `packages/db`, `packages/api-kit` and `packages/jobs`, not their sources. You can't import another domain package: W1-LIM's `wrapUpFor` shows the wrap-up rule, but write your own from `CALL_TIMING.NO_MINUTES_WRAP_UP_MS`.
- **The tables.** `call_state`, `call_commands`, `call_turns` and `usage` are F2's (packages/db SCHEMA.md), written by you, and you update `calls` at the answer, the finish and in between. `call_commands.status` takes the contract's statuses, `queued`, `running`, `done` and `failed` (briefs QUESTIONS.md Q22). Keep the events delivered by webhook in a table of your own, deleted with its call (`ON DELETE CASCADE`), and name it in your `QUESTIONS.md` for SCHEMA.md. CI refuses a migration that sorts before or with the latest one on `main` (AGENTS.md rule 5).
- **The hand-over** (Q258). `handOff` sends your own job in the caller's transaction (`jobs.send(job, { orgId, callId }, { tx, singletonKey: callId })`, packages/jobs README), so the runners see it once that commits; a copy then takes the call's lease. The dialer also hands over its Out-A calls, so the same path follows an outbound call's legs and reports their progress with `domain(services, 'dialer').report` (W2-DIAL's fake until then), with the SIP code as received and `failure` null for now (briefs QUESTIONS.md Q23).
- **Leases** (4.4; 9.3). One holder per call in `call_state`: `holder`, `epoch` and `lease_until`, renewed well inside `CALL_TIMING.LEASE_LAPSE_MS`. A new holder raises the epoch, and every write the runner makes for a call checks its epoch, so an old holder that wakes up changes nothing. A sweeper on every copy takes over leases that lapsed and calls `follow` again to re-attach (W1-OA Q19, Q20: the replay repeats IDs, so de-duplicate by event ID). Test it: kill a runner mid-call, and another takes the call within 10 s.
- **Following.** The call's own engine and credential, never the active one: `adapter('voice.inbound' or 'voice.outbound', calls.engine, { credential })` with the credential from `domain(services, 'credentials').byId(calls.credential_id, calls.credential_version)` (7.5 "Per call"). `LiveSession.closed` tells an `ended` call from a `lost` channel. Events delivered by webhook (Q260) go through the same handler, de-duplicated by ID across both. `KnowledgeService.warm` once when a call starts.
- **Turns.** A final `said` event is one `call_turns` row (`seq` from 0, `at_ms` into the call) and one `call.turn` event, in one transaction; partial text is never stored.
- **The greeting nudge** (9.1 "Greeting"; W1-OA Q2). Inbound only: while the agent hasn't spoken, after `GREETING_NUDGE_AFTER_SILENCE_MS` of silence send the same sentence again with `instruct`, up to `GREETING_MAX_NUDGES` times. Rebuild it as call setup did, from `inboundNotice(orgs.name, language)` and `inboundGreetingText(agents.greeting, language)` (Q262).
- **Hang-ups** (IN-6). After the goodbye (the agent's last turn says goodbye and `endCall` queued an end, or the caller hangs up), after `SILENCE_HANGUP_MS` with no speech from either side, and at the plan's call limit. GPT-Live can't be given the limit (W1-OA Q12), so the runner warns with `instruct` a minute before `maxDurationSeconds` and hangs up at it; the limit is the one the call started with (`BillingLimits.effect().callLimitSeconds` when it started, kept in your state).
- **The clock** (14.5 "During a call"). Each `usage` event: a `usage` row (`voice_in_seconds` or `voice_out_seconds`, `paid_by` from the call's credential: `org` for an organization's own, `deployment` for the default) and `limits.clock(tx, …)`. At 0 seconds left, warn once and hang up by `NO_MINUTES_WRAP_UP_MS` later, keeping the first deadline.
- **Commands** (9.1 "Transfer"; Q148, Q149). Your CallCommands queues them as the contract says: transfer targets are the agent's `transfer_targets`, stored as `{ "name", "e164" }` (W1-API writes them), which become the payload's `target` and `number`. The runner runs a call's commands in order, once the agent has stopped speaking: an end hangs up; a transfer is `transfer(engineCallId, 'tel:' + number)`, `running` until the engine's `answered` (then `done`) or `failed` (then `failed`, `call.transfer_failed`, and an instruction to offer to take a message, IN-4). A command left when the call ends is `failed`. A `LISTEN` wake-up on new commands is only a hint; read the table.
- **The keypad PIN** (IN-5). While `CallerVerification.state` has a pending `pin`, collect `key` events up to `#` or `PIN_MAX_DIGITS` digits, then `submitKeypad`, and tell the model only the outcome with `instruct`; the digits never reach a turn, an event, a log or the transcript. How long to wait for keys is yours: record it.
- **Client delegation** (10.2; behind a flag, off by default until phase 0 decides). Each `question` event is answered with `answerQuestion`, from the call's transcript, running tools through `domain(services, 'toolDispatcher')`.
- **The finish** (9.1 step 8; IN-8). Once the call has ended: `ended_at`, `billed_seconds` (connected time rounded up), `outcome`, `call.ended`, every command left `failed`, and `limits.countCall` in that same transaction (Q261). Setting `ended_at` revokes the call's token (Q259). Then your own jobs, sent in that transaction: the recording (`recording` on the call's engine and credential; `pending` tries again until a give-up bound you record, 24 hours unless Yuri sets another (contracts open item Q12); check the first bytes against the declared type, store it under the organization's prefix with `adapterFor('storage')`, set `recording_key`) and the summary (`domain(services, 'failover').withFailover('llm.jobs', …)` over the turns, into `calls.summary`). Jobs carry IDs only.
- **Drain mode** (9.3). On SIGTERM, or when told to drain, a runner takes no new leases and no new hand-overs, keeps following its calls to their end, and exits when it holds none, within the plan's call limit. Export what the server calls (`drain()`, as the parser does), and test that a draining runner keeps its call and another copy takes the next one.
- **Services.** Your jobs read the database, the adapter lookup, the jobs, the clock and the logger from `jobServices(job)`; another package's service comes from `domain(services, key)` (packages/api-kit README, "Reaching the database and other services"). Export a factory for each service the integrator wires: `handoff` (CallHandoff) and `calls` (CallCommands). Tests build a `Services` object from the fakes, with `FakeNotifications` from `@devresponse/voice-db`.
- **Logging.** IDs and codes only: never a caller's words, number or digits.
- **Tests on both runtimes.** Run them against Postgres 18 (packages/db README, "Testing"), with the GPT-Live fake's driver announcing calls and emitting events. Add the two-organization isolation test AGENTS.md asks for, for every table you add.
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch. Build any made-up key or PIN at run time from short parts. Use only fictional numbers (`+1 NPA 555 01xx`).
- **Required settings.** A variable your `env.ts` makes required fails the smoke, roles and image checks until `apps/server/check-env.json` has a made-up value for it, which only the integrator can add. Keep the delegation flag and any timing of your own optional, with defaults.
