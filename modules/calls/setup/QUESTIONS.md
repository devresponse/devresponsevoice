# Questions: W1-SETUP (call setup)

Questions the design, the contracts and the brief don't answer, with the reading this package took (AGENTS.md rule 9). Each is flagged in the pull request that adds it.

## Q1. What does a retried engine webhook answer?

10.1: every handler is idempotent on the provider's event ID; the brief: "the same incoming call twice answers as the first did and writes nothing more". The first answer was a vendor request (GPT-Live's accept or reject) followed by an empty 200, or, on engines that take their answer in the webhook's response (Ultravox, ElevenLabs, phase 3), a body with the plan or the rejection. Call setup keeps no copy of that body, and asking the vendor again would accept or reject the call a second time.

Reading: once a call row exists for the engine and its call ID (`calls` unique on `engine, engine_call_id`), a retry answers an empty 200 and calls nothing: on GPT-Live that is exactly what the first answer returned. That covers a retry that arrives while the first is still answering (its row is `ringing`): the first answers the call, and nothing answers it twice. A refusal that leaves no row (404) is rejected again, and when the vendor refuses that second reject the webhook still answers an empty 200 (Q7 of the contracts: the carrier moves on after its no-answer timeout). **Open for phase 3:** an engine that takes its plan in the response gets an empty 200 on a retry, so its adapter (W3-UV, W3-EL) must say whether its vendor retries a webhook whose first response it received, or call setup must keep the first body.

## Q2. Which organization deletion makes a number not served?

The brief: a number "whose agent or organization was deleted" is not served (404). `orgs.kit_status` is `deleted` once the kit says so (6.4), and the limits treat `suspended` and `deleted` alike as suspended (contracts Q255), which passes the call on (503).

Reading: `kit_status` `deleted` is a number not served (404, no row): the organization is gone and its data waits for the purge. A suspension (by the operator, or the kit's `suspended`) is the limits' refusal: 503 to the safety net, with a row.

## Q3. The URL a signature is checked over, without VOICE_PUBLIC_ORIGIN

`RawRequest.url`: "Behind a proxy the edge rebuilds it from the configured public origin." api-kit's `VOICE_PUBLIC_ORIGIN` is optional.

Reading: the configured origin when it is set, the request's own origin otherwise (right only without a proxy, as on a developer's computer). The same origin is the plan's `ToolAccess.edgeUrl`. Nothing is refused when it is unset: a vendor whose signature covers the URL (Twilio) then fails verification (401) behind a proxy, which the runbook explains. `usePublicOrigin(services, origin)` sets it for one `Services`.

## Q4. The hours check repeats a contracts reading

**Answered by #112** (contracts Q263): call setup now uses the contracts' `referenceOpeningAt`, `localDateAt` and `wallClockMs`; its copy (`src/hours.ts`) is gone.

6.2 and the brief have call setup tell the agent whether the organization is open now and when it next opens. The contracts give the reading only in a fake (`referenceOpenAt` in `src/fakes/rules.ts`), which product code may not import, and W1-KNOW keeps its own copy (`modules/knowledge/service/src/hours.ts`).

Reading: `src/hours.ts` applies the same reading (OrgOpeningInterval and OrgClosure, contracts Q153: a skipped time moves forward, a repeated one is its first pass), and adds the next opening within 15 days. **Change request, for the integrator:** move `referenceOpenAt` into the contracts' main entry with a next-opening helper, as appointments Q16 does for `referenceNumberGuard`, so that call setup, W1-KNOW and the dialer can't drift apart; this package then drops its copy.

## Q5. An agent with no voice for the engine

8: `agents.voices` maps each engine to a voice, and may be empty; `SessionPlan.voice` is required. No contract gives a default voice per engine.

Reading: a call whose agent has no voice for the engine the webhook came from can't be answered as designed: the row ends `failed` (`engine_failed`) and the call is passed on (503), as any plan that can't be built is (briefs QUESTIONS.md Q21), with the log line `call_setup.plan_failed`. The carrier then tries the next engine, where the agent may have one, and finally the safety net. **For W1-API and Yuri:** require a voice for every `voice.inbound` engine on save, or give each engine a default voice in the contracts.

