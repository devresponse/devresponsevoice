# Questions: GPT-Live engine adapter (W1-OA)

Questions the design didn't answer while building the GPT-Live adapter, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. "The reference" is OpenAI's Live API reference and its guides (`voice-sip`, `voice-server-controls`, "Create a Live session"), read on 9 December 2026. Where the reference differs from design 10.2, the adapter follows the reference and the difference is listed here.

## Differences from design 10.2

### Q12. The plan's call limit can't be given to GPT-Live

**Design.** `SessionPlan.maxDurationSeconds`: "the plan's call limit (IN-6), at which the engine ends the call".

**Reference.** "Create a Live session" has no duration field: ringing is capped at 3 minutes and a connected call at 2 hours, "not configurable". `idle_timeout_s` (5 to 60 s) is about silence, not length.

**Reading.** The adapter can't pass the limit on, and keeps no timers of its own (an adapter holds no state, and the runner can move). **The runner must hang up at the limit** (`hangUp`) and send the limit warning before it (`instruct`), which it does for the warning already (10.2). If the runner is down at the limit, the call runs until GPT-Live's own 2-hour cap. Flagged for W2/W1-RUN: whoever owns the runner's clock.

### Q4. Playing a recorded clip (`playFixture`) is undocumented

**Design.** 9.1 and 9.2 play the recorded greeting and the outbound opening with `session.output_audio.fixture.play` (10.2).

**Reference.** No such event, and no field for an audio URL. Phase 0 sends the design's event once and reports the answer (`phase0/QUESTIONS.md` Q5).

**Reading.** `can.fixtures` stays true, as the design reads GPT-Live (contracts Q100), so `playFixture` and `renderClip` exist. `playFixture(url)` sends `{ type: 'session.output_audio.fixture.play', event_id, url }`: `url` is our guess at the field. No acknowledgement is documented, so it resolves once `ackTimeoutMs` passes without an `error` naming its `event_id`, and throws a `VendorError` when one does. If phase 0 finds the event doesn't exist, `can.fixtures` must become false (a change here and in the contracts' fakes), and the outbound opening is spoken from the instructions instead.

### Q10. The recording may need `store: true`

**Design.** `store: false` on every call (10.2; contracts Q198), and the recording is downloaded after the call (IN-8).

**Reference.** `GET /v1/live/sessions/{id}/content` serves "the stored Live session"; the guide ties it to sessions started with storage enabled. Status codes and the content type aren't documented.

**Reading.** `recording` answers:
- `ready` for a 2xx, with the body unread and the content type OpenAI declares;
- `none` for a 410, or a 404 whose error code is `session_not_stored`, `content_not_stored` or `storage_not_enabled`, or whose message says the session wasn't started with storage or wasn't stored. These names are provisional: phase 0's `store-false` check shows the real answer;
- `pending` for any other 404 and for a 409 (a session still live), with `Retry-After` as the hint, so a recording is never given up on a guess; the recording job's give-up bound decides.

