# W1-TW: Twilio carrier adapter

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-TW "Twilio carrier adapter" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-tw-twilio, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-TW reads" in docs/briefs/W1-TW.md; and
design sections 7.1, 7.5, 9.1, 10.2 and 11.3 in docs/design/devresponse-voice-design.md. Read
nothing else of the design unless a question forces you to.
You own: packages/adapters/carrier-twilio/. Write nowhere else. Need a contract change? Open a
contract change request.
Build: Carrier for Twilio: trunks with origination order and the disaster recovery URL; numbers;
SMS, only through the account that holds the number; webhook signatures; Calls with AMD (used in
Wave 2); verified caller IDs.
Done when: carrierContract passes against your HTTP-level fake of Twilio, on Bun and Node 24; trunk
changes are idempotent; plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains: in CI the adapter talks to
an HTTP-level fake of Twilio in its own test/ folder, never to Twilio.
Record anything the design doesn't answer in packages/adapters/carrier-twilio/QUESTIONS.md, choose
the most conservative reading, and flag it in the pull request.
```

## The contracts W1-TW reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites") |
| `src/vendors/carrier.ts` | `Carrier` and what it takes and returns: `TrunkSpec`, `TrunkRef`, `DialAndBridgeInput`, `CarrierEvent`, `CarrierWebhook` and `CallerIdVerification`. Its header states the rule for texts and caller IDs (Q199, Q202) |
| `src/vendors/http.ts` | `RawRequest`, `VerifiedHook` (Twilio signs no time: `signedAt` is null) and `WebhookResponse` |
| `carrierContract` in `src/suites/carrier.ts`, with `src/suites/instance.ts` | The suite you pass, its driver (your vendor fake's side of it: signing webhooks, seeding numbers for sale, caller-ID verification, reading a trunk or number back), and its features `failures`, `clock` and `outbound-registration` |
| `src/fakes/carrier.ts`, `test/carrier.test.ts` and `test/telephony-fixtures.ts` | `FakeCarrier` passing the suite, and a driver to copy from |
| `src/vendors/errors.ts` | `VendorError` and the failure kinds every call and `check()` report |
| `CredentialBinding` and `AdapterOf` in `src/vendors/dependency.ts`; `CredentialResolver`, `Secret`, `TwilioCredential`, `OwnCarrierUnavailableError` and the default credential IDs in `src/vendors/credentials.ts`; `FakeCredentialResolver` in `src/fakes/credentials.ts` | Which account each request uses (Q4, Q5, Q202) |
| `INBOUND_WEBHOOKS` and `ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT` in `src/constants.ts` | The replay window and Twilio's 100 trunks an account. Use the constants, never the numbers |
| `QUESTIONS.md` entries Q3, Q4, Q5, Q6, Q8, Q9, Q12, Q13, Q67, Q79, Q80, Q99, Q102, Q103, Q104, Q107, Q109, Q172, Q199 and Q202 | The readings the suite tests: webhooks and replies (Q3, Q99, Q104), bindings and versions (Q4, Q5), failures (Q6, Q13, Q80), the trunk as a patch with its safety net (Q8), the termination's credentials (Q9), events, segments and caller-ID registration (Q12, Q109, Q172), the trunk limit (Q67), skipped features (Q79), numbers (Q102), caller-ID verification (Q103), AMD `unknown` (Q107), and which account sends a text or shows a caller ID (Q199, Q202) |

## Notes for this repository as it is today

- **The folder doesn't exist yet.** `packages/adapters/carrier-twilio/` is `@devresponse/voice-adapter-carrier-twilio`, of kind `adapter`: it may import the contracts, `packages/core` and the test API, and is the only kind of package that may import a vendor SDK (`twilio` is in `vendorSdks` in `workspace-layout.json`; Appendix A checked its signature check on Bun). Plain `fetch` is fine. Any library you choose has an exact version at least 24 hours old and runs on Bun and Node 24 without `Bun.*` (AGENTS.md, "Dependencies").
- **ID and wiring.** The adapter's `id` is `twilio` (`CarrierId`) and its `vendor` is `twilio`. Export a factory that takes its settings and a `CredentialResolver` and gives the adapter (`AdapterFactory` in `packages/jobs/src/lookup.ts`); the integrator registers it for `carrier` and `carrier.numbers` in `apps/server` after your merge, and your pull request shows the call.
- **Whose account.** Bound to `{ orgId }`, new work uses `credentialFor(orgId, 'twilio')`; bound to `{ credential }`, exactly that credential, which is how later work on a trunk, number or call reaches the account that holds it (`TrunkRef.credentialId`; 7.5 "Trunks", "Per call"); unbound, the operator's default (Q4). `check` uses the credential it is given (7.5 "Validation": `GET /Accounts/{sid}`). An organization with its own Twilio account never gets the operator's: `credentialFor` throws `OwnCarrierUnavailableError` while that account can't be used, and the adapter lets it pass unchanged (Q202). W1-CRED builds the resolver; use `FakeCredentialResolver` in tests.
- **Texts and caller IDs.** `sendText` sends only from a number the bound account holds, and `dialAndBridge` shows only a caller ID the account holds or has verified; anything else throws a `VendorError` `invalid_request` before the request (Q199). A text never moves to another carrier or account: the caller keeps it and tries again (review item 65), which is W1-APPT's, not yours. `sendText` returns the segments when Twilio gives them at once, and the `sms.status` webhook settles them (Q109).
- **Webhooks.** `verifyWebhook` finds the credential by its route token (`byRouteToken`), checks `X-Twilio-Signature` with that credential's auth token over the full URL and the form parameters as Twilio signs them, and answers null, never a check with an empty token, when the credential has none (Q2, Q3). Twilio signs no time, so `signedAt` is null and event-ID de-duplication alone applies: choose the `eventId` that stays the same when Twilio retries the same webhook, and record it (Q104). Adapters keep no state: what the AMD reply needs travels in your own callback URL, which the signature covers (Q3). The contracts' fakes sign with a provisional scheme of their own (Q99); your vendor fake signs as Twilio does.
- **Trunks.** `ensureTrunk` creates the trunk named `spec.name` or patches it: a field the spec leaves out keeps its value, `null` removes it, and `origination` is required only to create (Q8). Reordering origination is how inbound fails over (7.3), and rotating the termination's credential list is monthly (12), so neither may undo the other or drop the disaster recovery URL, the safety net. "Trunk changes are idempotent": a second call with the same spec changes nothing at Twilio, and your tests show it from the requests your vendor fake received. Twilio allows `ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT` trunks an account, and 7.5 uses subaccounts past that: if your adapter can't reach that number in Wave 1, refuse a trunk past the limit with a clear `VendorError` and record the reading. Whether the constant moves into your package is the integrator's call (Q67).
- **Calls with AMD (Wave 2).** `dialAndBridge` and the AMD webhook are used in Wave 2, but you build and test them now: a human is bridged to the engine's SIP address with the `X-DR-Task` header, and a machine gets the organization's voicemail recording (9.2). What AMD `unknown` does is yours to settle with W2-DIAL; the conservative reading, which the fake follows, plays the voicemail, so the agent never talks to a machine (Q107). `hangUp` is idempotent.
- **Caller IDs and registration.** `verifyCallerId` and `confirmCallerId` use Twilio's verified caller IDs, where Twilio calls the owner, who enters the code you return (Q103). `registerOutboundNumber` uses Trust Hub (SHAKEN/STIR and CNAM; Q12, Q172). If Twilio's approval can't be shown in your vendor fake, list `outbound-registration` in the run's `skip` and say so in the pull request.
- **Tests.** No vendor key may be in GitHub (AGENTS.md, "Where keys live"), and CI runs only Postgres. So the suite runs in CI against an HTTP-level fake of Twilio in `test/`, built from Twilio's API reference: take the base URL or `fetch` as an option so a test can answer for it. Skip only a feature that fake truly can't give, and say in the pull request which features ran. Use only fictional `+1 NPA 555 01xx` numbers.
- **Live runs.** Running the suite against Twilio (README "Contract suites"; Q81) waits for the protected GitHub environment that only Yuri creates. Until then, the README gives the command that runs the suite against a test account with keys from the shell, for the operator. `phase0/src/twilio.ts` shows what phase 0 checks against Twilio today; read it, but don't import it.
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch. Build a made-up key, token or signing secret at run time from short parts, and never commit a vendor's published test-vector secret (the first batch lost a pull request to one).
- **Required settings.** A variable your `env.ts` makes required fails the smoke, roles and image checks until `apps/server/check-env.json` has a made-up value for it, which only the integrator can add. Prefer optional settings, with a call that fails `auth` naming the missing one; if one must be required, give its placeholder in your README and pull request, and tell the integrator.