## Q6. Offering transferCall to an agent with no transfer target

10.3 offers transferCall on every inbound call (and on outbound calls whose task allows transfers). An agent whose `transfer_targets` is empty can only fail with it.

Reading: transferCall is minted into the token only when the agent has at least one transfer target. The ToolDispatcher's gates are unchanged.

## Q7. An Out-B bridge's rows and events

9.2 step 3: call setup "recognises the task and accepts with the outbound plan". The row is the dialer's (W2-DIAL), and the dialer raises `call.started` when it places the call (the event's description: "an outbound call was placed").

Reading: call setup writes only `engine_call_id` on the dialer's row (so a retried bridge answers as the first did), raises no event and changes no status: whether the leg was answered reaches the dialer through the carrier's statuses (DialerProgress). Once the engine accepts, it hands the call to the runners (contracts Q258; a call already waiting is left as it is). When the engine refuses the answer, the bridge is passed on (503), the health sample is recorded, and the row stays the dialer's to end. A bridge is accepted only when the call is outbound, not ended, not bridged yet, on the webhook's engine, on a route whose method is `carrier-dials`, with the webhook's credential the engine credential the dialer resolved for the call (`calls.credential_id`, which also keeps an organization's own credential to its own tasks), and its task, read in the organization's transaction, is `in_progress`. Until W2-TASK's service is wired, no task can be confirmed and every bridge is a number not served.

## Q8. The outbound opening without a first name, and in French

**Answered by #112** (contracts Q264): `outboundOpening` is in the contracts beside `inboundNotice`, with these sentences; call setup imports it.

9.2 "Opening": "Hello, this is the automated assistant for {organization}. This call is recorded. Am I speaking with {first name}?". A contact may have no name (8 `contacts.name`), and the design gives no French wording. No contract builds the opening, which the dialer (W2-DIAL) needs too.

Reading: the first name is the first word of the contact's name. Without a name, the question is left out. In French (the language the callee prefers, else the agent's first): "Bonjour, ici l'assistant automatisé de {organization}. Cet appel est enregistré. Est-ce que je parle à {first name}?", a draft beside the inbound notice's for Yuri (review item 104). **Change request, for the integrator:** an `outboundOpening` helper in the contracts, beside `inboundNotice`, which call setup and the dialer both use.

## Q9. The language of a call whose agent lists none

8: `agents.languages` may be empty; the plan's language is "the agent's first".

Reading: the organization's `locale` when the agent lists none.

## Q10. A hand-over that fails after the engine accepted

Contracts Q258: the answer, `call.started` and the hand-over commit in one transaction once the engine accepted. If that transaction fails, the engine already has the call.

Reading: the caller keeps the agent (the tools work, since the row was committed before the answer), the webhook returns the engine's answer, and the error line `call_setup.handoff_failed` names the call, so the operator knows no runner followed it (runbook). The row stays `ringing` until the operator ends it (runbook).

## Q11. Which organization a text's status belongs to

**Answered by #112** (contracts Q265): the parameter is `CARRIER_STATUS_URL_PARAMS.number`, and `Carrier.sendText`'s documentation tells senders to add it.

10.1 sends a text's status to `/hooks/{carrier}/{routeToken}/sms`, and `sms.status` carries only the carrier's message ID and segments, not the sending number. The limits count segments per organization (14.4), and a credential of the operator's default account holds every organization's numbers, so the credential alone doesn't name one.

