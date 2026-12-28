# Questions: call runner (W1-RUN)

What the design and the brief (docs/briefs/W1-RUN.md) leave open, and the reading this package takes (AGENTS.md rule 9). The most conservative reading wins until the integrator or Yuri says otherwise.

### Q1. Where do the call events an engine sends by webhook wait for the runner? (For SCHEMA.md)

**Design.** Contracts Q260: `CallHandoff.deliverEvents` keeps them for the call, once per event ID; the brief: "keep the events delivered by webhook in a table of your own, deleted with its call (`ON DELETE CASCADE`), and name it in your QUESTIONS.md for SCHEMA.md".

**Reading.** `call_engine_events` (migrations/20261209233000_calls-runner_engine_events.sql), owner W1-RUN, access org (forced row-level security, `voice_org_table`):

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no | | References `orgs`. |
| `call_id` | `text` | no | | |
| `event_id` | `text` | no | | The provider's event ID (10.1). |
| `seq` | `bigint` | no | identity | The order kept. |
| `event` | `jsonb` | no | | A `VoiceEvent` (contracts `VoiceEventSchema`). |
| `created_at` | `timestamptz` | no | `now()` | |

Keys: `PRIMARY KEY (call_id, event_id)`; `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`; `CHECK (jsonb_typeof(event) = 'object')`; `INDEX (call_id, seq)`. The events can hold a caller's words, so they are call content: the runner deletes a call's rows when it finishes the call. Events delivered after that (ElevenLabs' post-call webhook, phase 3) stay until the call is deleted; the transcript retention purge (W1-API, 12) should delete them with the turns, or this package adds its own purge when the phase 3 adapters arrive.

### Q2. How do the runners pick up a handed-over call?

**Design.** 9.1 step 5: "attach job + NOTIFY"; contracts Q258 leaves the mechanism to W1-RUN. The brief suggests sending a job of this package in the caller's transaction.

**Reading.** `handOff` writes the call's `call_state` row with no holder, in the caller's transaction, and sends `NOTIFY calls_runner_handoff`, which is delivered only when that transaction commits. A sweeper on every runner copy claims rows that have no holder or whose lease lapsed (`FOR UPDATE SKIP LOCKED`), on that NOTIFY and on a short timer behind it, so a lost NOTIFY delays the pick-up by one sweep and nothing more. No pg-boss job is needed: the row is the durable hand-over, exactly as a job would be, and a draining copy simply stops claiming (9.3). A retried hand-over finds the row and does nothing; a call that has already ended isn't handed over.

### Q3. How are transfer targets stored?

**Design.** packages/db SCHEMA.md `agents.transfer_targets`: an array of `{ "name", "e164" }`; contracts `CallTransferTarget` uses `number`, and W1-API writes `e164`.

**Reading.** CallCommands reads `{ name, e164 }` from the agent's row and writes the contract's payload `{ kind: 'transfer', target: name, number: e164 }`. A row that doesn't parse has no targets, so transferCall answers `not_found`.

### Q4. How long is a lease, and how fast is a crashed copy's call taken?

**Design.** 9.3: "a crashed runner's leases lapse after 10 s, and a sweeper on every copy takes them over" (`CALL_TIMING.LEASE_LAPSE_MS`); the brief: taken over within 10 s, renewed "well inside" the lapse.

**Reading.** A lease runs 8 s from its last renewal (the lapse less two sweeps), renewals every 2 s, a sweep every second, all on the database's clock. A crashed copy's calls are taken 8 to 9 s after the crash (`test/takeover.test.ts` checks ≤ 10 s on real time). A copy holds at most 200 calls (`maxCalls`), a guard of ours, not the design's.

### Q5. When does partial transcript text become a turn?

**Design.** 8 `call_turns` and 10.9: final turns only, never word by word. GPT-Live sends only deltas with no end-of-turn marker (engine-gptlive `sideband.ts`: every `said` is `final: false`).

**Reading.** A speaker's deltas are joined in memory and written as one turn when the other speaker starts, when the engine sends a final `said` for that speaker (which replaces what was buffered), after 2 s with no new delta from that speaker (`turnGapMs`), or when the call ends. A long pause inside one person's turn can therefore split it in two. A delta's ID is saved in `call_state` only with the turn that holds its text, so after a crash the copy that takes the call over doesn't skip the buffered deltas the engine replays: the replay (about 3 s after a re-attach) brings back the part of the lost text it covers. Text older than the replay is lost.

### Q6. When has the agent "stopped speaking", and what counts as speech?

**Design.** 9.1 "Transfer": "Once the AI has finished speaking, the runner sends …/refer"; IN-6: 75 s of silence; 10.2 lists the audio messages "for speech, silence and beep detection" without thresholds.

**Reading.** Speech is a `said` event, or an `audio-level` at or above 0.02 RMS (`speechRms`). The agent has stopped speaking once 800 ms passed with neither from the agent (`agentQuietMs`). Commands wait for that; silence counts from the last speech of either side. Phase 0's recordings should tune both numbers.

### Q7. When is the call-limit warning given?

**Design.** IN-6 and 14.3: "the agent warns the caller, then hangs up"; the brief: "a minute before".

**Reading.** 60 s before the limit the call started with (`BillingLimits.effect().callLimitSeconds`, read once when the call is first taken and kept in `call_state.state`), counted from `answered_at`. The no-minutes wrap-up (14.5) is separate: warned once at the first reading of 0 seconds left, hung up `NO_MINUTES_WRAP_UP_MS` later, keeping the first deadline.

### Q8. How long does the keypad wait for a PIN?

**Design.** IN-5 and the brief leave it to the runner: "How long to wait for keys is yours: record it."

**Reading.** 15 s for the first key, then 5 s after each key; `#` ends the entry, and so does the `PIN_MAX_DIGITS`th digit. Keys other than 0–9 and `#` are ignored. Whatever was typed is then submitted, an empty entry included, and the model is told only the outcome and the checks left. The digits live only in the runner's memory until submitted: they never reach a turn, an event, a log or `call_state`. A copy that takes the call over mid-entry starts a new entry.

### Q9. How long does a transfer wait for its outcome?

**Design.** 9.1 "Transfer" and 10.2 "transfer outcome": `running` until the engine's `answered` or `failed`; nothing bounds the wait.

**Reading.** 60 s (`transferTimeoutMs`), then it counts as failed (`call.transfer_failed` with a null reason, and the offer of a message), so a lost outcome can't hold the call's later commands forever. A refused `transfer` request fails it at once. A connected transfer counts once (a `usage` row of kind `transfers`, and `transfersConnected` for countCall), and the call's outcome becomes `transferred`.

### Q10. Which words does the runner send the model, and in which language?

**Design.** 10.2 lists the instructions (greeting nudge, limit warning, wrap-up, PIN outcome); only the nudge's words are fixed (the greeting again, engine-gptlive Q2, contracts Q262).

**Reading.** The nudge repeats `Start the conversation now: say exactly "<notice> <greeting>"`, as call setup's adapter words it, from `inboundNotice(orgs.name, language)` and `inboundGreetingText(agents.greeting, language)`, where `language` is the agent's first language, or the organization's locale when it has none (the plan's language isn't stored on the call). The other instructions are English, like the session's instructions, and carry no caller data (`src/texts.ts`); the model speaks the caller's language. They come to Yuri with the other fixed texts (review item 104).

### Q11. Which outcomes and billed seconds does the runner record?

**Design.** IN-8: each call leaves an outcome and billed seconds; 8 `calls.outcome` is a code; 14.4: connected time rounded up.

**Reading.** Outcomes: `completed` (the caller hung up, the agent's end command, or the engine ended the call), `transferred`, `silence`, `call_limit`, `no_minutes`, and for an outbound call that never connected `busy` (486, 600, 603), `no_answer` (408, 480, 487) or `failed`. The first reason the runner ended the call wins. `billed_seconds` is the engine's latest usage reading, or, when it sent none, the whole seconds from `answered_at` to the end, rounded up; 0 for a call never answered. The recording and summary jobs are sent only for an answered call.

### Q12. What if a call's engine credential is gone?

**Design.** contracts Q5: `byId` is null only when the organization removed the credential; a superseded version stays readable while calls use it.

**Reading.** The copy can't follow the call, so it logs an error and gives the lease back; the next sweep tries again. The call keeps running at its engine. If that happens in practice, the operator ends the call (runbook). The recording job then records none.

### Q13. What does the summary read?

**Design.** 9.1 step 8 and IN-8: a summary after the call, through `llm.jobs` with failover (7.1).

**Reading.** The call's turns, at most their first 60,000 characters, with the organization's own key where it has one (`withFailover(..., { orgId })`). A call with no turns gets no summary, and an existing summary is never replaced. The prompt asks for two to four sentences, in the caller's language, without numbers, PINs or codes. The wording comes to Yuri with the other fixed texts.

### Q14. How does client delegation answer a question?

**Design.** 10.2: with client delegation the runner answers each `session.delegation.created`; the brief: from the call's transcript, running tools through the ToolDispatcher, behind a flag that is off by default.

**Reading.** `RUNNER_CLIENT_DELEGATION` (default false). When on, and the call's session can answer, the runner asks the `llm.jobs` model with the last 40 turns and the question for one JSON step: an answer, or one tool to run first through the ToolDispatcher, at most twice; then it answers. Anything that fails answers "I can't answer that right now. Offer to take a message." It may run only tools the call's token offers (the tool routes refuse others): the runner rebuilds the list from the catalog's availability as call setup does, leaves out the call-control tools (transferCall, endCall, setTaskOutcome), which are the engine model's alone, and on an outbound call also the tools that depend on the task (`reschedule_tasks`, `if_allowed`), since the runner doesn't read it. A step that names any other tool answers the fallback. A contracts helper for the offered list, shared with call setup, would remove the copy. Phase 0 decides whether this path is used at all; until then it is untested against a real engine.

### Q15. Tables this package writes that SCHEMA.md lists for others

**Reading.** As the brief says: `call_state` (one row per live call: created by `handOff`, deleted when the call is finished), `call_commands` (status), `call_turns`, `usage` (`voice_in_seconds` or `voice_out_seconds` per reading with `vendor` = the call's engine, `transfers` per connected transfer) and `calls` (`answered_at` and `status` for an outbound answer; `ended_at`, `status` `ended`, `outcome`, `billed_seconds`, `recording_key` and `summary` at the finish). Recordings are stored at `orgs/{org}/calls/{call}/recording.{ext}` in the active store; W1-API's deletion and retention purge read the key from `calls.recording_key`.

### Q16. What the runner measures for 13.4's SLOs

**Design.** 13.4 "SLOs" and "Detection"; contracts telemetry.ts (`METRICS.INBOUND_CALLS`, `METRICS.FIRST_AGENT_AUDIO`, `DEAD_MANS_SWITCHES.lease_sweeper`; contracts Q269).

**Reading.**
- "Voice accepting the call" is the call's `answered_at`, which call setup writes once the engine took the call (the call's `started_at` when it is missing, as elsewhere in the runner).
- The agent's first audio is its first `said` event, or its first `audio-level` event at or above `speechRms` (0.02), the same threshold the silence timers use. An audio level below it is silence, not audio that reached the caller.
- The first audio is saved in `call_state` by a fenced write before it is recorded, so it is recorded once per call, even after a takeover.
- `answered_by` is decided when the runner finishes an inbound call:
  - `agent` when the agent's audio was heard;
  - `caller_left` when the engine ended the call within INBOUND_CALLER_LEFT_WITHIN_MS of the accept, with no outcome of the runner's own;
  - `nobody` otherwise.
- The engine's `ended` event doesn't say who hung up, so an engine that drops the call within 1.5 s is counted as `caller_left` too.
- The count is made after the fenced finish commits, so only the copy that finished the call counts it. A crash between the commit and the count loses one count rather than doubling one.
- A call the runner never takes, such as one handed over and ended before any copy claimed it, isn't counted here.
- `lease_sweeper` beats after each sweep whose claim reached the database, at most once a minute per copy. A draining copy doesn't sweep, so it doesn't beat.
