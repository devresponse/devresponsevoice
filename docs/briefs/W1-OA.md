# W1-OA: GPT-Live engine adapter

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-OA "GPT-Live engine adapter" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-oa-gptlive, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-OA reads" in docs/briefs/W1-OA.md; and
design sections 4.1, 9.1, 9.3, 10.2 and 19 in docs/design/devresponse-voice-design.md. Read nothing
else of the design unless a question forces you to.
You own: packages/adapters/engine-gptlive/. Write nowhere else. Need a contract change? Open a
contract change request.
Build: VoiceEngine for GPT-Live: webhook verify, accept with store: false, reject, hang up, refer,
recording, sideband client, placeCall (used in Wave 2), a re-attach attempt.
Done when: voiceEngineContract passes against your HTTP-level fake of the vendor, on Bun and
Node 24; recorded phase 0 traffic replays cleanly; plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains: in CI the adapter talks to
an HTTP-level fake of OpenAI in its own test/ folder, never to OpenAI.
Record anything the design doesn't answer in packages/adapters/engine-gptlive/QUESTIONS.md, choose
the most conservative reading, and flag it in the pull request.
```

## The contracts W1-OA reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites") |
| `src/vendors/voice-engine.ts` | `VoiceEngine` and everything it takes and returns: `EngineCapabilities`, `SessionPlan` with `checkSessionPlan`, `inboundNotice` and `VENDOR_STORES_CONVERSATION_DEFAULT`, `ToolAccess`, `IncomingCall`, `AnswerResult`, `LiveSession`, `VoiceEvent`, `PlaceCallInput`, `TerminationRef` and `RecordingState` |
| `src/vendors/http.ts` | `RawRequest`, `VerifiedHook` and `WebhookResponse` |
| `voiceEngineContract` in `src/suites/voice-engine.ts`, with `src/suites/instance.ts` | The suite you pass, its driver (your vendor fake's side of it: signing webhooks, emitting sideband events, ending calls, losing the channel, refusing a key), and its features `clock`, `failures` and `pending-recording`. Its header shows a run against an OpenAI vendor fake |
| `src/fakes/voice-engine.ts`, `test/voice-engine.test.ts` and `test/telephony-fixtures.ts` | `FakeVoiceEngine` passing the suite, a driver to copy from, and `FAKE_ENGINE_CAPABILITIES` |
| `src/vendors/errors.ts` | `VendorError` and the failure kinds every call and `check()` report |
| `CredentialBinding` and `AdapterOf` in `src/vendors/dependency.ts`; `CredentialResolver`, `Secret`, `OpenAiCredential` and the default credential IDs in `src/vendors/credentials.ts`; `FakeCredentialResolver` in `src/fakes/credentials.ts` | Which key each request uses (Q4, Q5, Q73) |
| `INBOUND_WEBHOOKS`, `SIP_REJECT_STATUS` and `PLAN_CALL_LIMIT_SECONDS` in `src/constants.ts` | The replay window, the reject codes and the call limit. Use the constants, never the numbers |
| `QUESTIONS.md` entries Q2, Q4, Q5, Q6, Q7, Q9, Q12, Q13, Q25, Q79, Q80, Q99, Q100, Q104, Q105, Q106, Q198, Q200 and Q201 | The readings the suite tests: webhook signatures and the signed time (Q2, Q99, Q104), bindings and versions (Q4, Q5), failures (Q6, Q13, Q80), what `answer` and `reject` return and hand the engine (Q7, Q105), the termination's credentials (Q9), events, recordings and clips (Q12), tool results (Q25), skipped features (Q79), capabilities and names in the fakes (Q100, Q106), `store` (Q198), what only GPT-Live is known to do (Q200), and the inbound notice (Q201) |

## Notes for this repository as it is today

- **The folder doesn't exist yet.** `packages/adapters/engine-gptlive/` is `@devresponse/voice-adapter-engine-gptlive`, of kind `adapter`: it may import the contracts, `packages/core` and the test API, and is the only kind of package that may import a vendor SDK (`openai` is in `vendorSdks` in `workspace-layout.json`). Plain `fetch` is fine. Any library you choose has an exact version at least 24 hours old and runs on Bun and Node 24 without `Bun.*` (AGENTS.md, "Dependencies").
- **ID and wiring.** The adapter's `id` is `gpt-live` (`EngineId`) and its `vendor` is `openai`. Export a factory that takes its settings and a `CredentialResolver` and gives the adapter (`AdapterFactory` in `packages/jobs/src/lookup.ts`); the integrator registers it in `apps/server` after your merge, and your pull request shows the call. `can` says what GPT-Live really does, which the design reads as everything (Q100); if the vendor's reference says otherwise, record it and flag it.
- **Whose key.** Bound to `{ orgId }`, new work uses `credentialFor(orgId, 'openai')`; bound to `{ credential }`, exactly that credential, which is how everything after a call starts keeps the call's version (7.5 "Per call"; Q5); unbound, the operator's default (Q4). `verifyWebhook` finds the credential by its route token (`byRouteToken`) and checks with that credential's webhook secret, and answers null, never a check with an empty key, when there is none (Q2, Q73). `sipUri`, `check` and `prepare` use the credential they are given. W1-CRED builds the resolver; use `FakeCredentialResolver` in tests. Never log a key or a whole request: `Secret` keeps a key out of logs, and a webhook body holds a caller's number.
- **The vendor's API.** 10.2 lists the calls and the sideband messages as the design understood them, and section 19 lists what phase 0 verifies. Build to OpenAI's current API reference, and where it differs from 10.2, follow the reference, record the difference and flag it. `phase0/src/openai-live.ts` and `phase0/src/replay.ts` show what phase 0 found so far, including a provisional mapping of sideband messages to `VoiceEvent`; read them, but don't import them (an adapter imports only the contracts, core and the test API).
- **Answering.** `answer` and `placeCall` run `checkSessionPlan` first and throw its TypeError before any vendor request. The plan's `vendorStoresConversation` (default `VENDOR_STORES_CONVERSATION_DEFAULT`, false) sets `store` (Q198). Every inbound plan carries the platform's notice that the caller is talking to an AI and that the call is recorded, which is said before the organization's greeting (Q201). How GPT-Live delivers it, in the instructions or as the first thing said, is yours and W1-SETUP's to settle (contracts open item, Q201): choose the way that can't be skipped, record it, and flag it.
- **The sideband.** `follow` attaches to the call's event channel and delivers each message as a `VoiceEvent`; calling it again after a lost channel re-attaches (9.3). Appendix A checked the OpenAI SDK's sideband client and a native WebSocket client, each opening with its auth header, on Bun only. Node 24's built-in client may not take such a header, so prove the client you choose on both runtimes in a test.
- **Recordings and clips.** `recording` answers `pending`, never a `VendorError`, while the vendor is still preparing it, including a bare 404 right after the call (Q12). The 24-hour give-up is the recording job's, not yours, and is still for Yuri to confirm. `renderClip` is yours too (Q12): Yuri may still choose a speech dependency with two adapters instead, so keep it a small, separate part of the adapter.
- **`placeCall`.** Wave 2 uses it, but you build and test it now. The engine dials through the carrier's termination with the SIP digest credentials in `TerminationRef.auth`, never an IP allow-list alone (Q9). W1-CRED keeps the password; you only receive it, as a `Secret`.
- **Tests.** No vendor key may be in GitHub (AGENTS.md, "Where keys live"), and CI runs only Postgres. So the suite runs in CI against an HTTP-level fake of OpenAI in `test/`, built from OpenAI's API reference, with a WebSocket side for the sideband: take the base URL or `fetch` (and the socket factory) as options so a test can answer for them. Skip only a feature that fake truly can't give, and say in the pull request which features ran.
- **Recorded phase 0 traffic.** No reviewed recording is in the repository yet: Yuri's first test calls make them, and a person reads a run before it is copied to `phase0/fixtures/` in a pull request (`phase0/QUESTIONS.md` Q2; recordings are one JSON object per line, `phase0/src/fixture.ts`). Write the replay test now against a hand-made recording in that format in your `test/` folder: every recorded webhook and sideband message parses into the contracts' types, or the adapter records why it ignores it. Redaction removes signatures, so the test checks parsing, not verification. Your pull request says the real recordings are still to come, and the integrator runs the test on them when they arrive (P0-2).
- **Live runs.** Running the suite against OpenAI (README "Contract suites"; Q81) waits for the protected GitHub environment that only Yuri creates. Until then, the README gives the command that runs the suite against a sandbox project with keys from the shell, for the operator.
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch. Build a made-up key, token or signing secret at run time from short parts, and never commit a vendor's published test-vector secret (the first batch lost a pull request to one).
- **Required settings.** A variable your `env.ts` makes required fails the smoke, roles and image checks until `apps/server/check-env.json` has a made-up value for it, which only the integrator can add. Prefer optional settings, with a call that fails `auth` naming the missing one; if one must be required, give its placeholder in your README and pull request, and tell the integrator.