Reading: whoever sends a text (W1-APPT, W2-DIAL, later W2 texts) puts the sending number on the status URL as the `number` query parameter (`STATUS_NUMBER_PARAM`), as the dialer puts the call's ID on a leg's status URL (contracts Q174). The carrier's signature covers the URL. Call setup counts the segments only when that number is in `phone_numbers` and its `credential_id` is the webhook's credential (an organization's own account can't sign for another's number); anything else is dropped with `call_setup.text_status_not_ours`. **Change request, for the integrator:** say this beside `Carrier.sendText`'s `statusUrl` in the contracts, so senders add it.

## Q12. Which carrier statuses reach the dialer, and in which phase

`CarrierCallStatus` has eight values and `LegProgress` three kinds.

Reading: `queued` says nothing yet and `canceled` is the dialer's own hang-up, so neither is reported. `ringing` is ringing; `answered` and `completed` are answered (the AMD webhook decides human or machine, 9.2). `busy` and `no_answer` fail in phase `ringing`; `failed` fails in phase `pre_ring`. The SIP code is passed as received, and `failure` is null: the leg failed at the callee, not at a vendor. A status is reported only when the call is outbound and has a leg placed with the webhook's credential (`call_attempt_legs.credential_id`; contracts Q174). The event ID is passed on, and the dialer drops a repeat.

## Q13. An opt-out while consent isn't wired

11.3: a STOP reply withdraws consent to texts. ConsentService is W2-CONS's, in Wave 2.

Reading: until it is wired, the opt-out is dropped, with the error line `call_setup.consent_not_wired` (no number in it); Wave 1 sends no marketing texts. Once wired, each STOP is recorded (channel `sms`, purpose `any`, `withdrawn`, source the carrier's message ID, the word as wording). A repeated STOP is recorded again: the consent log is append-only and the latest record wins (11.3). The opt-out words are STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, ARRET and ARRÊT, alone in the text, in any case; any other text is dropped, since phase 1 has no inbox.

## Q14. What `voice.call_setup.duration` counts

Contracts Q269 and METRICS.CALL_SETUP_DURATION time call setup "from the call-setup webhook's arrival to Voice's answer to the engine", once per incoming call, by outcome.

Reading:
- **Start** is the moment the route handler starts (`performance.now()`), before the route token lookup and the signature check, which are part of what the engine waits for. **End** is the engine's `answer` or `reject` returning, before the hand-over transaction after an accept (contracts Q258): the caller already has the agent at that point.
- **Outcomes.** `accepted` when the engine took the plan. `rejected` when call setup refuses on purpose: a number or bridge it doesn't serve (404), a blocked caller (603), an organization out of minutes, at its cap or suspended (503). `failed` when it couldn't answer: the engine refused the answer, the plan couldn't be built, a service wasn't wired or anything else threw (503), and also when the reject itself failed at the vendor, since the call then got no answer from Voice.
- **Out-B bridges** count too: a bridge is the same webhook, and its answer is what the callee waits on. The metric has no direction attribute.
- **Not counted:** a retried webhook for a call that has a row (the platform read), and a copy that lost the race to write the row (unique violation). A refusal that leaves no row (404) has nothing to find a retry by, so a retried 404 records `rejected` again. That inflates `rejected`, which no SLO counts.
- Signature failures and unknown route tokens (401, 404 before the call is read) aren't incoming calls Voice answered, so they record nothing.

## Q15. Reporting a refused organization key

7.5 "On failure": a key the vendor refuses is marked invalid at once and its owners and the operator are told. Call setup's answers and rejects recorded only a health sample (found by Check 1, Voice PR #167).

Reading: after every health sample (the answer and the reject, inbound and Out-B alike), a failure of `auth` or `quota` on a credential whose `source` is `org` is reported with `CredentialResolver.reportFailure(id, kind, reason, version)`, at the webhook credential's version, with the reason `the <adapter> adapter reported <kind>` (as failover's `#recordWork`). The vendor's own message isn't passed, since call setup logs and stores codes only. The operator's credential is never reported. A report that fails is logged (`call_setup.credential_report_failed`) and the call goes on. What the call itself should do meanwhile is open for Yuri (apps/server QUESTIONS.md Q11): today it goes to the safety net.

## Moved: texts to the sms module (Dec 29, 2026)

Q11 and Q13 now hold in modules/sms/service: call setup still checks the signature, and passes `sms.received` and `sms.status` to `SmsService.carrierEvent`. The lines `call_setup.text_status_not_ours` and `call_setup.consent_not_wired` became `sms.status_not_ours` and `sms.consent_not_wired`; texts are kept, and an opt-out also puts the number on the business number's STOP list (`sms.opt_outs`). Without the sms module wired, call setup logs `call_setup.sms_not_wired`.