If phase 0 confirms that a session with `store: false` keeps no recording, every call answers `none` and IN-8 is lost: that is the design choice 20.1 row 10 already holds open (Yuri's).

## Answering

### Q2. How GPT-Live says the inbound notice (contracts Q201)

**Reading.** Two places, so it can't be skipped: the `input` developer message says `Start the conversation now: say exactly "<notice> <greeting text>"` (10.2), notice first; and the instructions end with a rule to say the notice first, word for word, even if the caller speaks first. The runner's greeting nudge (9.1: again after 4 s of silence, up to 3 times) is W1-SETUP's and the runner's; it should repeat the same sentence. Phase 0's recordings show whether the model keeps to it.

### Q3. A recorded greeting at `answer`

**Reading.** The adapter doesn't play the clip at accept: no event for it is documented (Q4), and the plan's text, which a recorded greeting always has (contracts Q201), is said instead, after the notice. The runner may play the clip once phase 0 confirms the event; then the text should not also be said (W1-SETUP's choice).

### Q11. Out-A details

**Reading.**
- `trunk.provider_url` must be a `sips:` URI (the reference: TLS only). `TerminationRef.uri` is passed on exactly as given. The carrier adapter gives it: a termination address is a `sips:` URI with its port (contracts Q251), and the Twilio adapter answers `sips:<trunk domain>:5061`, the form phase 0 dials. A `sip:` URI fails at OpenAI as `invalid_request`.
- `audio_codec_preferences` is not sent: OpenAI may need Opus while Twilio's trunks offer G.711 only (`phase0/QUESTIONS.md` Q4). Phase 0's `out-a` check decides; if G.711 is accepted, sending `["PCMU", "PCMA"]` may help.
- One request, never retried: the reference warns that a retried create may place a second call.
- An answer without `session.id` is `unavailable`: a call may exist that can't be hung up, which the dialer's no-progress rule covers.

### Q13. The language

**Reading.** The session has no language field. `SessionPlan.instructions` (call setup's) says which language to start in; the notice is already in that language.

### Q14. Models

**Reading.** `gpt-live-1.1` and Responses delegation on `gpt-6-luna` (10.2), as settings (`liveModel`, `responsesModel`) with those defaults. The reference takes `gpt-live-1` and `gpt-live-1.1`.

## The sideband

### Q1. Why a handshake failed

**Design.** Every vendor call reports a `VendorError` with the right kind (7.3), `follow` included.

**Reading.** The WebSocket API gives no status for a refused handshake (Bun names it in the error's text, Node 24 says nothing), and no body, so an exhausted quota and a plain 429 look alike. After a refused handshake the adapter asks the same address once over HTTPS, with the same key: an error answer gives the kind (`quota` from its body, `auth`, `rate_limited`…); a 2xx or a 426 means the address takes the key, and the failure is `unavailable`. A handshake that doesn't open in `attachTimeoutMs` (10 s) is `timeout`, with no second request. Node 24's client itself repeats a handshake refused with 401 once, so a refused key costs three requests there, two on Bun.

### Q5. Answers to the session's commands

**Reading.** `instruct` sends `session.instructions.append` (`delegation_id: null`, `content`) and `answerQuestion` sends `session.commentary.append` (`delegation_id`, `content`), each with our `event_id`. A command resolves when a message names its `event_id` in `client_event_id` (the documented `…appended` events), and fails with a `VendorError` when an `error` event names it in `error.event_id` (as OpenAI's Realtime errors do) or `client_event_id`. The kind comes from the error's code or type as for REST errors (`insufficient_quota` is `quota`, `rate_limit_exceeded` `rate_limited`, `invalid_api_key` `auth`, `timeout` `timeout`, `server_error` `unavailable`, `session_not_found` `not_found`, anything else `invalid_request`). No answer within `ackTimeoutMs` (5 s) is `timeout`. A command on a closed session is `unavailable`, unsent.

### Q6. A `failed` event's phase

**Design.** `failed.phase`: `pre_ring`, `ringing` or `after_answer`; a busy or no answer never counts against a route (9.2).

**Reference.** `transport.failed` carries an error with a code; nothing says which leg or when.

**Reading.** The phase is where the leg stood: `ringing` after `transport.ringing`, `after_answer` after `transport.answered`, else `pre_ring`. A failure ends its leg, so the phase goes back to `pre_ring`, and a `transport.ringing` after the answer is a new leg's, such as a transfer's (10.2 "transfer outcome"). `sipCode` is the error code when it is a SIP status (300 to 699), else null; `code` keeps the code for logs.

### Q7. A client-delegation question's text

**Design.** The contracts' `question` event carries the request's text (contracts Q12).

**Reference.** `session.delegation.created` "contains metadata, not task text": an ID and a target; the application answers from the transcript (`phase0/QUESTIONS.md` Q7).

**Reading.** The text is what the caller said since the agent last spoke (the input transcript deltas in between), so the runner gets the request without keeping its own transcript. It may be empty. A delegation for target `responses` is ignored: the engine's Responses model answers it.

### Q8. Keypad presses

**Reading.** `transport.dtmf.received` is confirmed, its fields are not. The adapter reads `digit`, else `digits`, as text or a number, and gives one `key` event per key it holds (0 to 9, `*`, `#`, A to D); one with none is ignored with its reason.

### Q19. IDs and times of events

**Reading.** A message's `event_id` is the event's ID; a message that maps to several events (several keys) gets `<event_id>:<n>` after the first. The session drops a message whose `event_id` it already delivered on the same socket, keeping the most recent 1,024 IDs, first in first out, so a long call holds a fixed number. A re-attach opens a new socket, so its 3-second replay reaches the runner with the same IDs, and the runner de-duplicates by ID (contracts `VoiceEventBase`, 10.1). Reflected audio has no `event_id`, so its `audio-level` events get fresh IDs, and a re-attach may deliver up to 3 seconds of audio levels twice: the runner's silence and beep detection tolerate that. `at` is when the adapter received the message: no message carries a time.

### Q20. How a session ends

**Reading.** `session.closed` delivers an `ended` event, then the session closes with `ended`. A socket that closes without one is `lost` (call it `follow` again to re-attach, 9.3), and `detach` closes it as `detached`. Audio levels are the RMS of the PCM16 the sideband reflects, from 0 to 1.

## Credentials and setup

### Q15. What `check` reads

**Reading.** `GET /v1/models/{live model}`: read-only, and it proves both the key and that the project may use the model. It never asks the Live API itself, which has no read-only call.

### Q16. The SIP address

**Reading.** `sip:{projectId}@sip.api.openai.com;transport=tls` (SIP guide), with no request. The `sipHost` setting takes `sip-eu.api.openai.com` or `sip-in.api.openai.com` if data residency is ever needed.

### Q17. No `prepare`

**Reading.** Nothing is created at OpenAI per credential: webhooks are made in the dashboard by the owner, not by API (`phase0/QUESTIONS.md` Q9, `webhook-by-api` measures it), and the voice and session are given on every call. So the adapter has no `prepare`, which the contract allows.

### Q9. Clips (`renderClip`)

**Reading.** OpenAI's speech endpoint, `POST /v1/audio/speech` with `gpt-4o-mini-tts`, the plan's voice name and `response_format: wav`, which returns 24 kHz mono 16-bit WAV (`can.fixtureFormat`). The language goes into the speech instructions. It is a small part of the adapter on purpose, so a speech dependency with two adapters can replace it if Yuri chooses one (contracts Q12). Whether the live voices (`marin` and others) exist for speech is for the sandbox run to show.

### Q18. Running against OpenAI

**Reading.** The contract suite can't run against a live project: its driver announces calls and emits call events on demand, which only a real phone call does. `test/sandbox.ts` runs what a live account shows without a call (key check, SIP address, a clip, a missing session), for the operator with a key in the shell. Phase 0's recordings, replayed by `test/replay.test.ts`, cover the rest.

### Q21. Settings, not environment variables

**Reading.** The adapter has no `env.ts`: every setting is optional, with the defaults above, and keys come only from the credential resolver. Nothing is added to `apps/server/check-env.json`.
