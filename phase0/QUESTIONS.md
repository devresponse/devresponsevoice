# Questions: P0-1 Phase 0 scripts

Questions the design didn't answer while writing the phase 0 scripts, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them.

Q4 to Q10 are places where the vendors' documentation, read on 8 December 2026, disagrees with the design or doesn't confirm it. The scripts measure each one; until the calls are run (P0-2), these are open risks, not findings.

## The recorder

### Q1. What may a recording hold?

**Design.** AGENTS.md: never commit secrets, real phone numbers or customer data; use recorded fixtures. The brief: the recorder saves every webhook and sideband message. A sideband carries the call's audio and what was said.

**Reading.** Everything is redacted before it is written (`src/redact.ts`):

- Secrets the scripts hold, wherever their value appears: as written, percent-encoded, JSON-escaped, inside Basic base64, and for a webhook secret also without its `whsec_` prefix. The headers and fields that carry credentials or signatures are dropped whole. A secret shorter than 8 characters is refused before a run starts, because it could not be told from ordinary text.
- Phone numbers become fictional `+1 NPA 555 01xx` numbers. The area code is kept, because dialing rules and time zones depend on the region; the same real number always becomes the same fictional one within a run. The run's own numbers, and every number seen once in a recognisable form, are replaced in any spelling wherever they stand between characters that are not letters or digits.
- Twilio SIDs and OpenAI IDs become stand-ins, the same each time within a run, so a recording stays consistent without naming an account.
- The tunnel's address becomes `https://phase0.example`. The trunk's domain (also its localized form and its label alone) and the trunk's username become `<P0_TRUNK_DOMAIN>` and `<P0_TRUNK_USERNAME>`.
- E-mail addresses become `<email:1>`, `<email:2>` and so on, the same address the same stand-in.
- Names are masked: the display name of a SIP address, and the fields Twilio uses for who is calling and from where (`CallerName`, city, state, zip).
- SIP headers are deny by default. The address headers (From, To, Contact and the like) keep their shape with the number and the name replaced, a short list of structural headers (Call-ID, CSeq, Via, X-DR-Task and the like) is kept, and the value of any other header is masked.
- Sideband messages are deny by default. Every string is masked letter by letter (`xxxxx xx`) except under the keys that say how a message is built (its type, its IDs, an error's code), unless `P0_KEEP_TRANSCRIPTS=1`. Numbers stay, so timings and usage survive. The fakes need the shape and timing of the events, not the words.
- What was keyed in (DTMF, Twilio's `Digits`) is always masked, whatever the setting.
- Call audio is replaced by its size. No audio is ever written.

What this cannot promise is in Q15.

### Q2. Where do recordings go?

**Design.** P0-2: the integrator updates the fakes in `contracts/` from the recordings. It doesn't say how recordings reach the repository.

**Reading.** A run writes to `phase0/runs/`, which git ignores. Nothing is committed by a script. A person reads a run before it is copied to `phase0/fixtures/` in a pull request (README, "After a run"), because automatic redaction can miss something it has never seen.

### Q3. What does "fixtures the fakes can replay" mean?

**Design.** The brief asks for fixtures the fakes can replay; the fakes take scripted events through test controls (`FakeVoiceEngine.emit`) and have no file format.

**Reading.** One JSON object per line in `traffic.jsonl` (`src/fixture.ts`): webhooks as received with our answer, our REST requests with the vendor's answer, and sideband messages in both directions, each with its time. `toRawRequest` returns a recorded webhook as the contracts' `RawRequest`, and `src/replay.ts` maps the documented Live events to the contracts' `VoiceEvent`, which a test replays into `FakeVoiceEngine`. The mapping is provisional until P0-2 replaces it with what the recordings show.

## Where the vendors' documentation and the design differ

### Q4. Can GPT-Live dial out through a Twilio trunk at all? (row 1)

**Design.** Out-A: GPT-Live dials through Twilio's termination (4.2).

**Documentation.** OpenAI's reference for creating a session says an outbound trunk "must support TLS signaling, Opus audio, and SDES-SRTP media"; its SIP guide names only TLS and SDES-SRTP. Twilio's troubleshooting page says its trunks support "only G.711 μ-law (PCMU) or A-law (PCMA) codecs".

**Reading.** `out-a` settles it with one call: an answered call means G.711 is accepted; `transport.failed` gives the code. If Opus is required, Out-A needs a carrier that offers it, and Out-B becomes the main route on Twilio. The trunk the scripts create is secure (TLS and SRTP), as both vendors require.

### Q5. Can a recorded clip be played into a GPT-Live call? (row 4)

**Design.** The greeting and the outbound opening are recorded clips, played with `session.output_audio.fixture.play` (9.2, 10.2).

**Documentation.** No such event is documented. The conversations guide says to play a recording "through your application" at the client or media relay, which a SIP call doesn't have.

**Reading.** `opening` measures the alternative the documentation does offer: the model is told to say the opening exactly, and the script times its first audio after the callee's "hello". It also sends the design's event once and reports what comes back.

### Q6. Does the recording download work with `store: false`? (row 7)

**Design.** `store: false` is the privacy default, and the recording is downloaded after the call (10.2).

**Documentation.** The download serves "the stored Live session", for a session "started with storage enabled", and keeps it 30 days.

**Reading.** `store-false` tries both settings and reports which downloads work. If the download needs storage, the design has to choose between the recording and the privacy default.

### Q7. What does the delegation event carry? (row 3)

**Design.** Under client delegation the runner answers each `session.delegation.created`; the contracts' `question` event has the request's text.

**Documentation.** The event "contains metadata, not task text": an ID and a target. The application answers from the transcript.

**Reading.** `delegation` times both modes as documented. `src/replay.ts` maps the event to a `question` with empty text. The contracts keep their field until the recordings confirm it (a contract change request then).

### Q8. Can Out-A carry the task header, and does a custom header reach the webhook? (row 2)

**Documentation.** Creating an outbound session has no field for SIP headers. Twilio's `<Sip>` sends headers whose names start with `x-`. OpenAI's webhook lists `sip_headers` but doesn't say whether custom ones are included.

**Reading.** Only Out-B needs the header, and `out-b` reports whether it arrived, with the names of every header received.

### Q9. Can an organization's webhook be created by API? (row 15)

**Documentation.** OpenAI's webhooks guide describes the dashboard only.

**Reading.** `webhook-by-api` sends read-only requests to likely paths and reports the answers. It never creates anything. The expected answer is no, which keeps the owner's setup step manual.

### Q10. Which sideband events exist?

**Design.** 10.2 lists `session.started`, `session.usage.updated`, transcript deltas, audio events, `transport.*`, `session.delegation.created`.

**Documentation.** Confirmed: `session.usage.updated` (seconds only), `session.closed` with a reason and final usage, transcript deltas with no end-of-turn marker, `transport.ringing`, `transport.answered`, `transport.failed`, `transport.dtmf.received`. Not described for the sideband: the fields of `session.started`.

**Reading.** The scripts record every message whatever its type, and each check prints the types it saw.

## Scope

### Q11. Which rows does this package cover so far?

**Reading.** The rows that need only OpenAI and Twilio: 1 to 8, 12 (Twilio), 15, 16 and 18. Rows 9 to 11, 13, 14, 17 and 21 to 23 need accounts or services that aren't open yet, and come in later pull requests. Rows 19 and 20 are manual (README).

### Q12. How is row 12 measured without a SIP server?

**Design.** Which SIP answers make Twilio try the next origination address.

**Reading.** These scripts hold no SIP stack: no call audio or signaling reaches our machines, as in the product. `failover-codes` prints what Twilio documents and measures two cases through OpenAI's own SIP address: an address that can't be reached, and a call rejected with a chosen code.

### Q13. May a script change the trunk?

**Reading.** `disaster-recovery` and `failover-codes` change the test trunk's origination addresses for the length of the check and restore them in every case. `twilio-setup` attaches the test number to the trunk only when asked, because that changes where calls to the number go. The scripts are for an account used only for these tests (H1: "isolated").

## Limits

### Q14. What bounds a call if the script dies?

**Design.** Section 19 asks for test calls. It does not say what ends a call when the script that placed it is gone: a closed terminal, a lost connection, a crash.

**Reading.** Every check hangs up its calls when it ends, fails or is stopped with Ctrl+C, and the hangup is registered before the request that places the call is sent. If the process dies anyway, the vendors' own limits end the call:

- A call placed through Twilio carries `TimeLimit` (90 seconds or less). `TimeLimit` is a parameter of the Calls API, and Twilio's documentation ties the limits of its value to the account, so the scripts do not rely on it alone.
- A call OpenAI places ends when the callee hangs up, after 3 minutes of ringing, or after 2 hours.

Money is the last bound. The README asks for a monthly budget on the OpenAI project, and the runbook says to set that budget and a Twilio usage trigger before the first call.

### Q15. What redaction cannot promise

**Design.** AGENTS.md: never commit real phone numbers or customer data. It does not say how sure an automatic redaction has to be.

**Reading.** Redaction works on what it can recognise (Q1). Three things it cannot recognise:

- A number that was never seen in a recognisable form and sits under a key the redactor does not know, such as `{"national":"6505550128"}`. Ten bare digits are also what epoch seconds look like, so they are replaced only where a phone number is expected: in SIP header values, in Twilio's `SipHeader_` and `DialSipHeader_` parameters, and in TwiML's `<Number>`, `<Dial>` and `callerId`.
- National forms outside North America. A known number from another country is replaced in every spelling of its international digits, but not when it is written the national way, which drops the country code and often adds a leading zero.
- A name or a sentence in a field that is not on any list, outside the sideband and the SIP headers.

This is why a person reads a run before it is shared (Q2; README, "After a run"), and why recordings stay in `phase0/runs/`, which git ignores, until then.
