# Questions: Twilio carrier (W1-TW)

Questions the design didn't answer while building the Twilio adapter, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. Twilio's behaviour marked *(phase 0)* is taken from its API reference and is checked against recorded traffic in P0-2.

### Q1. SDK or plain fetch?

**Design.** `twilio` is an allowed vendor SDK for adapters (workspace-layout.json); Appendix A checked its signature check on Bun.

**Reading.** Plain `fetch` and `crypto.subtle`, no SDK: the adapter uses a few dozen endpoints, the HTTP-level fake answers them directly, and the same code runs on Bun and Node 24 with no dependency to keep at least 24 hours old.

### Q2. Which event ID does a Twilio webhook get?

**Design.** 10.1: every handler is idempotent on the provider's event ID. Twilio signs no time, so de-duplication alone guards against a replay (contracts Q104).

**Reading.** An ID built from what identifies the event, so a redelivery of the same webhook gets the same ID: `amd:<CallSid>:<AnsweredBy>`, `call-status:<CallSid>:<CallStatus>:<SequenceNumber>`, `sms:<MessageSid>:<MessageStatus or SmsStatus>`. Any other webhook gets `<kind>:` and a hash of its sorted parameters. Twilio's `I-Twilio-Idempotency-Token` header is not used, because the signature doesn't cover headers.

### Q3. Termination's geographic permissions

**Design.** `TrunkSpec.termination.geo`; 12: "Geo permissions CA and US only".

**Reading.** Twilio's voice dialing geographic permissions are per account (or subaccount), not per trunk *(phase 0)*. `ensureTrunk` only turns on the low-risk numbers of the countries the spec lists (Voice v1 `DialingPermissions`, read first so a second call writes nothing). It never turns a country off, because that would change every trunk and call of the account. Turning every other country off is a one-time operator step in the runbook.

### Q4. How does a trunk know its termination is current?

**Design.** `ensureTrunk` is idempotent, and rotates the credential list to a new username and password (7.3; 12). Twilio never returns a SIP credential's password.

**Reading.**

- The credential list's FriendlyName is `<credentialRef>~<fingerprint>`: the first 16 hex characters of SHA-256 over `drv-termination-v1`, the username and the password. The same spec again writes nothing; a new password writes the password, then the name. A fingerprint of a long random password reveals nothing useful, and anyone who can read it can already change the trunk. The credentialRef is at most 47 letters, digits, `.`, `_` or `-`.
- The list is the account's list of that name, so two trunks in one account that name the same credentialRef share it, as `credentialRef` "names the carrier's credential list".
- A new username is added before the old one is removed, so the list is never empty.
- The termination domain is `<trunk SID in lower case>.pstn.twilio.com`, unique because the SID is, set the first time a spec asks for termination. `terminationUri` is `sips:<domain>:5061`, the domain over TLS on Twilio's TLS port, while a credential list is attached: engines reach the carrier over SIP/TLS (contracts Q251), and GPT-Live takes only a `sips:` address. Phase 0's Out-A check dials the same form.
- `termination: null` detaches the credential lists from the trunk. The list stays in the account, in case another trunk uses it, and the domain stays: without a credential list Twilio refuses every termination call *(phase 0)*.
- Twilio wants a SIP password of at least 12 characters with a digit and mixed case. The suite uses shorter test passwords and the fake doesn't check; `drv ops prepare` and the rotation job (W1-CRED, contracts Q244) must generate passwords that meet the rule.

### Q5. Past 100 trunks in an account

**Design.** 7.5: Twilio allows 100 trunks an account (`ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT`), so past that we use subaccounts.

**Reading.** Subaccounts are not built in Wave 1. Creating a trunk in an account that already holds that many fails with `invalid_request` naming the limit; patching an existing trunk still works. Whether the constant moves into this package is the integrator's call (contracts Q67).

### Q6. Caller-ID verification: what is "failed" and "unsupported"?

**Design.** 11.3; contracts Q103: `confirmCallerId` answers `failed` after a wrong code.

**Reading.**

- A number the account holds, or one already in its verified caller IDs, is `verified` without a new verification.
- `verifyCallerId` creates a validation request (`POST OutgoingCallerIds.json`) and answers `pending` with Twilio's code, which the owner enters on Twilio's call. Twilio error 21450 (already verified) answers `verified`. Errors 21211, 21214, 21216 and 21217 (not a valid or reachable number, or one the account may not call) answer `unsupported` *(phase 0: confirm the codes)*.
- Twilio reports a failed verification only to the validation request's status callback, which the `Carrier` interface has no route for, and the adapter keeps no state. So `confirmCallerId` reads the account's newest call to the number, which is Twilio's verification call (the request returns its `call_sid`): still going is `pending`; over, with the number still not a verified caller ID (checked twice), is `failed`. A different call to the same number made since would be read the same way: the owner is then asked to verify again, which is safe *(phase 0: confirm that verification calls appear in the account's calls)*.
- A code passed to `confirmCallerId` is ignored: Twilio has nothing to submit it to.

### Q7. Text segments on `sms.status`

**Design.** 14.4; contracts Q109: `sendText` returns the segments when the carrier knows them at once, and `sms.status` settles them.

**Reading.** `sendText` returns Twilio's `num_segments` from the create answer. Twilio's status callbacks carry no segment count *(phase 0)*, so `handleWebhook` reads the message (`GET Messages/{sid}.json`) with the webhook's own credential, as the interface allows. If that read fails, the event still carries the status, with `segments: null`, and a later status settles them: a status is never lost to a failed read. The contract suite's `handleWebhook` failure point is an AMD webhook, which makes no request here, so the driver answers `false` for it; `twilio.test.ts` covers the read's failure instead.

