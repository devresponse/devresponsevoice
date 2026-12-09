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