### Q8. AMD: which mode, and what do `unknown` and fax get?

**Design.** 9.2: a human is bridged, a machine gets the voicemail. 11.3: "a generic recording after the beep". Contracts Q107.

**Reading.** Synchronous AMD with `MachineDetection=DetectMessageEnd`: Twilio requests the AMD URL once it has decided (after the beep for a machine), and the reply's TwiML bridges (`<Dial><Sip>`, with each header as a URI parameter) or plays the voicemail and hangs up. What the reply needs (the SIP address, the headers, the voicemail URL) rides in the AMD URL's own query (`dr_sip`, `dr_headers`, `dr_vm`), which Twilio's signature covers. `unknown` gets the voicemail, so the agent never talks to a machine; W2-DIAL may decide otherwise. A fax reads as `machine` and is hung up on without a message. A human AMD webhook without the bridge parameters hangs up rather than leaving the callee waiting. Only `X-` headers are allowed on the bridge: Twilio passes no others, so `dialAndBridge` refuses them before dialling.

### Q9. `registerOutboundNumber` (Trust Hub)

**Design.** 10.2 and 11.3: outbound numbers are registered in Twilio's Trust Hub (SHAKEN/STIR and CNAM). Contracts Q12, Q172.

**Reading.** Not built in Wave 1: the carrier has no `registerOutboundNumber`, and the suite runs with `outbound-registration` skipped. Per number it means assigning the number to the account's approved SHAKEN/STIR trust product and to a CNAM trust product that carries the display name (`ChannelEndpointAssignments`), each reviewed by Twilio, and a CNAM name per organization needs a trust product per organization. Which trust products exist, who creates them, and how a name maps to one is for W2-CID and phase 0; the adapter adds the method once that is settled.

### Q10. Removing the safety net

**Design.** `disasterRecoveryUrl: null` removes it (TrunkSpec).

**Reading.** The trunk is updated with an empty `DisasterRecoveryUrl` *(phase 0: confirm Twilio clears it this way)*.

### Q11. SRTP and TLS on the trunk

**Design.** 9.1: the trunk sends the INVITE over TLS, the audio as SRTP.

**Reading.** The transport is the origination address's own (`;transport=tls` in the engine's SIP URI). The trunk's `Secure` flag, which makes Twilio require SRTP, is left at Twilio's default, because turning it on for an engine that doesn't offer SRTP fails every call. Whether to set it, per engine, waits for phase 0.

### Q12. Which webhooks verify?

**Design.** 10.1; contracts Q2, Q3.

**Reading.** Form-encoded POSTs and GETs, signed over the full public URL and the form parameters; repeated names are signed with their distinct values sorted, as Twilio's helper libraries do. A JSON body (Twilio's `bodySHA256` scheme) is not used by any webhook this adapter sets up, and is refused.

### Q13. Hanging up

**Design.** `hangUp` is idempotent (9.2, 10.4).

**Reading.** It reads the call first and does nothing when it is already over; otherwise it sets `Status=completed`, which Twilio applies to a queued, ringing or connected call. Twilio's error 21220 (no longer in progress), from a call that ended in between, counts as done.

### Q14. Probe calls: script, voices and status

**Design.** 13.4 synthetic probe calls; contracts Q270 (`placeProbeCall`, `probeCallStatus`).

**Reading.**

- The script is sent inline as `Twiml` on `POST Calls.json`: per step a `<Pause length>` or a `<Say>`, then `<Hangup/>`. Every line is XML-escaped, though `ProbeLineSchema` already keeps markup out. `Timeout` is the ring limit and `TimeLimit` the duration limit; no `MachineDetection`, no `Url`, no status callback.
- Voices: French lines use `language="fr-CA"` with `voice="Polly.Gabrielle-Neural"`, a Canadian French neural voice in Twilio's text-to-speech list. Twilio lists no Polly or Google voice for `en-CA`, so English lines use `language="en-CA"` with no voice, and Twilio speaks them in the voice the account's Text-to-Speech Language Mapping gives en-CA (runbook) *(phase 0: confirm en-CA is accepted and which voice it gets)*.
- `probeCallStatus` reads `GET Calls/{sid}.json` with the bound credential: `queued`, `initiated` to queued, `ringing`, `in-progress` to answered, `completed`, `busy`, `no-answer` to no_answer, `failed`, `canceled`. `durationSeconds` is the call's `duration`, null while Twilio gives none. `sipCode` is always null: the call resource holds none. A 404, another account's call included, and an ID that can't be a Twilio SID are `not_found`.

### Q15. Code calls: keys, voices and status

**Design.** None yet; contracts Q280 (`placeCodeCall`, `codeCallReply`).

**Reading.**

- The first words are sent inline as `Twiml` on `POST Calls.json`: a `<Gather numDigits="1">` whose `action` is the key webhook, said twice, then `<Hangup/>`. With no key pressed Twilio never calls the action, so an answering machine hears the words and the call ends. The code isn't in the request.
- Voices and languages are the probe calls' (Q14). `StatusCallback` is asked for `completed` only, which also comes for busy, unanswered and failed calls.
- The key webhook answers more TwiML, checked and escaped as every line is. A key webhook retried by Twilio gets the same answer.
