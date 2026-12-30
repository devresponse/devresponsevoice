# Questions: F3 Contracts

Questions the design didn't answer while writing the contracts, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them through a contract change request.

## Vendor interfaces (10.6)

10.6 sketches the interfaces in a few lines each. These are the places where the contracts had to add to the sketch or settle a detail it left open.

### Q1. Which dependencies bind document extraction and new numbers?

**Design.** 7.1 and 7.4 give document extraction a live adapter (`local`) and a reserve one (`azure_di`), and 10.6 defines `DocumentExtractor`, but 7.2's list of `vendor_bindings` dependencies doesn't name it. 7.1 keeps a number with the carrier that holds it and moves new numbers only by operator, while 7.2 has one `carrier` binding, which may switch automatically.

**Reading.**

- `document.extraction`, added to `DEPENDENCIES` and `AdapterMap` (`src/vendors/dependency.ts`). Until `azure_di` is coded its binding holds `local` alone.
- `carrier.numbers`, a `Carrier`: where new numbers, and the trunk a new number needs, are bought. It is in `MANUAL_ONLY_DEPENDENCIES`, so `BindingSchema` refuses it in any mode but `manual`, and only an operator switches it. A number already bought stays with the carrier that holds it, and its texts go out through that carrier, not the `carrier` binding (Q199); outbound calls follow the route list. `drv ops failover carrier` moves both bindings.

**See also.** Q197: `payments` is now manual-only beside `carrier.numbers`, and an automatic switch of `search.index` goes only to `postgres`, wherever it stands in the order (Q246). Q199: a text is sent only by the carrier and the account that hold its number, and waits while that carrier is down (review item 65), so texts never follow the `carrier` binding.

### Q2. How does a voice engine's webhook become a `VerifiedHook`?

**Design.** 10.6 gives `VoiceEngine.parseIncoming(hook: VerifiedHook)` but nothing that produces a `VerifiedHook`. The carrier has `verifyWebhook(req, routeToken)`. Each engine signs differently (OpenAI's `whsec_` secret per project, 7.5; Ultravox; ElevenLabs), and 10.1 says the route token names the credential whose secret checks the signature. 12 gives a 5-minute replay window without saying who applies it.

**Reading.** `VoiceEngine.verifyWebhook(req: RawRequest, routeToken): Promise<VerifiedHook | null>`, mirroring the carrier. `RawRequest` and `VerifiedHook` are defined in `src/vendors/http.ts`; the hook carries the credential, the provider's event ID that handlers are idempotent on (10.1), the query string and `signedAt`. It returns null for an unknown token, a credential with no webhook secret yet (it never checks with an empty key), a bad signature, or a signed time more than `INBOUND_WEBHOOKS.REPLAY_WINDOW_MS` before or after now. The adapter applies the window, because only it knows where its vendor puts the signed time. `Carrier.verifyWebhook` does the same, and `BillingProvider.parseWebhook` throws in the same cases. `signedAt` is null where the vendor signs no time (Twilio): there event-ID de-duplication alone applies, and call setup keeps the IDs for at least the vendor's retry horizon. Every engine's vendor signs one, so `VoiceEngine.verifyWebhook` never answers a null `signedAt`, and the engine suite requires it on every webhook, with `clock` and without it. The window includes its edges: a time exactly `INBOUND_WEBHOOKS.REPLAY_WINDOW_MS` from now is taken, and one a second further is refused. The suites' `clock` tests check both edges, at whole seconds where the vendor signs whole seconds; without `clock` they keep a one-minute margin. An empty secret counts as none: the engine and carrier suites sign for a credential without a secret with an empty key, as a forger could, and with another credential's secret, and require null both times (the carrier suite where the carrier's credential type has an optional webhook secret: not Twilio's, whose auth token always signs). The billing suite has its driver sign a completed checkout's webhooks with an empty key (`takeWebhooks('')`) and requires `parseWebhook` to throw for each when given an empty secret.

**See also.** Q200 corrects this entry: a signed time on every webhook is known for GPT-Live only. For Ultravox and ElevenLabs it is an assumption until the fallback smoke tests check it.

### Q3. How does a carrier webhook become an event and a reply?

**Design.** 10.6 gives `verifyWebhook(req): boolean` and `handleWebhook(req)`, with no result type. On Out-B's AMD webhook the reply itself bridges a human to the engine or plays the voicemail (9.2).

**Reading.** `verifyWebhook(req, routeToken): Promise<VerifiedHook | null>`, asynchronous because finding the secret reads the credential store (7.5) and `crypto.subtle`, the only HMAC that runs on both runtimes without `node:` imports, is asynchronous. It returns null in the cases Q2 lists, the replay window included. `handleWebhook(hook): Promise<CarrierWebhook>` returns a vendor-neutral `CarrierEvent` (call status with billed duration and SIP code, AMD result, text received, text status with segments) and the `WebhookResponse` the edge sends back. Adapters keep no state: what the AMD reply needs travels in the adapter's own callback URL. A carrier that takes commands instead of replies (Telnyx Call Control) sends them from `handleWebhook` with the webhook's credential (`hook.credential`, the account that dialled the call), whatever the instance is bound to, and replies with an empty 200. Telnyx signs with a public key that no credential field holds, so a Telnyx credential's `webhookSecret` stays null and its webhooks verify nothing until W3-TX raises a credential change request after phase 0.

### Q4. How are `adapterFor` and `withFailover` typed, and whose account does work count against?

**Design.** 10.6: `adapterFor(dependency)` and `withFailover<T>(dependency, fn: (a: Adapter) => Promise<T>)`, so `fn` receives a union of every interface. 7.1 and 14.2 keep existing work on the vendor that holds it (a number's carrier, a call's engine, a subscriber's provider, an object's store). 7.3 keys `vendor_health` by adapter **and account**, with breakers per account. 7.5 resolves an organization's own credential for new work and keeps a call's credential for the whole call.

**Reading.** Both are interfaces that packages receive, so tests pass fakes (AGENTS.md rule 3):

- `AdapterLookup.adapterFor(dependency, bind?)`: the active adapter, for new work. `adapter(dependency, id, bind?)`: a named adapter for an ID read from data, or null when none is coded. `adapters(dependency, bind?)`: every coded adapter with its level, in the binding's order (route lists, probes, `drv ops prepare`, deleting from every store).
- `CredentialBinding` says whose credential an adapter's requests use: `{ orgId }` (resolved with `credentialFor` at each request, new work only), `{ credential }` (exactly that one, whatever its status: a started call, a dialled leg, a trunk in an organization's account, a credential being validated), or nothing (the operator's default). Both forms are objects, so an adapter ID or a credential ID passed by mistake doesn't compile. It matters to adapters whose vendor holds organization credentials: engines, carriers, and the OpenAI adapters of `llm.jobs` and `embeddings`, which are bound like engines (Q17); the others ignore it. Methods keep 10.6's signatures; the binding is fixed when the adapter is looked up.
- `Failover.withFailover(dependency, fn, { orgId?, failureOf? })`: with `orgId`, an adapter that has a `vendor` runs bound to exactly `credentialFor(orgId, vendor)`, and W1-FAIL records the outcome on that credential's account (`HealthAccount`: the default, or one organization credential); any other adapter runs on the default account. `failureOf` reads a failure out of a result that reports one as a value (`AnswerResult`, `PlaceResult`, `Extraction`).
- `HealthRecorder.record(sample)` is for work pinned to an adapter, which records its own outcome: call setup's answer and reject, each route leg the dialer places, and W1-OPS's probes and API checks. A probe counts as an attempt (7.3, 13.4).
- `BreakerState.orgAccountOpen(credentialId)`: while the breaker on an organization's own account is open, `credentialFor` returns the operator's default, and one probe on the organization's credential decides when it closes.
- `BindingSchema` checks the binding's invariants: no adapter twice, the active adapter in the order and the only live one (NF-0a), a level for exactly the adapters in the order, and `manual` mode for a manual-only dependency (Q1).

### Q5. What sits around `credentialFor`?

**Design.** 10.6 gives `credentialFor(orgId, vendor)` only. 10.1 resolves a credential from a webhook's route token; 7.5 "Per call" fixes the credential when a call starts, and `credentials` has a `version` column (8); 7.5 "On failure" marks a refused credential invalid; 7.5 "Webhooks" sets up each vendor's webhook once the route token exists.

**Reading.** One `CredentialResolver` interface (W1-CRED):

- `credentialFor`: the organization's credential while it is `valid` and the breaker on its own account is closed, otherwise the operator's default.
- `byRouteToken(vendor, token)`: the credential a webhook path names.
- `byId(id, version?)`: the call's own credential at its version. It is null only when the organization removed the credential (`DELETE /v1/credentials/{vendor}`), and then for every version (Q73). A superseded version stays readable until every call and leg that started on it is final and its recording is stored, so a call keeps its key when the owner saves a new one. If the vendor refuses that old key, the adapter throws `auth` and never switches keys itself: re-binding is the caller's decision (W1-RUN, W1-CRED).
- `reportFailure(id, kind, reason)`: `auth` makes the credential `invalid` and alerts its owners and the operator. `quota` alerts them but leaves it `valid`, because a re-check such as `GET /v1/models` still passes while the credit is exhausted; the account's breaker, which the same failure opened at once, moves work to the default meanwhile (Q6).
- An organization's OpenAI `webhookSecret` is null until the owner pastes it, and nothing verifies with an empty key (Q2). Until then the credential stays `unverified`, so `credentialFor` never returns it and no trunk or bridge points at its project. The operator's default always has one (`OPENAI_WEBHOOK_SECRET`).
- `ApiKeyCredential` is the shape for Ultravox, ElevenLabs and Telnyx: an `apiKey` and a `webhookSecret` that may be null. Telnyx's stays null until W3-TX's change request (Q3).
- `CredentialRef` (`{ id, version }`) is what a call or a dialled leg keeps. Secrets are wrapped in a `Secret` class that prints and serializes as `[secret]`, so a log line or an API response can't leak one by accident.
- Open for F2, as change requests: `calls.credential_version`, so a call reads its credential back at its version, and each dialled leg's carrier credential ID and version (on `call_attempt_legs`, or on `calls` next to `carrier_call_id`), so a leg is hung up with the account that placed it. W1-CRED keeps superseded secrets in its own `credentials` table, which needs no change request.

### Q6. How does a failure reach the breaker without naming the vendor?

**Design.** 7.3 opens a breaker on vendor-side failures (5xx, timeouts, connection errors) over at least 10 attempts within 60 s, and 429s never open one. 10.6 doesn't say how an adapter reports either, or what an exhausted quota is.

**Reading.** Adapters throw `VendorError` with a `kind`: `unavailable`, `timeout`, `quota`, `rate_limited`, `auth`, `invalid_request` or `not_found`. `unavailable`, `timeout` and `quota` count toward the breaker (`countsTowardBreaker`). Outcomes that are part of the flow stay results: `AnswerResult`, `PlaceResult`, `Extraction`, `RecordingState`.

- `quota` (HTTP 402, or a 429 whose body names an exhausted quota, such as OpenAI's `insufficient_quota`) is an addition: an account with no credit fails every request like an outage.
- On an organization's own account, a `quota` failure opens that account's breaker at once, without the rule's minimum volume. This departs from W1-FAIL's "at least 10 attempts" (noted in `BREAKER_RULE`; approved by Yuri, below), because an organization never reaches 10 attempts in 60 s (11.2 caps outbound at 50 calls a day): with the normal rule its breaker would never open, its exhausted key would keep being used, and every call would fail. With the breaker open, its calls use the default account, and W1-CRED alerts without making the credential invalid (Q5).
- On the default account, `quota` follows the normal rule, so one failure can't switch every customer.
- A plain 429 stays `rate_limited` and never opens a breaker. `auth` is what makes an organization credential invalid (7.5).
- `timeout` includes a dialled leg with no ringing or SIP progress within 10 s, which the dialer records for the route (Q12).

**Decided** (Yuri, 9 December 2026, item 18 of the open decisions after Wave 1): as read.

### Q7. What do answering and rejecting a call return?

**Design.** 10.6 names `AnswerResult` without defining it. In 9.1, GPT-Live is accepted with an API call (step 4), while a fallback engine takes the plan in the response to its own webhook (step 3b). IN-7 and 6.2 reject with 404, 603 or 503.

**Reading.** `answer` returns `{ ok: true, webhookResponse }`, where `webhookResponse` is what the edge returns to the engine's webhook (an empty 200 for GPT-Live, the plan for Ultravox and ElevenLabs), or `{ ok: false, failure, detail }` with a `VendorFailureKind`. `reject` returns a `webhookResponse` too, because engines that take their answer in that response also take the rejection there. On a failed answer, call setup records a health sample, then calls `reject(call, SIP_REJECT_STATUS.PASS_ON)` on the same engine and returns that `webhookResponse`, so the carrier passes the call on (6.2, 7.1): an HTTP 503 to the engine's webhook is not a SIP answer and reaches no carrier. If the reject fails too, the carrier moves on after its no-answer timeout (7.1). `SIP_REJECT_STATUS` (`src/constants.ts`) names the 404, 503 and 603.

### Q8. Where does the trunk's disaster recovery URL go, and what does `ensureTrunk` change?

**Design.** 7.1, 9.1 and the W1-TW card put the safety net on the trunk's disaster recovery URL, but 10.6's `ensureTrunk` argument has no field for it. On Telnyx the safety net is per-number forwarding on failure (9.1, *verify*). 7.3 fails inbound over by reordering origination, and 12 rotates termination credentials monthly, both through `ensureTrunk`.

**Reading.** An optional `disasterRecoveryUrl` on `TrunkSpec`. The spec is a patch: a field left out keeps the trunk's value, and `null` removes it, so a failover sends only `origination` and the rotation only `termination`, and neither undoes the other or drops the safety net. `origination` is required only to create a trunk (`invalid_request` without it), and is tried lowest priority first. Telnyx's per-number forwarding isn't in the `Carrier` interface: W3-TX or W1-SAFE raises a change request once phase 0 confirms how Telnyx does it.

### Q9. What are `TrunkRef` and `TerminationRef`, and where does the termination password live?

**Design.** 10.6 uses both without defining them. 8 gives `trunks` the columns carrier, carrier_trunk_id, origination list, termination_uri and credential_id, none of them for a password. 7.3 gives trunks termination credentials, and 12 rotates them monthly.

**Reading.**

- `TrunkRef` is `{ carrier, carrierTrunkId, terminationUri, credentialId }`, matching the row; `credentialId` is the account that holds the trunk, so later work on it binds to that credential.
- `TrunkSpec.termination` names the carrier's credential list and the username and password `ensureTrunk` creates or rotates it to. "Rotated monthly" is read as at least every 30 days (`TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS`).
- `TerminationRef`, what an engine dials out through on Out-A, is `{ carrier, uri, auth: { username, password } }`: SIP digest credentials, never an IP allow-list alone, because an engine's SIP egress is shared by all its customers (NF-7).
- `DialTask.termination` is the termination of the trunk held in the account of `credentials.carrier`, with its username and password, which the dialer fills before placing. It is null for carrier-dials routes, or when that trunk has no termination: an engine-dials route then answers `config` (`invalid_request`) without dialling.
- Open, for the integrator (review finding V01): the password is generated by `drv ops prepare` and by a monthly rotation job, which 6.2 doesn't list. It is stored envelope-encrypted with W1-CRED's `KeyWrapper`, either in an encrypted column on `trunks` (a change request to F2) or in a W1-CRED table keyed by trunk, and the dialer reads it back. The owner is W1-CRED, through `TerminationSecrets` (Q244).

### Q10. Do stored objects carry a content type, and do embeddings know queries from documents?

**Design.** 10.6's `BlobStore.put(key, body)` takes no content type, though `head` returns one. `Embedder.embed(texts)` takes texts only, but the fallback models (Cohere `embed-v4`, Voyage 3.5; 7.1) embed queries and documents differently.

**Reading.** `put` takes an optional `{ contentType }`, and `embed` an optional `{ inputType: 'document' | 'query' }` that adapters which don't distinguish ignore.

### Q11. Where does the key wrapper live?

**Design.** 7.5 wraps each credential's data key with AWS KMS (adapter `adapters/kms-aws`, W1-CRED), and 7.1 makes the secrets fallback a runbook, not a switch. 10.6 has no interface for it, and an adapter may import only contracts (AGENTS.md rule 3).

**Reading.** `KeyWrapper` (`wrap`, `unwrap`, bound to an encryption context) lives in `src/vendors/key-wrapper.ts`. It isn't in `DEPENDENCIES`, because it has no binding.

### Q12. What do engines, carriers and routes need beyond 10.6's lists?

**Design.** 10.6 lists the methods in a line each. Other sections ask for more: engine call events by webhook (10.1), recordings (IN-8), the SIP address a trunk sends calls to, which depends on the OpenAI project (7.5), Out-B bridges sent to that address (9.2), caller-ID verification (11.3) and outbound spam labelling (12), texts and their segments (14.4), recorded clips for the greeting, the outbound opening and the voicemail (9.1, 9.2, 11.3), and the 10-second no-progress rule with hanging up a dialled leg before moving to the next route (9.2).

**Reading.** Engines (`VoiceEngine`):

- `vendor`, `parseEvents(hook)` (call events from a verified webhook, stored by call setup and fed to the runner), `sipUri(credential)` and `check(credential)`. `ToolAccess` carries the edge's origin and each adapter builds `/mcp` or `/tools/{name}` itself (4.3).
- `VoiceEventSchema` and `WebhookVoiceEventsSchema` validate what call setup stores and the runner reads back. They are camelCase, for Q15's reason: the events never leave Voice. `CarrierEvent` stays a plain type, because the edge handles it in process.
- A `failed` event carries `sipCode`: 486, 600 and 603 are busy; 408, 480 and 487 are no answer. Neither is a route failure, before ringing as after, and neither counts toward the route's breaker. An engine that gives no SIP code maps its own busy and no-answer signals to 486 and 480, or leaves null, and the dialer records `failed`. `code` is the engine's own detail, for logs only.
- A `question` event carries `text`, the request the engine delegates, which the runner answers (10.2; phase 0 confirms it, P0-2).
- `recording(engineCallId)` returns a `RecordingState`: `ready`; `pending` while the engine prepares it, including an answer that can't be told apart right after the call, such as a bare 404, with the engine's retry hint in `retryAfterMs` or null when it gives none; or `none` when the engine keeps none. These states are values, never a `VendorError`, so they never count toward the breaker; only a request that itself fails throws one (`VoiceEngine.recording`), and for a planned `not_found` the suite accepts either `pending` or a `VendorError` `not_found`. The design gives the recording job no time to give up; the reading, for Yuri to confirm, is 24 hours after the call ended, after which it records none.
- `IncomingCall.to` is null on an Out-B bridge, whose To holds no number, and `from` is then the bridge leg's caller ID. `X-DR-Task` makes `to` null whatever the To holds. A call without a task whose To holds no E.164 number still parses, with `to` null, so call setup rejects it (404) instead of `parseIncoming` answering null; the suite tests this. `parseIncoming` is never null when the call carries `X-DR-Task`. Call setup finds the bridge's organization from the call row the dialer wrote for the task, before opening any organization transaction, and accepts only a task whose Out-B leg is waiting for its bridge and, on an organization's credential, only that organization's task.
- `EngineCapabilities.fixtureFormat`: the audio a clip must be in, which greeting conversion targets (Q16); null exactly when `fixtures` is false.
- `renderClip?(text, voice, language)`, only where `can.fixtures`: renders the outbound opening per callee and the organization's voicemail message in the agent's voice and the engine's `fixtureFormat`. W1-OA builds it for GPT-Live. It makes its request on the bound credential, like the other methods, and fails with a `VendorError` as they do. W2-VM stores the clip with `BlobStore` and passes a signed URL; the voicemail clip must also be audio the carrier plays (WAV or MP3). The alternative, a speech dependency with two adapters, would change 7.1 and 7.2 and needs Yuri's approval.

Carriers (`Carrier`):

- `vendor`, `confirmCallerId(e164, code)`, `hangUp(carrierCallId)`, `sendText` returning the segments when known (with `sms.status` settling them), and `check(credential)`.
- `registerOutboundNumber?(e164, callerName)`: SHAKEN/STIR attestation and the branded name (CNAM) for a number the account uses as outbound caller ID (11.3, 12; Twilio's Trust Hub, 10.2). W2-CID calls it, bound to the account that holds the number. A carrier with no equivalent yet answers `unsupported` (Telnyx until phase 0); Q172 covers other numbers, repeats and names. The account's business profile and the free carrier registries are one-time operator steps (runbook).

Routes (`OutboundRoute`):

- `DialTask` carries both credentials the dialer resolved before writing the call row, the termination (Q9), and for a carrier-dials route the signed URL of the organization's voicemail recording (`voicemailAudioUrl`), which the route passes to `Carrier.dialAndBridge`; a carrier-dials route given none answers `config` (`invalid_request`) without dialling.
- `place` resolves as soon as the leg exists, without waiting for it to ring. `pre_ring` covers a refused creation, a 5xx and a create request that timed out, and failures carry a `VendorFailureKind` for the route's breaker. A failure result leaves no leg up: it carries no leg ID the dialer could hang up, so the route hangs up a leg the vendor may have created before a create request timed out (`OutboundRoute.place`).
- Whether the leg rings reaches the dialer through `DialerProgress.report` (`src/domains/dialer.ts`): the runner reports an Out-A leg's engine events, and call setup an Out-B leg's carrier statuses. Reports are idempotent on the event ID within the organization and only move forward (Q167).
- The dialer waits `OUTBOUND_DIALING.NO_PROGRESS_NEXT_ROUTE_MS` from `place` for ringing or SIP progress. On none, or a `failed` before ringing that isn't a busy or no answer, it hangs the leg up with the leg's own credential, records a `pre_ring` sample for the route, and tries the next route. The sample is a `timeout` failure when nothing came; for a `failed` report it is the `failure` the report carries, or `ok` when that is null (`LegProgress`, `src/domains/dialer.ts`), so a number that doesn't exist never opens a route's breaker and `quota` keeps its kind (Q6). A busy or no answer before ringing, on the leg the dialer waits on, is the callee's answer, as after it: no next route, and the attempt ends `called` with `observed` `busy` or `no_answer` (`TaskService.finishAttempt`; 9.2, OUT-4). 9.2's table covers a busy or no answer only after ringing, so this reading is for Yuri to confirm, with W2-DIAL (Open items). Open, for W1-RUN, W1-SETUP and W2-DIAL: which SIP codes before ringing map to which kind, since VoiceEvent `failed` and CarrierEvent `call.status` carry only `sipCode`.

### Q13. How is each adapter checked?

**Design.** 13.4 runs API checks every minute on every Ready adapter, and 7.5 validates a credential on save, daily and after a failure. 10.6 has no method for either.

**Reading.** Each adapter of a dependency in `DEPENDENCIES` has a read-only `check()`, except outbound routes: their engine's and carrier's checks and their per-route breakers (7.3) cover them. `VoiceEngine` and `Carrier` take the credential to validate (`check(credential)`, 7.5); the others, `TextModel` and `Embedder` included, check the account they are bound to (Q4). It throws a `VendorError`, `auth` when the credential is refused. `KeyWrapper` is not a dependency (Q11) and has no check: W1-CRED checks KMS by wrapping and unwrapping a test key. `GreetingConverter`, not a dependency either, has a `check()` of the parser (Q16).

### Q14. What do deletion and the drift checks need from storage and the index?

**Design.** 7.7's deletion steps need proof that a document's chunks are gone ("a count of zero with a consistent read") and a staging copy deleted after `/complete` (10.9). 7.6's drift job compares counts and a sample of IDs.

**Reading.** `SearchIndex.count(space, { docId }?)` and `presentIds(space, chunkIds)`, both read consistently. `BlobStore.delete(key)`, where a missing key is not an error, next to `deletePrefix`, which reports the keys that failed because R2 answers 200 even then. A capped `get(key, maxBytes)` ends its stream with a `BlobTooLargeError`, so a reader can tell a file over the cap from a network failure.

### Q15. What shapes does billing use?

**Superseded** by Q281 to Q286 (the billing design of 30 December 2026): usage is rated in credits and never sent to the provider, and `billing/catalog.json` has a schema of its own.

**Design.** 14.3 makes the catalog a JSON file (`billing/catalog.json`), 14.4 rates usage into our own ledger, and 14.2 has Polar and Stripe take usage as it happens and Paddle at the cycle's close. 14.7 stores each provider event and one `price_id` per account, and BL-5 never changes a sold price. 14.2 and 14.5 apply downgrades and cancellations "at cycle end", while BL-6 makes the allowance cycle monthly, also on yearly plans.

**Reading.**

- The catalog schema is snake_case, because it is JSON, with money in minor units and overage in the price's own currency. Each plan price version lists the extra prices it sells (`extras`, by key and version), so a subscriber keeps their extras' versions with their plan price version and 14.7's one `price_id` is enough. `CatalogSchema` checks that plan keys are unique, that each price key and version appears once, and that every extra a price references exists, is in the price's currency and is the only one of its kind on that price. Rating takes own-key minutes and extra numbers from the price's extras. A price's `overage` is null where the plan refuses usage past the allowance (Free). A managed plan has no `allowances`, which live on each account (14.7); every other plan has them (`CatalogPlanSchema`).
- `BillingEventSchema` is camelCase: provider events never leave Voice, and the schema reads them back from `billing_provider_events`. `subscription.active` and `subscription.updated` carry the provider's `periodStart` and `periodEnd`, `invoice.paid` and `invoice.failed` a period that may be null, and `subscription.canceled` its `endsAt`.
- `BillingProvider.usageTiming` says when the provider takes usage, `reportUsage(account, lines)` reports one account's lines and returns each line's provider reference (BL-9), and `syncCatalog` lists every catalog item with its provider ID, unchanged ones included.
- `cycle_end` (`changePlan`, `cancel`) is the end of the provider's current billing period, the subscription events' `periodEnd`, a year away on a yearly plan; never `BillingAccount.cycleEnd`, the monthly allowance cycle. 14.5's canceled row is read the same way: a canceled account keeps its paid plan until the provider's period ends. W1-LIM and W4-BAPI keep the paid plan until then, every provider does it natively, and no mid-term proration is needed.

### Q16. How is what the parser returns checked?

**Design.** 7.7 runs extraction in a child process of the `parser` role and treats its output as untrusted ("Accepted risk"), with limits per document, a per-page timeout for OCR, and a file killed twice failing as `parse_limit_exceeded`. Greeting audio, the other untrusted upload, is converted there too (7.7 "Greetings"; 10.9 step 5), and 10.6 has no interface for it.

**Reading.**

- `ParseLimitsSchema` and `ExtractionSchema` validate what crosses the process boundary. They are camelCase, because the parser's endpoint is private to W1-PARSE. `timeoutMs` bounds one `extract` or `ocr` call, and `ocrPageTimeoutMs` each page OCR reads.
- A failure carries `killed`: true when the parser's timer (`processing_timeout`) or memory watchdog (`internal_error`) killed the child, and for a file the parser took and then lost when its container died at its memory limit (`internal_error`), reported as a value rather than a `VendorError` that would feed the breaker. A connection refused before the parser took the file stays a `VendorError`. The extractor keeps no count: W1-KNOW counts kills per document, and at `PARSER_LIMITS.KILLS_BEFORE_FAILURE` records `parse_limit_exceeded` (final) without another try.
- `parse_limit_exceeded` from the parser itself means a limit checked before parsing (the page count, an image's pixels, the DOCX preflight), final at once. Overrunning `maxChars` is `content_too_large`, final at once. Limits `ParseLimitsSchema` refuses are a `VendorError` `invalid_request`, thrown before the file is read, as the parser's endpoint answers 400 (Q96).
- `GreetingConverter` (`src/vendors/greeting-converter.ts`) is a separate interface, so the `azure_di` extraction adapter never has to convert audio, and it is not in `DEPENDENCIES`: conversion runs on our own parser, with no vendor to fail over to. `convert(file, target, limits)` turns a WAV or MP3 into the `fixtureFormat` of an engine that plays clips, and answers `GreetingConversionSchema`: the clip, its format and length, or a failure with `retryable`, `killed` and one of the document codes that apply to audio (`unsupported_file_type`, `empty_file`, `corrupt_file`, `parse_limit_exceeded`, `content_too_large`, `processing_timeout`, `internal_error`). The caller counts kills per greeting as W1-KNOW does per document. The job that `POST /v1/agents` or `PATCH /v1/agents/{id}` queues converts once for each format among the agent's engines.
- `convert` throws a `VendorError` only when the parser can't be reached (`unavailable`, which `check` throws too; the suite's `unreachable` feature), or for a request the schemas refuse, before the file is read: `invalid_request` for `limits` that `GreetingLimitsSchema` refuses or a `target` that `FixtureFormatSchema` refuses, such as `audio/mpeg` at a rate no MPEG version has (`MPEG_SAMPLE_RATES_HZ`). A file the parser took and then lost with its container is a killed `internal_error`, as for documents, never a `VendorError`, though the connection the file was sent on drops. The suite's `kills` feature tests it (`killNext('container')`) together with `timer` and `watchdog`, under the extractor suite's names.
- A length the file states before decoding (a header, or any estimate) over `maxDurationMs` is `parse_limit_exceeded`, even when the file holds less audio, as a cut-off file or a bomb may; `content_too_large` comes only when decoding finds the excess. So an honest long WAV is `parse_limit_exceeded` and an MP3 that states no length is `content_too_large`; the suite accepts either code for an honest long greeting. A readable container with no audio, such as a WAV whose data chunk is empty, is `empty_file`; the fake also answers it for an MP3 that is only an ID3v2 tag.
- A success is the target format in its bytes too: the suite reads the clip's WAV fmt chunk or first MP3 frame and requires the target's sample rate and one channel, but no bit depth or codec. `durationMs` is the clip's own length; the suite allows 200 ms between it and the greeting's length, and between it and the length the clip's header or frames carry.
- The design gives no numbers for audio beyond the 5 MB upload cap. Reading, for Yuri to confirm: `timeoutMs` 60,000, as for a document; `memoryMb` 512, the lower bound of 7.7's per-child range; `maxDurationMs` 60,000. Only the greeting suite's defaults hold them; no constant does.

**Decided** (Yuri, 9 December 2026, item 20 of the open decisions after Wave 1): as read: a recorded greeting of up to 60 s of audio, converted within 60 s and 512 MB, which org-api's `GREETING_LIMITS` passes on every conversion.

### Q17. Do an organization's own OpenAI keys pay for LLM jobs and embeddings?

**Design.** 1 and 7.5 use an organization's own key for "every call and job". 7.1 runs `llm.jobs` and `embeddings` on OpenAI, with Anthropic, Cohere and Voyage as fallbacks.

**Reading.** Yes. `TextModel` and `Embedder` have a `vendor`: `openai` for the OpenAI adapters, null for Anthropic, Cohere and Voyage, which hold no organization credentials.

- The OpenAI adapters are bound like engines (`CredentialBinding`, Q4): `{ orgId }` resolves `credentialFor` at each request, `{ credential }` uses exactly that one, and no binding means the operator's default. Every request carries the bound credential, `check` included.
- Work for an organization binds `{ orgId }`, so it runs on the organization's key while that is `valid` and its account's breaker is closed. An organization with no valid OpenAI credential, or with that breaker open, gets the operator's default from `credentialFor`, and its work counts on the default account (`healthAccountOf`). `withFailover` with `orgId` binds exactly `credentialFor(orgId, vendor)` and records health on that credential's account.
- Adapters whose `vendor` is null ignore any binding and run on the platform's key. In the fakes only, a `{ credential }` of another vendor is refused as `invalid_request` before any request.
- The account never changes the embedder's `fingerprint`, so an index generation doesn't depend on whose key embedded it.

This replaces the earlier reading (the platform's account only, the binding ignored), which contradicted 1 and 7.5.

## Tools and shared types (10.3)

### Q18. How does a caller ask for a callback, and what does the agent tell them?

**Design.** 10.3: "`takeMessage` with a callback request creates a callback task, which runs on its own when auto-callback is on (OUT-8)", but the tool's input (`name?`, `callback_number?`, `body`, `urgent?`) has no field for the request, and the output is an id. OUT-8 reads "runs on its own (on by default; owners can turn it off)". Nothing says what happens when the organization can't call the number on its own.

**Reading.** An optional `wants_callback` boolean. A callback task is created whenever a callback is asked for and there is a number to call, in takeMessage's transaction (`TaskService.createCallback`), which never refuses because of mayCall. When creating the task fails for another reason, the message is kept and the output says `not_arranged` (Q234). The output's `callback` (`MessageCallbackSchema`) tells the agent what to promise:

- `automatic`: the task runs on its own. Auto-callback is on, and mayCall's standing checks pass for the number now (11.2 steps 1 to 4: outbound on, the number guard, blocks, consent).
- `staff_will_call`: the task is `held` for the organization's staff and never dialled (Q112). Auto-callback is off, or a standing check fails: outbound is off, the number fails the number guard (an international number, for example), the contact is blocked, or the number is on the do-not-call list or opted out.
- `not_possible`: no number to call back (withheld, and none given). No task.
- `not_requested`: no callback was asked for. No task.

`callback_task_id` is set exactly for the first two. Only calling windows, caps and retries are decided when the task runs (11.2 steps 5 to 7), so the agent never promises a time. MessageService runs none of these checks itself: it passes `TaskService.createCallback`'s answer through. They apply to the number called back, `callback_number` when given, else the caller's, so a caller whose own number is on the do-not-call list but who gives another number that passes gets `automatic`.

### Q19. What does `recordPreference` record, and which consent does each call stand on?

**Design.** 10.3: `channel`, `purpose`, `status`. L-1 asks for proof "time, source, wording, call or message", and `consents` has a `wording` column (8). 11.3 records "stop calling me" as a withdrawal that also adds the number to do-not-call. 11.1 lists a follow-up on the person's own request as a purpose, rests reminders on the consent captured at booking, and says "Same" for follow-ups. The tool keys on the caller's number, which may be withheld.

**Reading.**

- `purpose` also accepts `any`, for withdrawals only: `voice`, `any`, `withdrawn` is "stop calling me". A grant is always for one purpose, so a blanket grant can never satisfy a selling check (L-6).
- `wording` (required): the question asked and the answer, word for word, stored in `consents.wording`, with the call as the source, because the transcript and recording are purged long before the consent stops being used (12).
- `OutboundPurposeSchema` has `follow_up` (11.1) and `reschedule` (10.3's reschedule tasks) besides callbacks, reminders, confirmations, surveys and selling.
- `CONSENT_BASIS` names the grant each purpose stands on. A callback needs none: the caller's request, stored as the task's subject, is its basis. Reminders, confirmations and reschedule calls stand on the `reminder` grant captured at booking. Follow-ups, surveys and selling need a grant of their own ("Same" for follow-ups, read conservatively). `consentPurposesBlocking` lists the withdrawals that block a task: `any`, its own purpose and its basis. `ConsentService.taskConsent` applies both for mayCall.
- On an outbound call, a grant is refused with `not_verified` until `confirm_subject` has succeeded; a withdrawal is always recorded (L-2).
- When the caller's number is withheld nothing can be recorded: `not_allowed`, and the tool's description tells the agent to take an urgent message with `takeMessage` instead, so staff record it.
- When several refusals apply, `not_allowed` comes first, then `not_verified`, then `invalid_input` (`ConsentService.recordFromCall`).

### Q20. Which task outcomes can the agent set?

**Design.** OUT-4 lists the outcomes; `setTaskOutcome` (10.3) takes `outcome`. 11.3 makes "stop calling me" a withdrawal that adds the number to do-not-call.

**Reading.** The agent may set `completed`, `voicemail`, `failed` and `opted_out` (`AgentTaskOutcomeSchema`). `no_answer` and `busy` are the dialer's, because the agent never hears them. `opted_out` also records voice, `any`, withdrawn for the callee's number in the same transaction, which puts the number on the do-not-call list, unless this call already recorded that withdrawal; one from an earlier call doesn't count. Its wording is the agent's note, or a fixed sentence when there is none. Calling `setTaskOutcome` again on the call replaces the outcome and note, and a call without a note clears the earlier note. The task takes the outcome only when the attempt finishes (`finishAttempt`), and the agent's outcome counts only for the call that set it, where it wins over the one the dialer observed. `TaskService.setOutcome` states all of this.

### Q21. Whose identity does `verifyCaller` check, and when?

**Design.** 10.3: `method: pin|text_code|confirm_subject`, `value?`; `findMyAppointment` finds by the caller's number or by name and date; `changeAppointment` inbound "after verification". IN-5: changes need a keypad PIN or a texted code. OUT-6 and 11.3: on an outbound call nothing but the organization's name and callback number is said until `verifyCaller(confirm_subject)` succeeds. The current product verifies per appointment and contact (Appendix B). 4.1: on the fallback engines, keypad digits reach the model.

**Reading.**

- `verifyCaller` takes an optional `appointment_id` and verifies that appointment's owner: the code is texted to the owner's number on file and the PIN checked is the owner's. Without it, it verifies the contact on the caller's number. Outbound, it verifies the task's contact.
- Methods per direction (`VERIFY_CALLER_METHODS`, `verifyMethodAllowed`): inbound `pin` and `text_code`, outbound `confirm_subject`. The ToolDispatcher refuses others with `not_allowed`, and CallerVerification refuses them again. A spoken "yes, that's me" never unlocks an inbound change.
- `pin` needs `CallContext.keypad`: the call's own engine reports key presses (`EngineCapabilities.keypadEvents` of `calls.engine`, never the binding's active adapter, since a call can run on another engine). On the fallback engines the digits would reach the model and the transcript, so `pin` is refused and the agent uses `text_code`. `pin` is also refused when the contact has no PIN on file.
- A PIN is never passed as `value`: it is typed on the keypad and reaches the runner as key presses (10.2), which passes them to `submitKeypad`, and the outcome reaches the model as a session instruction, so the PIN stays out of the transcript. `pin` with a `value`, and `confirm_subject` without one, are `invalid_input` and use no attempt (Q131).
- Inbound, `changeAppointment` is refused with `not_verified` until a verification succeeded, and the appointments service answers `not_verified` when the verified contact doesn't own the appointment.
- Outbound, until `confirm_subject` succeeded only the organization's name and callback number are said (11.3). So the tools marked `outboundNeedsIdentity` are refused with `not_verified`: those for the call's subject (`findMyAppointment` and `changeAppointment`, and `findOpenings` to reschedule it) and those that give the organization's hours, services and knowledge (`getOrgHours`, `getServices`, `searchKnowledge`). Withdrawals (L-2), `verifyCaller`, `takeMessage`, `noteUnansweredQuestion`, `transferCall`, `endCall` and `setTaskOutcome` work before it. This reads 11.3 literally, the conservative reading. Elsewhere the design has more than the name and number said before identity: the opening says it's an AI and that the call is recorded and asks for the person by first name (L-4; 9.2 "Opening"), in Canada it also gives an email or mailing address (L-4), design 12 names the risk "Wrong-party disclosure", and the session instructions carry the hours, closures, services and FAQs from the start (4.3; `SessionPlan.instructions`). So 11.3 could instead mean that nothing about the person called or why the organization is calling is said, and the hours, services and knowledge could be answered first. The three flags would then go back to false, For Yuri to confirm (Open items). Since the review of 2026-12-05 (defect 54), `TOOL_GATE_MESSAGES.identityNotConfirmed` and the `outboundNeedsIdentity` JSDoc no longer say "only the organization name and callback number": the refusal withholds the reason for the call and everything about the person called, and says that the opening's notices (AI, recording, name, callback number, and the email or mailing address where the opening gave one) may still be said and repeated, so the text never forbids what L-4 requires.
- Until its owner is verified on the call, however it was found, an appointment shows its name as initials, and its `service` and `time` are null; the date and status show.

### Q22. What do the tools tell the model about time, slots and booking?

**Design.** 10.3 says "≤ 6 slots", "masked list", "verified", "≤ 380 tokens" and `mode: book|request`, and takes local dates. Nothing the model can read says today's date, how to say a slot's time, or which mode a service uses, and no section names a tokenizer.

**Reading.**

- Slots carry an opaque `id` that `bookAppointment` and `changeAppointment` take back unchanged, so the model never rebuilds a time.
- Every date and time the model reads is wall-clock in the organization's time zone (slots, appointments, hours), never an instant it would have to convert. `getOrgHours` also returns the time zone, `today`, `today_weekday` and `now`, and the session instructions carry the date and weekday too (10.2).
- Every date the tools give carries its `weekday`, which the schemas check against the date (`weekdayOf`), so the model never works one out.
- A slot starts and ends on its `date` (never past 24:00), contains no clock change, and neither starts nor ends at a time the clocks skip or repeat that day; findOpenings leaves out a slot that breaks this (Q164).
- `getServices` gives each service a `booking` of `book`, `request` or `none`. A `book` can come back `requested`, and the model says only what the status says.
- `verifyCaller` returns a status (`verified`, `not_verified`, `code_sent`, `awaiting_keypad`) and the attempts left, because the agent must know a code was sent or the keypad is listening before it can say so.
- `closes` may be `24:00`; an interval that runs past midnight continues in the next day's entry.
- `knowledgeTokens` is the one count for searchKnowledge's 380-token cap, and `SearchKnowledgeOutputSchema` checks it, summed passage by passage: max(ceil(code points / 4), ceil(words × 4/3)), OpenAI's two rules of thumb, taking the larger so it errs high. Each engine has its own tokenizer, and contracts take no dependency.
- Every field has a model-facing `.describe()` text, because `z.toJSONSchema` of the input is what the model reads (10.2).

### Q23. When may an outbound call transfer?

**Design.** 10.3: `transferCall` outbound "if allowed". No organization setting, task field or API field says what allows it (8, 10.4).

**Reading.** A call task's `allow_transfer`, off by default and set when the task is created; `transferCall` is in an outbound call's allowed tools only when it is on. It is a new field on `call_tasks` (W2-TASK) and `POST /v1/call-tasks`.

### Q24. What does a domain service know about the call, and which transaction does it run in?

**Design.** 6.3: the call token names the organization, agent, call, direction, allowed tools and task. 10.3: "one transaction per tool as the organization"; 10.9: an event is written in the same transaction as the change; W1-EVT `emit(tx, event)`. 20.1 row 7 asks for the domain service interfaces without a shared shape, and lists no contacts service, though 8's `contacts` table is shared by appointments, tasks, consent and the dialer.

**Reading.**

- An opaque `OrgTransaction` (`src/common.ts`), opened and unwrapped by @devresponse/voice-db (F2), is every domain service method's first parameter, so one tool call, API request or job step is one transaction. Methods that tools don't call take their input after the transaction, whose `orgId` names the organization.
- Services that tools call then take a `CallContext`: organization, agent, call, direction, task (always set on an outbound call), the other party's number, and inbound whether the call's engine reports key presses (`keypad`, Q21). It leaves out the allowed tools, which the ToolDispatcher checks before it calls a service (Q25).
- A `CallContext` that names another organization than the transaction is the caller's bug, not a refusal: the service throws instead of answering. Every fake that takes one (appointments, calls, consent, knowledge, messages and tasks) throws a `TypeError`, never a `DomainError`; the dispatcher fake opens its transaction as `ctx.orgId`, so it never meets one. It throws before writing anything (`CallContext`), which the consent suite tests for `recordFromCall`.
- Transactions run at the same time when their callers do: a suite's `TransactionDriver` gives each call its own transaction on its own connection and never queues them. A suite test of calls made at once checks that first (`expectConcurrentTransactions`).
- `ContactService` (`src/domains/contacts.ts`, owned by W1-API, which serves `/v1/contacts`): `get`, `findByNumber` and `findOrCreate`. Two transactions that create the same number at once get the same contact, and a name said on a call fills an empty name only. AppointmentService, TaskService, CallerVerification, MessageService and W2-DIAL reach contacts through it.

### Q25. How does a tool call reach a service, and how does an error reach the model?

**Design.** 10.4's problem+json is for `/v1`. 10.3 serves tools at `/mcp` and `/tools/{name}` without an error shape, and 4.3 makes the tools "the same functions either way", client delegation included.

**Reading.**

- One `ToolDispatcher` (`src/domains/tool-dispatcher.ts`, built by W1-TOOLS) serves `/mcp`, `/tools/{name}` and client delegation, after the shared handler has checked the call token. For one call it refuses a tool its direction doesn't offer (`not_allowed`), parses the input (`invalid_input` with the schema's issues), opens one transaction as the organization and reads the call's verification state and, outbound, its task, applies the gates in order (`toolGate`: availability, the reschedule and transfer rules, inbound verification, outbound identity, the verifyCaller method), calls the service, and parses the output before committing. `subject_only` and who owns an appointment are the services' own checks.
- `ToolErrorSchema` (`{ error: { code, message } }`). A `DomainError` the tool's service method throws keeps its code and message (`toToolError`). Anything else (a `VendorError`, a database error, a bug, or a `DomainError` thrown by the commit or by a read of the call's facts, which refuse nothing) rolls the transaction back, is logged with its detail, and reaches the model as `unavailable` with a fixed message. The dispatcher never rejects.
- `/mcp`: an error is a result with `isError: true` and one text block holding the object as JSON, without `structuredContent`, so a client that checks `structuredContent` against the published `outputSchema` doesn't reject it. A success carries the output as `structuredContent` and as JSON text, and each tool's `outputSchema` is published.
- `/tools/{name}`: an HTTP 200 with the object as the body, so every engine passes it to its model.
- Client delegation: the runner hands the engine the same object as the tool's result.
- Phase 0 must confirm how each engine treats these (20.1 row 1), GPT-Live's MCP client included: `isError`, `structuredContent`, `outputSchema`, and statuses other than 200.
- A bad, missing, expired or revoked call token, or a tool the token doesn't allow, is not a tool error: it gets problem+json 401 or 403.

### Q26. What form does a time zone take?

**Design.** 8 stores `orgs.timezone` and `contacts.timezone` without a format. 11.2 and L-3 check calling windows in the callee's local time, DST included.

**Reading.** `TimeZoneSchema` (`src/common.ts`): a tz database name in its canonical case that the runtime knows, such as `America/Toronto`, or `UTC`. Offsets such as `+05:00`, and the fixed-offset names `EST`, `MST`, `HST` and `Etc/GMT+5`, are refused, because calling windows and DST need a zone that follows its region's clocks: a window checked in `EST` is an hour off all summer. The contracts check case themselves, because Bun and Node resolve a wrongly cased name differently: every part of a name with a slash holds a lowercase letter, except a leading `US` (`US/Eastern`) and `Etc/` names. Both runtimes read the same tz data (`ICU_TIMEZONE_FILES_DIR`, AGENTS.md "Toolchain"), so they know the same names.

## Events and documents (10.5, 10.9)

### Q27. What is the index rebuild progress event, and who sees it?

**Design.** 10.9 says the operator stream adds index rebuild progress, with no name, payload or rate. 7.6 "Generations" and 7.7 "Rebuilds" keep documents `ready` and silent during a rebuild, and show its progress from `kb_index_state` (8).

**Reading.** `search_index.progress`, with audience `org`: it is emitted in the organization's transaction with the `kb_index_state` change, so row-level security still applies. It goes on the operator stream only, never on the organization's stream or as a webhook. The payload follows `kb_index_state` with counts only: adapter, generation, fingerprint, status, `chunks_indexed`, `chunks_total` (null until counted) and `verified_at`. The design sets no rate; the catalog entry asks W1-KNOW to send at most one every 3 seconds per generation while it fills, as for document progress.

### Q28. Which `vendor.*` events exist?

**Design.** 10.5 lists `vendor.failover` and `vendor.switched_back` as operator webhooks, and 10.4 and 10.9 put `vendor.*` on the operator stream. 7.3 names no event for a breaker opening, a failed probe or a refused switch, and 7.2 doesn't say what an automatic switch writes in `switched_by`.

**Reading.** Only those two, with audience operator, on the operator stream and operator webhooks: `{ dependency, from_adapter, to_adapter, switched_by }`, where the adapters differ and `switched_by` is a kit user ID, or `auto` for an automatic switch. Switching back is manual, so it always names a user. The free-text reason is left out (thin payloads). No breaker, probe or capacity events: the operator screens poll `GET /v1/ops/vendors` and `/v1/ops/probes`. Adding one later is additive.

### Q29. Is there an event when an invalid credential passes its re-check?

**Design.** 7.5 "On failure" returns the organization to its own key once a re-check passes, and 10.4 has `POST …/{id}/recheck`. 10.5 and 10.9 name only `credential.invalid`.

**Reading.** No. Only `credential.invalid` (`{ credential_id, vendor }`), on the organization's stream, the operator stream and webhooks; screens re-read the credentials. A "restored" event can be added later.

### Q30. What does the operator stream carry?

**Design.** 10.4: `GET /v1/ops/events/stream` carries all organizations' call events plus `vendor.*`, `job.dead` and `credential.invalid`. 10.9: the operator stream adds `vendor.*`, `job.dead` and index rebuild progress, which could mean everything on the organization stream as well.

**Reading.** The narrower reading: `call.started`, `call.updated` and `call.ended` for every organization, `credential.invalid`, the two `vendor.*` events, `job.dead` and `search_index.progress`. `call.turn` is left out, because transcript text is caller content; an operator reads a transcript through act-as, which is audited (10.4, 12). It is the `operatorStream` flag in `EVENT_CATALOG`, which W1-EVT reads instead of keeping its own list.

### Q31. Where do operator webhooks go?

**Design.** 10.5 marks `vendor.failover`, `vendor.switched_back` and `job.dead` as operator events. 8 `webhook_endpoints` doesn't say whether an endpoint can belong to the operator.

**Reading.** They are emitted outside any organization's transaction, with `org_id` null in the envelope, and delivered only to operator endpoints, which W1-EVT registers as it chooses. `job.dead` carries the job's organization in `data.org_id` (null for a job that runs for none), with `job_id`, `job_name` and `attempts`.

### Q32. Do 10.5's webhook-only events also go on the stream?

**Design.** 10.5 lists `call.transfer_failed`, `call_task.skipped`, `call_task.completed`, `campaign.completed` and `consent.changed` as webhooks; 10.9's stream list leaves them out. 7.7 splits documents and campaigns between the two.

**Reading.** As written: those five are webhooks only. `call.updated`, `call.turn`, `call_task.updated`, `campaign.progress` and `knowledge_document.created`, `.progress` and `.updated` are on the stream only. 14.6's billing events are on both. Each split is a flag in the catalog, so moving an event later is a one-line change.

### Q33. Which vocabularies do the call, task, campaign and appointment fields in events use?

**Design.** 10.9 says `call.updated` carries status, route and failover. 10.5 and 10.9 define no values for call status and outcome, routes, task status, skip reasons, transfer failures, campaign status or appointment status.

**Reading.** Closed enums wherever a contract defines the vocabulary: direction, `TaskOutcomeSchema`, consent channel, purpose and status, vendor, dependency, document status and stage, billing state and interval, and the domain contracts' `CallTaskStatusSchema` (`call_task.updated`), `CallTaskReasonSchema` (`call_task.skipped`) and `AppointmentStatusSchema` (`appointment.*`). Open lowercase snake_case codes (at most 64 characters) for the rest: a call's status and outcome, a campaign's status and a transfer's failure. Opaque strings for route IDs and plan keys.

### Q34. What do the `call_task` events mean and carry?

**Design.** 10.5 names `call_task.skipped` and `call_task.completed`, and 10.9 `call_task.updated`. 11.2 has mayCall return a reason and the next time to try; OUT-4 lists the outcomes. No payloads are given.

**Reading.** `completed` fires once a task reaches any final OUT-4 outcome, the dialer's `no_answer` and `busy` included, with `attempts` and the last `call_id` (null when no call was placed). `skipped` fires when an attempt is refused, with the reason (the same code as the API's 422) and `next_attempt_at` (null when the task won't be tried again); the reason is a `CallTaskReason` (`src/domains/tasks.ts`): a mayCall reason, a refused minute reservation or `route_failed`. `updated` carries status, attempts and `next_attempt_at`. All three carry `campaign_id`, null for a task outside any campaign, such as a callback.

### Q35. What do the billing events carry?

**Design.** 14.5 names `billing.allowance_80`, `billing.allowance_exhausted` and `billing.cap_reached` at 80% and 100% of "the allowance"; 14.6 adds `billing.plan_changed`, `billing.past_due` and `billing.invoice_paid`. 14.3 has three allowances. No payloads are given.

**Reading.** One allowance event per allowance: `{ cycle, allowance, used, included }`, where `allowance` is `voice`, `text_segments` or `transfers`, and voice counts seconds, as 14.7 `billing_periods` does. `cap_reached` is `{ cycle, cap, overage }`, `invoice_paid` `{ invoice_id, amount, tax }`, each in one currency, and `past_due` `{ grace_ends_at }`. `plan_changed` (`{ plan, previous_plan, interval, state }`, with `interval` null for Free and managed plans) fires when the change takes effect: an upgrade at once, a downgrade at the end of the provider's billing period (Q15). All are organization events, on its stream and webhooks.

### Q36. Does a stage change count against the 3-second progress limit?

**Design.** 7.7 "Progress": an event on every stage change, a percentage where something can be counted, and at most one progress event per document every 3 seconds. 16 "Document lifecycle" expects every status and stage change to emit its event.

**Reading.** No. `DOC_PROGRESS_EVENT_MIN_INTERVAL_MS` (3,000, in documents.ts, not constants.ts) limits percentage-only updates; a stage change always sends its event.

### Q37. What do document events carry for errors, stages and warnings?

**Design.** 7.7 "Errors" gives codes, their class and the stage they happened in. "Thin payloads" lists ID, status, stage, progress, attempts, counts and the error. "Partial success" makes a document `ready` with `warnings`. No message length is given.

**Reading.**

- The error is `{ code, message, retryable, stage }`: the message is 1 to 500 characters and never holds the file name or extracted text, `retryable` matches the code, and `stage` is required.
- The document's own `stage` and `progress` are set only while it is processing, so a failure's stage is `error.stage`. During automatic retries the error is the last one, and a failed document must carry its error.
- Warnings stay out of event payloads, as the thin-payload list leaves them out: the UI re-reads the document.
- Statuses per event: `created` queued, `progress` processing, `ready` ready, `failed` failed, `updated` any. `.deleted` carries only `document_id` and `deletion_id`.

### Q38. What does the deletion record look like?

**Design.** 7.7 "Deletion" keeps each store's counts and times (step 5) and forbids titles and file names (step 1). 8 `deletions` has a subject and a status, and 10.4 has `GET /v1/deletions/{id}`. 6.4 has retention purges run by the system.

**Reading.** `DeletionRecordSchema`: `{ id, org_id, subject, subject_id, actor, status, requested_at, verified_at, stores }`, where `subject` is `knowledge_document` or `org` (an organization purge names its own ID), `actor` is a kit user ID or `system`, and `status` is `running`, `verified` or `failed`. Each store entry is `{ store, adapter, counts, verified_at }`, with `store` one of `search_index`, `database` and `object_storage`, and one entry per storage adapter, because reads try both. A verified record lists at least one store, each with its `verified_at`.

### Q39. Is `consent.changed` tied to a contact or a number?

**Design.** L-1 and 8 `consents` key consent to a number, and 11.3 includes "stop calling me" for every purpose. 10.5 names `consent.changed` without a payload, and the thin-payload rule keeps phone numbers out.

**Reading.** `{ consent_id, contact_id, channel, purpose, status }`, with `contact_id` null when the number has no contact and `purpose` an outbound purpose or `any`. There is no phone number: a receiver re-reads the consent through the API by `consent_id`.

### Q40. How do `emit`, event IDs and misplaced events behave?

**Design.** 10.9 sends an ID only once everything below it has committed. 8 `events` has a bigserial ID. 20.6 has `emit(tx, event)` write in the change's own transaction, without a return value or a rule for an event in the wrong transaction.

**Reading.** `emit` resolves to the event's ID, a decimal string (`EventIdSchema`) compared as an integer (`compareEventIds`, with BigInt), never as a string. It rejects an organization event outside its organization's transaction and an operator event inside one (the fake throws a `TypeError`), and data that doesn't match the catalog (a `ZodError`); neither is recorded. The envelope's `org_id` always comes from the transaction. Reading back, an unknown event type parses to null, because the list is open, while a known type with bad data throws.

### Q41. What does `call.turn` carry?

**Design.** 10.9 sends final turns, not word by word. 8 `call_turns` has a number and `at_ms`. 10.6's `said` event has `who`.

**Reading.** `{ call_id, seq, speaker, text, at_ms }`: `seq` is the turn's number in the call; `speaker` is `caller` or `agent`, as `VoiceEvent` has it, so the other party is `caller` on outbound calls too; `text` has at least one character; `at_ms` counts milliseconds into the call. It is the only payload that carries text. `call.updated`'s `failover` is sticky: once the call moves to another route it stays true, and the legs are in `GET /v1/calls/{id}`.

## Permissions and tokens (10.4, 6.3, 10.9)

### Q42. Which keys do the groups 10.4 names no key for need?

**Design.** 10.4 names keys for few groups. 8 ties `voice.knowledge.manage` to `/v1/knowledge`. BL-2 lets `voice.billing.read` see plans, usage and invoices, and 14.9 lets only `voice.billing.manage` change billing.

**Reading.** In `ROUTE_SCOPES`, the same key reads and writes unless said otherwise:

- agents and facts (`/v1/hours`, `/v1/closures`, `/v1/services`, `/v1/faqs`): `voice.agents.manage`, because facts are what agents answer from (IN-2);
- `/v1/knowledge`, search included, and `GET /v1/deletions/{id}`: `voice.knowledge.manage`;
- contacts, consents (`/v1/contacts/{id}/consents` included), do-not-call, call tasks and campaigns: `voice.outbound.manage`; call tasks are read with `voice.calls.read` or `voice.calls.manage` too, so the staff who read messages see the callbacks held for them, and the events stream sends `call_task.*` to them (Yuri, 9 December 2026; modules/calls/tasks QUESTIONS.md Q5);
- usage and billing reads: `voice.billing.read` or `voice.billing.manage`; checkout, change-plan, cancel, cap and the portal: `voice.billing.manage`, because the portal changes cards and cancels plans;
- webhooks and the audit log: `voice.credentials.manage`, because endpoints hold signing secrets and receive every event, and the log records credential changes and operator access;
- `/v1/openapi.json`: a valid token and no key, like `/v1/me`.

### Q43. Who may read and change `/v1/org`?

**Design.** 10.4 "Organization" holds outbound settings (window, caps, voicemail, route order, auto-callback) and agent settings (backup number, safety-net mode, retention), and names no key.

**Reading.** Reading needs `voice.agents.manage` or `voice.outbound.manage`. `PATCH` needs both, because one request can change both kinds of setting.

### Q44. Which keys do uploads need?

**Design.** 10.9 "Signed uploads" step 2: "The API checks the role, the kind's allowed types and size limit". No key is named.

**Reading.** `POST /v1/uploads` and `/complete` need `voice.agents.manage` or `voice.knowledge.manage`, and the handler then checks the kind's own key (`UPLOAD_KIND_PERMISSIONS`): `knowledge_document` needs `voice.knowledge.manage`, and `greeting` `voice.agents.manage`. Uploads have no read endpoint.

### Q45. Who may open the organization's events stream?

**Design.** 10.9 "Events" and 12 "Events stream": "nothing sensitive beyond what the same token could read through /v1". No key is named.

**Reading.** `GET /v1/events/stream` needs any one of the seven organization keys. Each event is sent only when the token may read its object's group (`streamEventRouteGroup`, then `isRequestAllowed` with the request's act-as). Operator events, unknown names and `search_index.progress` map to no group and are never sent. Ops keys alone don't open it without `DR-Act-As`.

### Q46. Which keys do numbers need?

**Design.** 10.4 "Numbers" names no key. 14.3 prices an extra phone number at $3 a month, and 14.9 lets only `voice.billing.manage` change billing.

**Reading.** Reading needs `voice.agents.manage`. Buying and releasing need `voice.agents.manage` and `voice.billing.manage`; with `DR-Act-As`, `voice.ops.manage` and `voice.billing.manage`.

### Q47. May an operator act as an organization on its credentials?

**Design.** 7.5 "Access": "Only holders of `voice.credentials.manage`". 10.4 allows `DR-Act-As` "on any /v1 call".

**Reading.** No. `/v1/credentials` needs `voice.credentials.manage`, and `DR-Act-As` is refused there even with `voice.ops.manage`. Operators see credential status through `/v1/ops/credentials`.

### Q48. Who may change calls, appointments and messages?

**Design.** 10.4 gives calls "archive; delete", appointments "CRUD; reminder_call: true" and messages "List; update status". Only `voice.calls.read` exists for call outputs.

**Reading.** Decided by Yuri on 8 December 2026 (review item 54): a tenth permission, `voice.calls.manage`, for handling calls. Reads need `voice.calls.read` or `voice.calls.manage`. Writes, such as marking a message handled, creating and changing appointments and archiving a call, need `voice.calls.manage`. Deleting a call or an appointment for good still needs both earlier keys, `voice.calls.read` and `voice.agents.manage` (`RouteGroupScope.delete`). Setting `reminder_call: true` also needs `voice.outbound.manage`, which the handler checks, because it creates an outbound call. The catalog, its descriptions and the kit spec (version 3) list ten keys, in the order design 10.9 gives them. Two readings are the integrator's: holding `voice.calls.manage` lets a person read calls too, as `voice.billing.manage` lets one read billing, and deleting an appointment keeps the strict pair, like deleting a call.

### Q49. What do operator writes need?

**Design.** 10.4: `/v1/ops` needs `voice.ops.read` or `voice.ops.manage`; 12: `voice.ops.read` is read-only; 14.9: only `voice.billing.manage` changes billing; 14.6 switches payments providers through the failover endpoints.

**Reading.** Ops reads need either ops key, and every ops write needs `voice.ops.manage`. Writes on `/v1/ops/billing/catalog` (plan, apply and verify are all POSTs) and `/v1/ops/billing/accounts` also need `voice.billing.manage`, and so does switching the `payments` dependency (`VENDOR_SWITCH_EXTRA_PERMISSIONS`, which the handler checks).

### Q50. What does changing allowances through `PATCH /v1/ops/orgs/{id}` need?

**Design.** 10.4 lists allowances under `GET/PATCH /v1/ops/orgs/{id}`; 14.6 sets them with `PUT /v1/ops/billing/accounts/{org}/managed`.

**Reading.** `voice.ops.manage`, and also `voice.billing.manage` when the patch changes allowances, which the handler checks, as the managed endpoint requires.

### Q51. What may `DR-Act-As` do in each group?

**Design.** 10.4: the header works "on any /v1 call" with `voice.ops.manage`, read-only with `voice.ops.read`. BL-2 and 14.9 limit billing changes; 7.5 limits credentials.

**Reading.** With the header, the operator's ops keys stand in for the organization's keys. It is refused on `/v1/ops` and `/v1/credentials`, and read-only on `/v1/billing/*`, `/v1/me` and the OpenAPI document. A write that needs `voice.billing.manage` needs it from the operator too. A token without an ops key that sends the header is refused.

**See also.** Q242: on the outbound groups and webhooks the header allows only the writes that stop or restrict calling, or none (review item 45).

### Q52. Which methods count as reads?

**Design.** Not given.

**Reading.** `GET` and `HEAD` read. `POST`, `PUT`, `PATCH` and `DELETE` write, including POSTs that only compute, such as knowledge search and the catalog's plan and verify.

### Q53. Which group covers a path 10.4 doesn't spell out?

**Design.** 10.4 says only "CRUD" for contacts, appointments and webhooks, "List; update status" for messages, "archive; delete" for calls, and "delivery log and replay" for webhooks.

**Reading.** Groups match their base paths (`/v1/contacts`, `/v1/calls` and so on) by whole segments, so any sub-path the routes choose falls in its group. A path no group covers has no scope and is refused (10.8).

### Q54. How are the permissions described?

**Design.** 10.9 has W1-KIT add the keys with translations, but gives no wording.

**Reading.** One English line each in `VOICE_PERMISSION_DESCRIPTIONS`, saying what `ROUTE_SCOPES` lets the key do, copied into the spec for W1-KIT to translate.

**See also.** Q210 revises this entry: where a write needs two keys, each description names the other key, the two operator descriptions name the DevResponse organization (Q204), and a line may be up to 200 characters.

### Q55. What does `sub` name, and where does the token's source go?

**Design.** 6.4 stores kit user IDs; 8 `audit_log` keeps "the token's source credential"; 10.4 limits rates "per token source (session or credential)". Today the kit sets `sub` to the user and puts `api_key:<id>` or `oauth_client:<id>` in an optional `cid` claim.

**Reading.** `sub` is always a kit user: for an API key or OAuth client, the user the credential belongs to, as the kit does today. `cid` is required, as `<source>:<id>` with source `session`, `api_key` or `oauth_client`; `session` is new, for the session grant.

### Q56. Do the kit's user IDs match?

**Design.** 6.4 reads people's details from the kit's `/api/v1/users`. The kit's `sub` carries the Better Auth user ID, which may not be the ID `/api/v1/users/{id}` accepts.

**Reading.** The spec requires `sub` and `owners[].user_id` to be the ID `/api/v1/users/{id}` accepts. Flagged for W1-KIT to align or map them.

### Q57. What format does the scope claim take?

**Design.** 10.4: the "scope claim carries `voice.*` permissions", with no format.

**Reading.** Exact keys separated by single spaces (RFC 6749 3.3). The kit expands wildcards and leaves out its other scopes, and Voice ignores anything outside the catalog. An empty scope is allowed and opens only `/v1/me` and `/v1/openapi.json`.

**See also.** Q206 adds to this entry: the kit works out `scope` from the person's current permissions each time it mints a token, for every grant. Q204: the operator keys are in `scope` only for the operator's own organization, and Voice refuses them on any other.

### Q58. Which claims and header fields are required?

**Design.** 10.4 and 12 check the issuer, the `devresponse-voice` audience and expiry. Nothing is said about `org`, the form of `aud`, or `typ`.

**Reading.** `org` is required; `aud` must be exactly the string `devresponse-voice`, never an array; the header must have `alg` EdDSA, a `kid` and `typ` JWT. Unknown claims are allowed.

### Q59. What do token requests and responses look like?

**Design.** 10.9 "Kit changes": "a session grant on the token endpoint, for the kit's own first-party satellites", with `resource=<voice>/v1`. 10.4 has the CLI and integrations exchange a kit API key or OAuth client. No bodies are given.

**Reading.**

- The session grant: `grant_type=session`, with `session_token` holding the session cookie's value in the body (never a Cookie header), `organization_id` and `resource` required, and an optional `scope` that only narrows. Sent as a form or JSON, with no client authentication, under the shared-session trust model. Failures are 400 `invalid_grant`.
- Every grant sends `resource`: Voice's public origin plus `/v1`, with no query, fragment or trailing slash, which the kit maps to the `devresponse-voice` audience. An unknown resource is 400 `invalid_target`, as the kit answers today.
- The response is `{ access_token, token_type: 'Bearer', expires_in, scope }`, with `expires_in` from 1 to 900, as the kit's token endpoint answers today, served with `Cache-Control: no-store`.

**See also.** Q205 adds to this entry: the session grant refuses a session that a kit admin opened by impersonating the user. Q206: how the kit works out `scope` for every grant.

### Q60. What does the kit's organizations endpoint answer, and with which permission?

**Design.** 10.9: `GET /api/v1/organizations/{id}` with "(name, status, owners)". 6.4 reads it "using a platform OAuth client", and suspends an organization only on an explicit status, never because a read failed.

**Reading.** `{ organization: { id, name, status, owners: [{ user_id }] } }`, with `status` `active`, `suspended` or `deleted`; the kit maps its own statuses (pending, suspended and archived become `suspended`). A deleted organization answers 200 with `deleted`; 404 is only for an ID the kit never had, and Voice treats it as an error. Extra fields are allowed. The call needs `admin.orgs.read` (`KIT_ORGANIZATIONS_SCOPE`), with a kit token for the kit's own audience, not a Voice token.

**See also.** Three later entries change this one. Q207 replaces the permission: the call needs the platform client's own scope, `platform.voice.lookup` (`KIT_PLATFORM_LOOKUP_SCOPE`), not `admin.orgs.read`, and `KIT_ORGANIZATIONS_SCOPE` no longer exists. Q209 defines `owners` by permission and adds the required `billing_managers` beside it. Q208 says what the kit keeps so that a deleted organization answers 200 with `deleted`.

### Q61. Where are the kit's signing keys, and what is the issuer?

**Design.** 12: "Ed25519 only, checked against the kit's JWKS", with no path. The design doesn't give the issuer's value.

**Reading.** `/api/v1/jwks.json`, the kit's existing route. Only OKP Ed25519 (EdDSA) signing keys are accepted, and an empty key set is valid. `iss` is the kit's public origin (`API_JWT_ISSUER`, else `BETTER_AUTH_URL`), and Voice is configured with the same value; the token, JWKS and organization paths are on that origin.

### Q62. How strictly is kit JSON read?

**Design.** Not addressed.

**Reading.** Kit-facing JSON (claims, requests, responses, the organization, the JWKS) allows unknown fields, so either side can add one. The call token's header and claims are strict, because only Voice writes them.

### Q63. What does the call token carry?

**Design.** 6.3 names the organization, agent, call, direction, allowed tools and task; HS256 with two live keys; it "expires at the call's limit plus 5 minutes" and is revoked when the call ends.

**Reading.** `iat`, `exp`, `org`, `agent`, `call`, `direction`, `tools`, and `task` (required outbound, refused inbound), with no `aud`, `iss` or `jti`; `kid` names one of the two keys. Each tool appears once and is offered in the call's direction (10.3: a tool marked `no` is refused). Revocation means the tool server refuses a token whose call has ended, whatever its `exp`. The dialer mints the token of an engine-dials (Out-A) placement, for the plan it passes to `place`; call setup mints an Out-B bridge's when it accepts the bridge (6.2; 9.2 "Out-B bridge" step 3). Either mints only the tools offered for the call's task: `findOpenings` only on a `reschedule` task, and `transferCall` only when the task allows transfers (`OutboundAvailability`).

## Constants (20.1 row 8)

### Q64. Which units do the constants use?

**Design.** The design mixes seconds, minutes, hours, days, years, MB and GB.

**Reading.** Units are in the names (`src/constants.ts`): `_MS` for clock durations; `_SECONDS` for fields counted in seconds (JWT times, signed URL lifetimes, the carrier's dial `Timeout`, billed time); `_DAYS` and `_YEARS` for retention and legal periods, with years counted on the calendar; `_BYTES`, with MB and GB read as 10^6 and 10^9 bytes, the stricter reading of every cap (this matters if `memoryMb` is ever applied as MiB); `_RATIO` from 0 to 1.

### Q65. What about numbers the design leaves open?

**Design.** No number is given for the per-page OCR timeout (7.7), a plan's call limit (IN-6), general API rate limits, the idempotency window and page size (10.4), the server's idle timeout (10.9, "set above" the heartbeat), or a deployment-wide outbound total beyond the 60% share.

**Reading.** Left out of constants.ts: no number was invented for these. A plan's call limit is plan data. The extractor suite's 30,000 ms per OCR page (Q96) is a test default, not a constant. The per-page OCR timeout is the caller's to pass (`ParseLimits.ocrPageTimeoutMs`): Yuri decided 30 s on 9 December 2026, which the parser recommends (`OCR_PAGE_TIMEOUT_MS`) and knowledge passes (`modules/knowledge/parser/QUESTIONS.md` Q2).

**See also.** Q196: a plan's call limit is plan data (`call_limit_seconds`), 30 minutes (`PLAN_CALL_LIMIT_SECONDS`) unless the plan sets another (review item 47).

### Q66. How are approximate and *(verify)* values kept?

**Design.** 7.1: "no answer in ~4 s *(verify)*". 7.7: "about 2,000 entries", "a ratio of 100–200:1", "about 16 megapixels".

**Reading.** At face value. A *(verify)* value says so in its comment, and a range keeps both bounds as `_MIN` and `_MAX`.

### Q67. May a constant name a vendor?

**Design.** AGENTS.md: "Code never names a vendor". 7.5: "Twilio allows 100 trunks per account".

**Reading.** Kept as `ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT`, treated as adapter data, as the contracts already name adapter IDs. The integrator may move it into the Twilio adapter.

### Q68. How long is the past-due grace period?

**Design.** 14.5 `past_due`: "Keeps working for 7 days". 14.10 "To confirm before launch" lists the grace period, with 7 days as the default (H2).

**Reading.** `BILLING_LIMITS.PAST_DUE_GRACE_DAYS` = 7, the design's default, until 14.10 confirms it. `graceEndsAt` is the time the account went past due plus 7 days, and Free limits apply from that instant on; outbound is paused throughout (`BillingAccountEffect`).

## Failover, credentials and billing (7.3, 7.5, 14)

### Q69. What happens to new work on an adapter whose breaker is open, and what closes it?

**Design.** 7.3: the breaker "opens … for 5 minutes. After that, one probe is allowed through." Nothing says what `withFailover` does with new work that still reaches that adapter (manual mode, no Ready fallback, no capacity, or the 5-second binding cache after a switch), which outcome counts as the probe's, or whether samples recorded meanwhile count.

**Reading.**

- `withFailover` refuses the work without calling `fn`: a `VendorError` `unavailable` naming the adapter, with `retryAfterMs` set to the time the breaker stays open, and no sample. Nothing is retried elsewhere. While a probe is in flight after `OPEN_MS`, nobody knows when the breaker closes: the fake gives the longest the probe can still hold its place (the earliest probe's start plus `OPEN_MS`, less now), and the suite checks only the refusal.
- The breaker stays open for the whole `OPEN_MS`: samples recorded meanwhile (probes, work pinned to the adapter) are stored but don't count.
- After `OPEN_MS`, `PROBES_AFTER_OPEN` calls go through and the rest are refused. The first sample recorded after `OPEN_MS` decides, whether it comes from that call or from a W1-OPS probe: a vendor-side failure reopens the breaker for another `OPEN_MS`, and any other outcome closes it, a 429 or `auth` included. A probe that reports nothing frees its place after another `OPEN_MS`.
- The same holds on platform and organization accounts.

### Q70. What is an attempt, what is a failure, and which breaker does a sample count toward?

**Design.** 7.3: at least 50% vendor-side failures over at least 10 attempts within 60 s; 429s never count, and failed probes do (13.4). Breakers are per account, and `vendor_health` is keyed by adapter and account. `BreakerState.orgAccountOpen` takes only a credential ID.

**Reading.** Every sample is an attempt, probes included; a failure is a sample whose kind passes `countsTowardBreaker`. The window holds attempts strictly younger than 60 s, and the breaker opens at 10 attempts or more with at least half failures, or at once for `quota` on an organization account (Q6). An error from `fn` that isn't a `VendorError` records nothing and never opens a breaker. The platform account has one breaker per dependency and adapter; an organization account has one per credential, whichever adapter or dependency its samples came from. Only the platform breaker of a binding's active adapter can switch the binding; an organization account's breaker only sends that organization's new work to the default, through `credentialFor`.

### Q71. Where does an automatic switch go?

**Design.** 7.3: in auto mode, new work moves to the next Ready adapter if the calls at once fit the fallback's limit with 20% headroom; switching back is manual. 7.4 defines the levels. Nothing says whether the search wraps around, what to do when the fallback's own breaker is open, or what level the old adapter takes.

**Reading.** To the first adapter after the active one in the binding's order that is Ready and has a closed platform breaker. There is no wrap-around to earlier adapters, and Coded adapters are never chosen. The old adapter becomes `ready` and the new one `live`; `switched_by` is `auto`, and the reason names the breaker. When none qualifies, nothing moves and the operator is paged. Nothing switches back automatically, and a manual-only dependency never switches automatically (Q1). A binding store may refuse a `carrier.numbers` binding in `auto` mode or take it, but then never switches it automatically: the failover suite accepts either, and `fakeBinding` and the suites default it to `manual`. The fake's capacity check is a predicate, because the fake doesn't know vendor limits.

**See also.** Q197 narrows this entry: `payments` never switches automatically, and an automatic switch of `search.index` goes only to `postgres` (`autoSwitchAllowed`). Q195: failed probes alone still open no breaker.

### Q72. What do `adapters()` and `adapter()` cover, and when does a switch become visible?

**Design.** Q4: `adapters` lists every coded adapter with its level in the binding's order, and `adapter` returns a named adapter or null. 7.2 gives a 5-second cache.

**Reading.** `adapters` lists exactly the binding's order (`BindingSchema` makes the levels name exactly those adapters). `adapter` returns any coded adapter, in the binding or not, and null for anything else, names inherited from `Object.prototype` included. The cache is per dependency, and a copy read exactly 5 seconds ago is stale, so a switch reaches every lookup within 5 seconds.

### Q73. How do credential versions, statuses and route tokens relate?

**Design.** 8 has `credentials.version`; 7.5 "Per call" keeps a call on its version, and 7.5 "Webhooks" sets the vendor's webhook up once; 10.1 names the credential by its route token. Nothing says whether saving again changes the ID or the token, or whether status is per version.

**Reading.** Saving again for the same organization and vendor adds a version with the same ID and route token, so the vendor's webhook keeps working. Status is one per credential, not per version. `byRouteToken` returns the latest version whatever its status, the defaults' included; the defaults are version 1, and `byId` finds them only at that version. `byId` reads the versions until the credential is removed, and then answers null for every version, while `byRouteToken` finds nothing; the suite tests both (Q5).

**Decided** (Yuri, 9 December 2026, item 19 of the open decisions after Wave 1): `DELETE /v1/credentials/{vendor}` doesn't wait for calls still on the credential. The credential is unreadable at once; a call already running on it goes on at the engine, but its remaining turns can't be followed.

### Q74. When does `reportFailure` raise an alert?

**Design.** 7.5 "On failure": the credential becomes invalid, and its owners and the operator are alerted.

**Reading.** For `auth`, one alert when the credential turns invalid, and none for further failures while it stays invalid, until a re-check makes it valid again. For `quota`, every report raises one and the credential stays `valid` (Q5): the fake does so, and the suite requires the alert. Whether W1-CRED throttles repeated quota alerts, and through which channel they go, is open: no event is named for them, and the account's breaker already moves the work (Q6). The defaults (`env:*`) and unknown IDs are ignored, because the platform's breakers and probes watch the operator's own keys. The suite requires an alert naming the organization, the vendor and its kind (`CredentialFailureAlert`).

### Q75. How does `syncCatalog` map the catalog onto a provider?

**Superseded** by Q286.

**Design.** 14.3 has plan and apply, BL-5 never changes a sold price, and 14.7 stores each price version's provider ID. Nothing maps plans, prices and meters onto a provider's products.

**Reading.** A product per plan; a price per price version, for plan prices and the other prices alike; and a meter per ledger kind, only on providers that take usage as it happens. A catalog that `CatalogSchema` refuses, or that changes a held price version in place, is refused whole before anything changes, on a dry run too, so `drv ops billing plan` shows the error before `apply`; the suite requires a rejection, and the fake throws `invalid_request`. The extras a sold price sells are part of it: changing them in place is refused and needs a new version. Only their set counts, so reordering them is no change (the fake's own tests). `retired` archives a price, and renaming a plan updates its product. The suite's catalog leaves out Free and Enterprise, so it doesn't pin how providers handle them.

### Q76. What may `checkout`, `changePlan` and `cancel` assume?

**Superseded** by Q286.

**Design.** 14.2: checkout returns a page or `changed`. 14.5: upgrades apply now, downgrades at the cycle's end, and canceled accounts keep the paid plan until the cycle ends.

**Reading.** `checkout` needs `ensureCustomer` first (`invalid_request` otherwise) and refuses retired prices and prices that aren't a plan's. An account with a live subscription at the provider moves to the new price at once, answering `{ changed: true }` and sending `subscription.updated`. `cancel` can be called twice. Cancelling at `cycle_end` sends `subscription.canceled` at once, with `endsAt` at the provider's period end (Q15); the subscription stays active, set to cancel, until then. A change made now drops one scheduled for `cycle_end`: the latest choice holds, so an adapter releases a pending schedule when it changes the plan now (the suite tests it). An unknown subscription raises a `VendorError` whose kind the suite doesn't pin (the fake answers `not_found`, and `invalid_request` for another organization's).

### Q77. How is usage grouped at the provider?

**Superseded** by Q286: no usage is reported to a provider.

**Design.** 14.2: Polar and Stripe take usage as it happens, Paddle at the cycle's close. 14.4: reporting is idempotent by line key. BL-9: each line keeps the provider's reference.

**Reading.** One `reportUsage` call carries one organization's lines for one cycle, in the account's currency (`invalid_request` otherwise). Taken as it happens, each new line is one meter event; at the cycle's close, each kind is one charge for the new lines in the call. Lines already taken keep their reference, and every line gets one back.

### Q78. What signature do the billing fake's webhooks use?

**Superseded** by Q286, except for the signature of the fake, which stays as described.

**Design.** 14.6 and 14.9: `parseWebhook` checks the signature and throws on a bad one; 12 gives a 5-minute replay window. Each provider signs differently, and phase 0 records real traffic (20.1 row 1).

**Reading.** A provisional scheme, documented in the fake's header: the signature header holds `t=<seconds>,v1=<mac>`, the lowercase hex HMAC-SHA256 of `<t>.` and the raw body, keyed with the webhook secret. An empty secret signs with the empty key, as a forger could: WebCrypto refuses an empty key, so the fake keys it as one zero byte, which HMAC pads to the same block (RFC 2104). The body is `{ events: [...] }`, and unknown event types are skipped. A bad or missing signature, a time outside the replay window, or an empty secret throws a plain `Error`, not a `VendorError`: it isn't a vendor failure, so it never reaches a breaker.

## Vendor fakes and suites

A reading about a fake binds no implementation: it says what the fake does, so tests can rely on it. A reading about a suite binds every implementation that runs it.

### Q79. How does a suite skip a test an implementation can't support?

**Design.** The brief asks for a test whose optional driver method is missing to be skipped, but `@devresponse/voice-testing` can skip a test only when it is registered, and the driver arrives at run time.

**Reading.** By feature (README "Optional features"; `SkipOption`, `testOrSkip` and `driverMethod` in `src/suites/instance.ts`). Each suite names its features, such as `BlobStoreFeature`; an implementation lists those it can't support in `options.skip`, and their tests are registered with `it.skip`, so the report shows them as skipped. A test whose driver method is missing while its feature isn't listed fails and names the method, so no test passes without running. This replaces the builders' readings that such a test returns early and passes, or that a driver answers false when it can't produce a failure.

### Q80. What does each suite require of `check()`?

**Design.** Q13: a read-only `check()` that throws a `VendorError`. 13.4 runs API checks every minute and feeds the breakers. Nothing says how a suite can tell a check is read-only.

**Reading.** `check` resolves while the vendor answers. After a planned failure of each kind a vendor causes (`unavailable`, `timeout`, `quota`, `rate_limited`, `auth`: every `VendorFailureKind` except `invalid_request` and `not_found`, which come from our own requests; the voice engine and carrier suites plan all seven), it rejects with a `VendorError` of that kind naming the adapter, and it resolves again on the next call, keeping no failure state. The driver plans `quota` in the form the vendor sends it, such as a 402, a 429 whose body names the quota (OpenAI's `insufficient_quota`), or another status whose body says so (Q194), so an adapter that reads every 429 as `rate_limited` fails (Q6). The suites derive their lists from `VENDOR_FAILURE_KINDS`, which a core test pins to every kind. Read-only is tested only where the interface shows it: the text model and the embedder receive only `check` requests (no completion, no embedding), the mailer sends nothing, and the search index's counts and results don't change.

### Q81. How do suites run against live sandboxes?

**Design.** 20.5 runs adapter suites nightly on a sandbox, without saying how runs are kept apart or cleaned up.

**Reading.** Suites name keys, organizations and chunks with a run tag taken from `Date.now()`, which the `keyPrefix` option and the `newOrgId` driver method can override. They take `testTimeoutMs`, and dispose of every instance after each test (`SuiteInstance.dispose`). `Date.now()` appears only in suites, never in fakes.

### Q82. Must embedding vectors have unit length?

**Design.** The embedder returns "one vector of `EMBEDDING_DIMENSIONS` numbers per text". 7.6 ranks by vector similarity without naming a metric.

**Reading.** Yes (|norm - 1| < 1e-3), so cosine and inner product rank alike in every index. An adapter whose model doesn't normalize does it itself.

### Q83. How many texts may one `embed` call carry, and what does an empty text do?

**Design.** 10.6 doesn't say; OpenAI takes at most 2,048 inputs a request, other vendors fewer.

**Reading.** Any number: the suite sends 2,100 and checks their order across request boundaries, so adapters split batches themselves. The suite doesn't test empty texts; the fake refuses one as `invalid_request`, as OpenAI does.

### Q84. What may `inputType` change?

**Design.** Q10: adapters that don't distinguish queries from documents ignore it. Nothing says the two kinds of vector must be comparable.

**Reading.** Both give `EMBEDDING_DIMENSIONS` numbers, and a text embedded as `query` lands nearer the `document` vector that answers it than an unrelated one, which 7.6's search depends on. Whether `inputType` changes the vectors is not required either way.

### Q85. What does a text model's `json` format guarantee?

**Design.** `TextRequest.format`: "`json` asks for one JSON object; the caller still validates it."

**Reading.** Only that a scripted JSON reply comes back unchanged and parses; a live model isn't required to return valid JSON. The fake answers `{}` by default, and refuses an empty prompt, `maxOutputTokens` below 1 and a `timeoutMs` that isn't positive as `invalid_request`.

### Q86. What does "sent at most once, where the adapter supports it" mean for the mailer?

**Design.** `Mail.idempotencyKey`: "The same key is sent at most once, where the adapter supports it." Nothing says what a repeated key answers, or whether a failed send uses the key up.

**Reading.** A repeated key always resolves, so a retried job never fails on it, and a failed send doesn't use up its key, so the retry is delivered. At-most-once delivery is required unless the run lists the `idempotency-keys` feature in `skip`, for a vendor with no idempotency keys. The fake refuses `to: []` as `invalid_request`.

### Q87. Which `BlobTooLargeError`, and what does an empty prefix do?

**Design.** Q14: a capped `get` ends with a `BlobTooLargeError` after at most `maxBytes` bytes. Nothing says adapters must use the contracts' class, or what `deletePrefix('')` does.

**Reading.** The error must be the contracts' `BlobTooLargeError`, with `maxBytes` equal to the cap, so the parser can test for it by class, and the bytes delivered first must match the start of the object. `deletePrefix('')` is refused, because an empty prefix would name every key; the fake refuses `delete('')` too.

### Q88. What does `copy` do when the source is missing?

**Design.** 10.9 step 4 copies the staging object to its final key with the checked type, as an attachment, without saying.

**Reading.** It fails as `not_found` and writes nothing. `copy` sets the content type it is given (which catches an S3 adapter that keeps the source's type), stores the copy as an attachment, and leaves the source for the API to delete.

### Q89. How long may signed URLs live?

**Design.** 10.9: a signed PUT is valid 10 minutes and fixes the declared type, not the size; signed GETs are short-lived and served as attachments. No maximum is given.

**Reading.** The suite signs PUTs for `UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS` (600 s) and GETs for `UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS` (300 s), the lifetimes the API signs with, and checks that each is refused a second after it expires (the `clock` feature), that a PUT with another content type is refused, and that a write after completion never reaches the final key. The fake accepts TTLs from 1 second to 7 days (SigV4's maximum).

### Q90. What happens on a search space that was never ensured, or was dropped?

**Design.** 7.6 and 10.6 define `ensureSpace` and `dropSpace`; nothing says what the other calls do on a space that doesn't exist.

**Reading.** `search` returns `[]`, `count` 0 (with or without a `docId`) and `presentIds` `[]`, and `remove` and `dropSpace` do nothing, because deletions and purges are retried (7.7: "Every step can safely run twice"). The fake also refuses an upsert into a space never ensured, as `not_found`, which the suite doesn't require.

### Q91. In what order does `presentIds` answer, and what is an empty `docId`?

**Design.** `presentIds` returns "which of these chunk IDs the space holds", with no order or rule for duplicates. `count`'s `docId` filter doesn't say what an empty one means.

**Reading.** The suite compares `presentIds` as a set. The fake returns each present ID once, in the order asked, and refuses an empty `docId` in `count` and `remove` as `invalid_request`, so a bug can't count zero and pass for a verified deletion (7.7 step 2); the suite doesn't require that refusal.

### Q92. How does the search index suite run on Postgres, which "needs no writes"?

**Design.** 7.6 "Writes": Postgres holds every chunk and vector, so its adapter needs no writes. The same contract applies to all three indexes.

**Reading.** The driver's optional `sourceWrites` writes into `kb_chunks` and `kb_vectors` after each interface write, so the Postgres run uses the same tests. Chunk and document IDs are unique to each test. The generations test writes one chunk ID in two generations, which assumes `kb_vectors` keeps one vector per generation.

### Q93. How do index filters, edge cases and capabilities behave?

**Design.** `IndexQuery` has optional `docIds`, `lang` and `vector`, and a `mode`; 7.6 drops the vector during a re-embed. Nothing covers `docIds: []`, how `lang` matches, a hybrid query without a vector, or each vendor's capabilities.

**Reading.** In the suite: a hybrid query without a vector answers by keyword alone (`matchedBy` `['keyword']`); without `can.hybrid`, so does one that carries a vector, never refused, as Postgres answers when it stands in for a dropped index (7.6); `lang` matches exactly; hits carry exactly `chunkId`, `score` and `matchedBy`; `warm` exists exactly when `can.warm`. In the fake only: `docIds: []` matches nothing; capabilities default to `{ hybrid: true, warm: false, rerank: false }` for Postgres and `{ hybrid: true, warm: true, rerank: false }` for turbopuffer and Kosha; spaces are also kept apart by fingerprint, which the suite doesn't test, because a generation already implies one model.

### Q94. Who normalizes extracted text, and how are hidden Word text and DOCX headers tested?

**Design.** 7.7 "Every file": text is normalized before chunking (NFKC, zero-width and bidirectional controls removed, hidden Word text dropped). "DOCX": headers and footers are read.

**Reading.** Every extractor returns normalized text, and the suite checks NFKC and that zero-width and bidirectional controls are gone. Its DOCX fixture has `headerText`, which must be read, and `hiddenText`, which must not; the fake's format marks both.

### Q95. Which error codes does the extractor itself return?

**Design.** 7.7 "Errors" lists the final and retryable codes, and `/complete` (10.9) already refuses empty and wrong-type files. Nothing says which codes come from the extractor rather than the pipeline, or what `maxChars` counts.

**Reading.** Each with the flag `isRetryableDocError` gives it: `empty_file` for zero bytes; `corrupt_file` for a NUL byte or invalid UTF-8 in TXT or MD, and for bytes that aren't a PDF or DOCX; `encrypted_file`; `parse_limit_exceeded` past `maxPages`, a preflight limit or, in `ocr`, a page image over `maxImagePixels` (final, not killed; `extract` needn't check images embedded in a document, and the fake allows exactly `maxImagePixels`); `content_too_large` past `maxChars` (in the fake, UTF-16 code units of the normalized text); and `no_extractable_text` when only whitespace or format characters remain.

### Q96. What does an extractor do with limits `ParseLimitsSchema` refuses?

**Design.** Q16: the schemas check what crosses the parser's boundary. 7.7 gives no per-page OCR timeout.

**Reading.** Invalid limits are a caller's bug: `extract` and `ocr` reject them before reading the file, as a `VendorError` `invalid_request` naming the adapter. The suite's `ocrPageTimeoutMs` defaults to 30,000 ms, which a run can override. The fake applies `maxPages` and `maxChars` but doesn't model the timeouts or memory: a test plans a kill with `killNext`.

### Q97. What does OCR return, and how are warnings capped?

**Design.** 7.7: OCR records a confidence, and low-confidence pages add a warning, with no threshold. `ExtractionSchema` accepts at most 1,000 warnings of at most 500 characters each.

**Reading.** `ocr` returns exactly the pages asked for, with source `ocr` and a confidence from 0 to 100. A page where OCR reads nothing is still `ok`, with a warning, because deciding a document has no text is the caller's job. A page outside the document is `invalid_request`, as the parser would answer 400. The fake warns below 60 (`lowConfidence`), the threshold Yuri decided on 9 December 2026, which the parser uses too (`LOW_OCR_CONFIDENCE`; `modules/knowledge/parser/QUESTIONS.md` Q4), and past 1,000 warnings keeps 999 and adds "N more pages with warnings", so the result still parses; W1-PARSE needs the same cap.

### Q98. How does the key wrapper fail on a context mismatch?

**Design.** 7.5: `unwrap` "fails when the context differs from the one it was wrapped with", without naming the error or saying whether entry order matters.

**Reading.** Unwrapping with a different, extra or missing context entry, or an altered ciphertext, rejects; the fake uses a `VendorError` `invalid_request`, as KMS's `InvalidCiphertextException` is a 400. The context is a map, so order doesn't matter. Another instance with the same key can unwrap, as after a restart. Service failures in `wrap` and `unwrap` are `VendorError`s of their kind.

### Q99. How are the telephony fakes' webhooks signed?

**Design.** 10.1: the route token names the credential whose secret checks the signature. 20.1 row 1: vendor behaviour is unverified until phase 0. `VerifiedHook.query` is trusted where the vendor signs the URL.

**Reading.** One provisional scheme for both fakes, documented in `src/fakes/voice-engine.ts`: `x-fake-signature` carries `v1=` and the lowercase hex HMAC-SHA256, keyed with the credential's webhook secret (Twilio's auth token), of `t=<seconds>` and a newline where the request carries a signed time (`x-fake-signed-at`), then the URL and a newline, then the body's exact bytes. The URL is covered so an adapter can trust what its own callback URLs carry, such as the stateless AMD callback. The engine fakes sign a time on every webhook and refuse one without, since all three engines sign one; the engine suite's `clock` test requires `signedAt` to equal the signing time. The carrier fake's Telnyx bodies carry theirs (`meta.sent_at`), and Twilio's sign none. Real adapters check their vendor's scheme behind their own drivers.

**See also.** Q200 corrects this entry: that every engine signs a time is known for GPT-Live only, and is an assumption for Ultravox and ElevenLabs until the fallback smoke tests check it. Q199: the carrier fake now also checks which account holds the sender of a text or a dialled call.

### Q100. What can the fallback engines do in the fakes?

**Design.** 4.1 marks Ultravox's and ElevenLabs' outbound SIP *verify*; their greeting is a first message, and keypad digits reach the model. The sideband and client delegation are GPT-Live's (10.2).

**Reading.** `FAKE_ENGINE_CAPABILITIES`: GPT-Live has every capability, with a clip format; Ultravox and ElevenLabs have `outboundSip` only. Phase 0 can change `outboundSip`. Until phase 0 records real clips, GPT-Live's clip format is 24 kHz mono WAV (`FAKE_ENGINE_FIXTURE_FORMAT`). The suite checks that optional methods exist exactly when their capability is set.

### Q101. What do operations on calls that are over, unknown or another account's do?

**Design.** 10.6 doesn't say.

**Reading.** In the fake only; the suites assert none of it. `follow`, `transfer`, `hangUp` and `recording` on an unknown call or another account's throw `not_found`, and so do `follow` and `transfer` on a call that is over; `hangUp` on an ended call does nothing. `recording` on a call still up answers `pending` with `retryAfterMs` null; the suite never asks before the call ended. `answer` on a call no longer incoming returns `ok: false` with `invalid_request`, and `reject` throws `invalid_request`. A closed session keeps its first reason and its methods throw `invalid_request`, as does `answerQuestion` for a delegation never asked.

### Q102. How do buying, releasing and re-buying numbers behave?

**Design.** 10.6 lists `buyNumber` and `releaseNumber` with no idempotency or error rules; 7.5 "Trunks" binds later work on a trunk to the account that holds it.

**Reading.** In the fake: a number not for sale is `invalid_request`; an unknown trunk or another account's is `not_found`, and another carrier's `invalid_request`; releasing a number not held is `not_found`; a released number doesn't return to sale. The suite asserts only that another account can't put a number on a trunk (`not_found` or `invalid_request`), and that the holder can.

### Q103. What does caller-ID verification answer by default, and who may send a text?

**Design.** 11.3: a number held at another carrier is shown only once verified. 10.6 says nothing about `sendText`'s `from`.

**Reading.** In the fake: `verifyCallerId` says verified for a number the account holds and pending for any other, until a test sets the status; Twilio's pending shows a code, and Telnyx's sends one. After a wrong code, `confirmCallerId` says failed and verification starts again. `sendText` accepts any E.164 `from`, so other packages' tests needn't buy a number; real carriers refuse that.

**See also.** Q199 replaces the last sentence: `FakeCarrier.sendText` now refuses a `from` the bound account doesn't hold, and `dialAndBridge` a caller ID the account neither holds nor has verified, as real carriers do. A test that needs a sender quickly uses the fake's `holdNumber` control.

### Q104. What happens to a redelivered webhook?

**Design.** 10.1: every handler is idempotent on the provider's event ID.

**Reading.** Both suites require the same request to verify again at once, with the same `eventId`: the replay window doesn't refuse an immediate redelivery. Different webhooks have different IDs, and `parseEvents` keeps the provider's event IDs, stable on redelivery.

### Q105. What must `answer` hand the engine?

**Design.** 9.1 steps 3b and 4, and 10.2. `SessionPlan.instructions` carries the date, time and time zone (10.3), and each adapter builds `/mcp` or `/tools/{name}` (4.3).

**Reading.** The instructions and greeting the engine received contain the plan's text, which an adapter may wrap, so the date, time and zone arrive. The voice and the call token are equal, and the allowed tools the same set. Tool URLs are exactly `{edgeUrl}/mcp`, or `{edgeUrl}/tools/{name}` for each allowed tool. The language and `maxDurationSeconds` are not checked.

### Q106. Which names do the fakes use where the design gives none?

**Design.** 10.1 gives only GPT-Live's `live.transport.incoming` and `/hooks/elevenlabs/{routeToken}/{kind}` without kind names; 4.2 gives route codes `oa`, `uv`, `el` and `tw`, and none for Telnyx.

**Reading.** The fakes' own: GPT-Live's other event `batch.completed`; Ultravox's `call.incoming`, `call.events` and `webhook.test`; ElevenLabs' kinds `conversation-initiation`, `post-call` and `post-call-audio`; Telnyx's route code `tx`. The suites check no name.

### Q107. What happens on AMD `unknown`?

**Design.** 9.2: a human is bridged to the engine; a machine gets the voicemail and never reaches the engine. `CarrierEvent`'s AMD result allows `unknown` with no action.

**Reading.** The suite requires only that the webhook reads as AMD `unknown` with a valid response. Conservatively, the fake plays the voicemail, so the agent never talks to a machine. W2-DIAL, W1-TW and W3-TX decide for real.

### Q108. Which class does a quota failure take in `PlaceResult`?

**Design.** `PlaceResult` classes: `pre_ring` (refused creation, 5xx, timeout), `config`, `auth`, and `rate_limited` (shed, not counted). Q6 counts `quota` like an outage.

**Reading.** The route suite doesn't fix it: it fixes the class only of the five pairs of `OUTBOUND_ROUTE_FAILURES`, and leaves the class of `quota` and `not_found` to the routes. Guidance for W2-DIAL: `pre_ring` with kind `quota`, which moves to the next route and counts toward the breaker of the account it happened on, that route's on the default account; never `rate_limited`, which would shed the attempt without counting it. The result names the credential (`PlaceResult.credential`), the engine's or the carrier's (`DialTask.credentials`): for `auth`, the one the vendor refused, and for kind `quota`, whatever its class, the one whose account can't be used; every other failure names none. So the dialer reports an organization's credential with `CredentialResolver.reportFailure` (`auth` or `quota`), and records a `quota` failure's sample for the route on that credential's account (`HealthSampleBase.account`), which opens an organization account's breaker at once (Q6, Q70). The suite asks for `auth` and for kind `quota` on each credential the route's vendors are asked with (`OutboundRouteDialled.credentials`) and checks the credential the result names; of a `quota` failure it checks the kind, not the class.

### Q109. When does a text send a status, and when are segments known?

**Design.** 10.6: `statusUrl` is optional; segments are the carrier's count when known at once, and `sms.status` settles them (14.4).

**Reading.** The fake sends no status webhook for a text without a `statusUrl`, and counts segments at once: GSM-7 (160, or 153 per part, extension characters counting 2), otherwise UCS-2 (70, or 67 per part). The suite accepts null at send, requires the carrier's count to be at least 2 for a three-sentence text, and requires `sms.status` to carry the carrier's count.

### Q110. Does each Ultravox or ElevenLabs account have its own SIP address?

**Design.** 7.5: an organization's own OpenAI project has its own SIP address, because the project ID is in it. Nothing says the same for Ultravox or ElevenLabs.

**Reading.** The suite requires only that `sipUri(credential)` matches the vendor side's address for that credential, whatever the binding, so an adapter with one address per vendor passes if its driver reports it. The fake gives every account its own address (the OpenAI project, or the credential ID) and makes no request.

## Domain services: call tasks, rules, consent and limits

### Q111. When does a callback first run, and when does it expire?

**Design.** OUT-8 and 10.3 make a callback task that runs on its own; 10.4's `not_before` and `not_after` are optional. No delay or expiry is given.

**Reading.** `notBefore` is now plus `TaskServiceOptions.callbackDelaySeconds`, read as 900, so the dialer never rings a caller who is still on the line. There is no `notAfter`: the task's 3 attempts end it. `allowTransfer` is false (Q23). A real service's delay is a finite number more than 0: `taskServiceContract`'s first test fails a subject run with any other, so its callback tests can't pass without the delay being honoured. FakeTaskService also takes 0, for a test that wants a callback due at once.

### Q112. Which statuses can a task have?

**Design.** 8 `call_tasks.status` and 10.4 name `scheduled`, and Q18 needs a held state; no section lists them all.

**Reading.** `CallTaskStatusSchema`: `held` (waits for staff and is never dialled), `scheduled`, `in_progress` (claimed by `startAttempt`), `done` (with its final outcome), `expired` (`not_after` passed), `not_callable` (an attempt skipped with no next time; `outbound_paused`, `org_suspended` and `terms_not_accepted` wait instead, Q193) and `cancelled`. Using the 3 attempts on `voicemail`, `no_answer` or `busy` makes the task `done` with that outcome.

### Q113. Which mayCall checks refuse a new task?

**Design.** 10.4: `POST /v1/call-tasks` answers 422 not-callable with a `reason` such as `do_not_call`, without saying which of 11.2's seven checks apply.

**Reading.** Only steps 1 to 4 (feature, number guard, blocks, consent: `MayCallStandingReasonSchema`), because they hold whatever the time. Window, caps and retries depend on the time and the counters, so the dialer applies them.

### Q114. How do `call_tasks.window`, `not_before` and `not_after` relate?

**Design.** 8 has a `window` column; 10.4 has `not_before` and `not_after`.

**Reading.** The window runs from `notBefore` to `notAfter`. A null `notAfter` has no end: the attempts end the task. A `notAfter` that isn't after both `notBefore` and now is `invalid_input`. A task can still be called at exactly `notAfter`: a next time equal to it is allowed and schedules the task, and only a later one expires it (mayCall answers `expired` with null; `finishAttempt`). The task suite tests a skipped attempt whose next time is exactly `notAfter`: the task is scheduled then, and claimed at that time.

### Q115. Does a failed route count as an attempt?

**Design.** 9.2 and OUT-7 fail over across routes; 11.2 allows 3 attempts per task.

**Reading.** No. When every route fails before ringing, the attempt is `skipped` with `route_failed` and `attempts` doesn't change; the dialer chooses the next time. Such skips are counted on their own and end the task at a limit (Q232).

### Q116. What does Starter's "callbacks and reminders" allow?

**Design.** 14.3: Starter's outbound is "callbacks and reminders", and Pro "also campaigns". 11.1 lists callbacks, reminders or confirmations of the person's own booking, and follow-ups.

**Reading.** `callback`, `reminder` and `confirmation` (`BILLING_CALLBACKS_AND_REMINDERS_PURPOSES`). Follow-ups and reschedule tasks need full outbound access, and so do a campaign's task (`campaignId` set) and a selling task, whatever their purpose (`MayCall` step 1); otherwise mayCall answers `purpose_not_in_plan`.

### Q117. Does mayCall's feature check read the billing state?

**Design.** 11.2 step 1 names only the outbound switch. 14.5 turns outbound off on Free, pauses it at once on `past_due`, and turns it off after a canceled plan's cycle; suspension is the operator's (IN-7).

**Reading.** Yes: mayCall reads `BillingAccountEffect`'s `outbound` and `suspended` through `MayCallOrg`, with the reasons `org_suspended`, `outbound_not_in_plan`, `outbound_paused` and `purpose_not_in_plan`. `reserveOutbound` checks them again under the organization's lock, on the account's side only, with the same codes: it sees the task's purpose but not its campaign, so only mayCall refuses a campaign's task that needs `all` (`OutboundReservationRefusal`). It checks in mayCall's order, then the minutes, and the first that fails answers: suspended, `off`, `paused`, the purpose, outbound's share, then the allowance and the cap (`BillingLimits.reserveOutbound`). The suite tests each refusal against every later one that can apply with it, including `off` on a canceled callbacks-and-reminders plan after its cycle, whose plan wouldn't allow the purpose either.

### Q118. What counts toward outbound's 50% share?

**Design.** 11.2 step 6 and 14.4: outbound may use up to 50% of the included minutes. BL-7 puts own-key minutes on a separate meter.

**Reading.** Every outbound second counted this cycle, whoever paid (own key included), plus what calls in progress hold, measured against the included seconds. Own-key calls are subject to the share but never draw on the allowance. countCall measures outbound's draw on the allowance the same way, by the cycle's `outboundSeconds` of every payer (`BillingLimits.countCall`).

### Q119. Can an organization change the outbound caps?

**Design.** 11.2 gives 2 calls at once, 50 a day and 50%. 10.4 `/v1/org` exposes the caps, and 18 lists the numbers as "Outbound defaults".

**Reading.** `OrgOutboundCaps` carries the values in force, defaulting to `OUTBOUND_CAPS`. A setting may only lower them, which the `/v1/org` route validates. A share set above 50% changes nothing: mayCall never lets outbound use more than half the included minutes (the suite tests 80), and what's left must hold the dialer's 5-minute reservation (`MayCall` step 6). The organization's outbound window can only narrow L-3's (Q120). `reserveOutbound` checks 14.4's 50% only, under the organization's lock; an organization's lower share is mayCall's alone, outside it (`OutboundReservationRefusal`).

### Q120. In which time zone is the organization's outbound window?

**Design.** 10.4 `/v1/org` has an "outbound window"; L-3 lets an organization narrow the callee-local window.

**Reading.** In the callee's local time, like L-3's, and intersected with L-3's (and L-7's for selling to a US number) in every possible time zone of the callee. A wider setting changes nothing. A number with no zone on record, such as a toll-free or unknown area code, takes every North American zone from Newfoundland to Hawaii. Every area code that isn't Canada's, and isn't refused as `not_nanp` (Q155), counts as a US number, so US rules such as 3-in-30 apply (`referenceMayCall`). The suite tests 3-in-30 on a toll-free number whose contact is in New York, in Toronto, and in no zone on record: the area code decides, never the contact's zone.

### Q121. What if an organization sets no opening hours?

**Design.** 11.2 step 5 limits calls to opening hours, without saying what none means.

**Reading.** It is never open: `getOrgHours` answers an empty `weekly` and `open_now: false`, and mayCall answers `org_closed` with no next time to try.

### Q122. What is the next "window" after a voicemail?

**Design.** 11.2 step 7: "never twice in one window after a voicemail", without defining a window.

**Reading.** The callee's calling window for that day: L-3's window (and L-7's for selling to a US number) narrowed by the organization's, in every possible zone of the callee. A break in the opening hours doesn't start a new window. After a voicemail, the next try is the first allowed moment after that window closes, and at least 4 hours after the last attempt, which `retry_too_soon` answers first. Only a voicemail closes its window: `no_answer` and `busy` are retried in it. This replaces the earlier reading, which also narrowed the window by the opening hours.

### Q123. Which numbers does the 3-in-30 limit cover when the line type is unknown?

**Design.** 11.1 needs consent for mobiles and applies L-7's 3-in-30 limit to residential lines. Nothing tells Voice the line type.

**Reading.** Every US number whose consent for the task isn't `granted` (`MayCallContact.consent`: ConsentService.taskConsent's answer). So a confirmation or reschedule standing on the booking's reminder consent isn't capped, while a callback that passes on the caller's request alone is. A call exactly 30 days old no longer counts, and the next time is when the oldest of the latest 3 turns 30 days old (`MayCall` step 6).

### Q124. May a selling call go to a number on the National DNCL that gave consent?

**Design.** L-6 and 11.2 step 4: selling needs a DNCL scrub no older than 31 days. Express consent may exempt a number in Canada.

**Reading.** No. Every selling task (purpose `selling`, or any task of a selling campaign) needs a fresh scrub, and a listed number is refused (`dncl_listed`) even with consent. A callback's exemption never covers selling: a selling callback needs a grant like any selling task (`MayCall` step 4).

### Q125. How are a consent status and an opt-out worked out?

**Design.** L-1: consent per organization, number and purpose, kept append-only. Q19: `any` only for withdrawals. 11.2 steps 3 and 4: an opt-out on any channel blocks the call, and consent is checked per purpose.

**Reading.** The status is the latest record on that channel whose purpose is the one asked or `any`; at the same instant a withdrawal wins, and a later grant restores only its own purpose. `optedOut` is true when some channel has an `any` withdrawal and no later grant on that channel. Records are ordered by their own `at`, when the consent was given, never by when they were appended, so an older record appended later (an import) takes its place in time; `history` lists them by `at`, those with the same `at` in the order they were appended (`ConsentService`).

### Q126. What if less than 5 minutes are left to reserve?

**Design.** 14.5: the dialer "reserves 5 minutes from what's left before dialing", without saying what happens when less is left.

**Reading.** It is a refusal (`outbound_minutes_cap`, `no_minutes_left` or `spending_cap_reached`), never a partial reservation, and for these reasons the next try is the cycle's end, or now plus a short delay once that has passed and the cycle isn't rolled over yet (Q157, Q159). The suite tests all three reasons a second before the cycle's end (the end itself), at the end and a day after it (a short delay: more than zero and at most 15 minutes; the fake's is the reference mayCall's). Reserving again for the same call answers the same reservation, 300 s, and holds nothing more, even once no room is left or the call was counted.

### Q127. How does the minutes clock work with several calls at once?

**Design.** 14.5 "During a call" describes one call's clock.

**Reading.** One balance covers every call the organization has in progress and every outbound reservation, so two calls can't both spend the last minutes. Outbound reservations are topped up as the call uses them, and a counted call answers 0. checkInbound counts the readings of deployment-paid calls in progress and the outbound reservations; own-key calls reduce nothing. With nothing left it answers `cap_reached` where overage is allowed, else `out_of_minutes`. While the organization is suspended, the clock answers 0 for every call, own key included, and still records the reading, so the runner wraps the calls up (`BillingLimits.clock`). `reserveOutbound` decides under the organization's lock, so reservations made at the same time are decided one after the other, on one balance. Of two calls that find room for one reservation, one is reserved and the other refused (`no_minutes_left` on an account that may not go past its allowance). Two for one call answer the same reservation and hold it once. The suite makes both at once, after `expectConcurrentTransactions` checks that the driver runs them at the same time.

### Q128. May a managed account's calls go into overage?

**Design.** 14.5: managed accounts work "within operator-set allowances". 14.7 doesn't mention overage.

**Reading.** `BillingAccountEffect.overageAllowed` is false unless the operator set it. It is one flag for both directions: checkInbound, reserveOutbound and clock all read it.

### Q129. How are texts sent on the organization's own carrier account counted?

**Design.** 14.4 counts text segments against the allowance; BL-7's own-key meter is described for voice.

**Reading.** Apart, in `ownKeyTextSegments`, and never against the allowance.

### Q130. What does the spending cap cover?

**Design.** BL-8 caps spending on overage.

**Reading.** All of the cycle's overage, and nothing else. Text segments and transfers past their allowance spend the cap first, at the account's unit prices; voice then gets only the whole overage minutes the rest pays for, less the overage seconds counted, so CAD 10.10 at 20 cents a minute allows 3,000 s, not 3,030 (`BillingLimits`). Own-key calls are allowed whatever the cap (`checkInbound` answers allowed with `secondsLeft: null`), and only overage reaching the cap refuses (`cap_reached`, `spending_cap_reached`).

## Domain services: appointments and verification

### Q131. How many verification attempts does a call get, and what uses one?

**Design.** IN-5 asks for a keypad PIN or a texted code before a change and sets no limit on tries. 10.3's verifyCaller returns only `verified`, and 11.3 says nothing about attempts. The limit per call and the `attempts_left` output are this contract's additions, which Yuri has not approved yet (Open items).

**Reading.** A call gets a limited number of checks, `CallerVerificationOptions.attemptsPerCall`, read as 3, and verifyCaller's output says how many are left. Both are for Yuri to approve, with the number. Each `pin` or `text_code` start uses one (each code texted, each keypad entry listened for), and a wrong value spends that code. `confirm_subject` uses none, and neither does a refusal such as `invalid_input` or `not_allowed`. With none left, a start answers `not_verified` with `attempts_left: 0` and texts nothing. The number could move to constants.ts. The limits that count over all calls are in Q239.

### Q132. How do texted codes behave?

**Design.** IN-5 and 10.3's `text_code` method have a code texted and checked, without a length, an expiry, a normalization or what a resend does. 11.3 is about outbound calls and texts no code.

**Reading.** A new start replaces the pending code, and a start with no attempts left leaves the pending check as it was. A value with no code pending is `invalid_input`. In the fake: six digits, no expiry within the call, and a match that ignores spaces and dashes.

### Q133. Which check does `submitKeypad` make first?

**Design.** 11.3 doesn't order them.

**Reading.** Characters other than 0 to 9 are `invalid_input` first; then, with no keypad check pending, `conflict`.

### Q134. Where is the `confirm_subject` proof kept?

**Design.** 11.3 only requires the identity check (`verifyCaller(confirm_subject)`) before anything else is said. It keeps no words, and the design asks for proof only of consent (L-1). Keeping the person's own words as the proof of the check is this contract's addition, which Yuri has not approved yet (Open items); `CallVerificationState` doesn't return them.

**Reading.** In W1-APPT's record of the call's verification, by organization and call, with the `VerifiedContact` they prove; `state` doesn't return them. Only the words that verified the contact are kept: a repeat on the call answers `verified` without a new check and keeps the first words. The suite reads them through the driver's `subjectProof`. How long the words are kept is unset: the builder suggests the transcripts' retention (12: 1 year by default, set per organization). Open, for Yuri.

### Q135. What happens on a call from a withheld number?

**Design.** recordPreference, bookAppointment, findMyAppointment and verifyCaller key on the caller's number; 10.3 didn't say what happens when it is withheld.

**Decided.** Yuri, 8 December 2026 (item 26 of the review of 5 December 2026): the agent asks for a number, reads it back and books under it, as the current product does, and recording consent stays refused. bookAppointment takes that number as `phone`, which design 10.3 now lists. It refuses with `invalid_input` when the caller's number is withheld and `phone` is missing, and when the number is known and `phone` is given, so a booking goes under the number calling or, only when that is withheld, the number the caller gave. The number given isn't checked: a misheard or false one files the booking under the wrong contact. recordPreference still refuses with `not_allowed`, the stricter reading, because nothing shows that a number the caller speaks is theirs: the agent takes a message for the staff instead (Q19), and no consent is recorded for the number given. verifyCaller without `appointment_id` refuses with `not_found`, findMyAppointment answers none, and takeMessage answers `not_possible` for a callback when no number was given.

### Q136. What does "subject only" mean on an outbound call?

**Design.** Q21 and 10.3: an outbound call sees only its task's subject.

**Reading.** findMyAppointment returns the subject only if it is active and starts today or later, and, given a name and date, only if it matches them too. Any other appointment ID is `not_found` for change and verify, and so is everything on a call whose task doesn't exist. `CallerVerification.verify` states it for that case, with or without `appointment_id`. Only the fake's own test starts such a call: a harness over a database may be unable to write the `calls` row of a call whose task doesn't exist (8 `calls.task_id`; every outbound call runs for a task, L-5, 9.2), so the suite leaves it out.

### Q137. What do booking, cancelling and rescheduling do to slots and status?

**Design.** 10.3 and 11.3 make a booking `requested` when the service's booking is `request`, and 10.3 defines cancel and reschedule, without saying whether a requested appointment holds its slot, whether the old slot is offered again, or what a rescheduled appointment's status and staff member are.

**Reading.** A `requested` appointment holds its slot as a `booked` one does, so a slot is never promised twice: booking it again answers `conflict`. Two calls booking it at the same time get one appointment and one `conflict`; the suite books from two calls at once. Cancelling frees the slot, and rescheduling frees the old slot and holds the new one, so findOpenings offers the freed slot again. A reschedule takes the new slot's staff member, and makes a `confirmed` appointment `booked`, because the customer confirmed the old time; a `booked` or `requested` one keeps its status. A change answered `requested` holds no slot and frees none until the organization makes it.

### Q138. Does `bookAppointment` turn on reminder calls?

**Design.** `AppointmentRecord` has `reminderCall`; 10.3's bookAppointment captures no reminder consent.

**Reading.** No: `reminderCall` is false on every booking the tool makes, which the interface states and the appointments suite tests. The reason isn't a missing consent: the agent may ask for reminder consent at booking and record it with `recordPreference` (Q19). The reason is that the design has no organization setting that turns reminder calls on for phone bookings (Q240).

### Q139. When has a slot or an appointment passed?

**Design.** The tools refuse past slots and changes to past appointments, without defining "past".

**Reading.** Once its start is before now. findOpenings lists slots that start at or after now; findMyAppointment lists active appointments that start today or later in the organization's time zone.

### Q140. What range does findOpenings search without `date_to`?

**Design.** 10.3's `date_from` and `date_to` are optional, with no default.

**Reading.** From the later of `date_from` and today, within the implementation's search horizon; the fake's is 60 days (`searchHorizonDays`). A `date_to` before today is `invalid_input`.

### Q141. How are staff names matched?

**Design.** 10.3 takes a staff name without saying how it matches.

**Reading.** A name no staff member has is `not_found`. The suite uses exact names only; the fake ignores case and runs of spaces. Service names don't follow this: findOpenings and bookAppointment resolve `service` as KnowledgeService.findService does (Q150).

### Q142. Do existing appointments block openings?

**Design.** Openings come from availability rules; nothing says whether an appointment seeded outside a slot blocks one.

**Reading.** Left to the implementation: the suite never depends on it, and the fake blocks only the slots appointments hold.

### Q143. What does a change do on a request-only service, or when it can't apply?

**Design.** 10.3 changeAppointment, with Q22's `booking` and `mode`. Nothing says what a change does on a `request` or `none` service, or what confirming a `requested` appointment does.

**Decided.** Yuri, 8 December 2026 (item 27 of the review of 5 December 2026): on a service whose booking is `request`, a cancellation or a confirmation takes effect at once, and only a reschedule waits for the organization, because approval controls what goes onto the calendar and the first two add nothing to it. On a `none` service every change still waits. A change that waits answers `requested` and changes nothing until the organization acts, and so does any change with `mode` `request`; the agent passes `book` to cancel or confirm, and to reschedule passes `book` only on a `book` service. Confirming a still-`requested` appointment, or changing a cancelled or past one, answers `refused` with a reason. findOpenings on a `none` service is `not_allowed`. A service name two services share resolves to null, which the tools answer as `not_found`.

### Q144. How long is a retried tool call answered the same?

**Design.** The idempotency rules answer a retry within a call the same, without a bound.

**Reading.** A retried change on the same call and appointment is answered from the stored result only while the appointment is unchanged since, which a version check makes sure of. A retried booking answers the same appointment only while that appointment still holds the slot.

## Domain services: messages, calls and knowledge

### Q145. What is a message's `from` on an outbound call?

**Design.** `MessageRecord.from` is "the number the caller called from; null when withheld", and 10.3 offers takeMessage on outbound calls too.

**Reading.** `ctx.phone`, the other party's number: on an outbound call, the callee's, which is also the number called back unless `callback_number` is given.

### Q146. What goal does a callback task get?

**Design.** `CallbackTaskInput.goal` is "what the callback is for, in a sentence, for the agent's instructions"; OUT-8 and Q18 give no wording.

**Reading.** The implementation's wording; the suite requires only a non-empty goal. The fake writes "Call back the person who left this message: <body>". Keeping the body unsaid until `confirm_subject` succeeds (OUT-6, 11.3) is the job of the outbound instructions (W2-DIAL, W1-RUN), not of the message service.

### Q147. How does a safety-net voicemail become a message?

**Design.** IN-10 and 9.1: the safety net may record a voicemail when Voice can't answer, and 8 `messages` stores messages.

**Reading.** **Answered by Q266**: `MessageService.recordVoicemail`, which W1-SAFE's import job calls once per voicemail.

### Q148. What if a second command comes while one is pending?

**Design.** 9.1 and 10.3 queue transferCall and endCall until the agent stops speaking; nothing covers a second one.

**Reading.** transferCall refuses with `conflict` while a transfer or an end is `queued` or `running`. endCall is never refused: while an end is pending it answers `queued` again and writes nothing. Commands run in the order they were written.

### Q149. Which refusal wins when transferCall's target is unknown and a command is under way?

**Design.** calls.ts lists `not_found` and `conflict` without an order.

**Reading.** `not_found`: the input is checked before the call's state, and nothing is written either way. The suite doesn't fix the order; the fake's own test does.

### Q150. How do names match "ignoring case and surrounding spaces" when they aren't plain ASCII?

**Design.** transferCall and findService match names that way. French is a first language (IN-1).

**Reading.** Normalize to NFC, trim, then lower-case with Unicode's default rules (`toLowerCase`, no locale); spaces inside a name must match exactly. The suites test ASCII case and spaces only; the fake's own test covers composed and decomposed accents. FakeAppointmentService resolves findOpenings' and bookAppointment's `service` by the same rule, as findService would (an ID matches with spaces around it too, as FakeKnowledgeService finds it); its own test covers names stored composed and asked for decomposed and the other way round, two names that are one name once normalized (`not_found`), and inner spaces.

### Q151. How is a search result over the 380-token cap trimmed?

**Design.** 7.6: "The result is trimmed to 380 tokens", without saying whether passages are cut or dropped, or what happens when the best one alone is over the cap.

**Reading.** Only a result over the cap is trimmed: passages that fit together come back whole, best first (the suite returns 176 and 203 tokens, 379 in all, unchanged). Over the cap, whole passages are kept best first while they fit, counted by `knowledgeTokens` (Q22). The first passage that doesn't fit is cut after its last whole word that fits, keeping its start with no marker, and nothing follows it. A best match longer than the cap is cut, never dropped, so a question that matched never gets an empty answer. Each passage is counted on its own and the counts summed, as `SearchKnowledgeOutputSchema` sums them, never the joined result. Nothing follows the cut passage, not even a passage that would fit in what is left. The suite checks each step. Of four 100-token passages and a one-word one, three come back whole; the fourth is cut to 78 tokens (one more word would make 381 in all); and the one-word passage is left out, though it would fit in the 2 tokens left. A 176-token passage of short words comes back whole, and a long-word one after it is cut to 204 tokens (one more word would make 382; counted as one text, the two would come to 358). A best match over the cap is cut to 380 tokens, where one more word would make 382. In the fake only: when even the best match's first word is over the cap, it is cut within that word, between code points (2,000 car emoji become 1,520), and a later passage that can't keep one whole word is left out.

### Q152. Do FAQs and services count as "documents" for `warm`?

**Design.** 7.6 "Cold spaces" warms the space "for an organization with documents"; FAQs and services are indexed too, but as `org_facts`.

**Reading.** No, read literally: an organization whose space holds only FAQs and services isn't warmed. `KnowledgeService.warm` states it. The suite warms an organization holding an FAQ and a service but no document, while another organization has a document, and expects nothing warmed.

### Q153. Are opening interval ends inclusive, and what does a closure do to hours past midnight?

**Design.** Q22: `closes` may be `24:00`, and hours past midnight continue in the next day's entry. IN-2 and 10.3: closures override the weekly hours.

**Reading.** Open from `opens` (inclusive) to `closes` (exclusive) by the organization's wall clock: 17:00 closes at 17:00:00, and 24:00 at midnight. A closure closes its whole local days, including the 00:00 entry that continues the evening before; that earlier day's own hours up to 24:00 stay open. The day after `endDate` keeps all its hours, a 00:00 entry that continues the closure's last evening included. `OrgOpeningInterval` and `OrgClosure` state these rules, for getOrgHours' `open_now`, mayCall's window and call setup's hours check alike. The knowledge suite checks them: with Friday 09:00 to 17:00, open at 09:00 and at 16:59:59 and closed at 17:00:00; with Friday 18:00 to 24:00 and Saturday 00:00 to 02:00, a Saturday closure leaves Friday 23:30 open and closes Saturday 01:30, and a Friday closure closes Friday 23:30 and leaves Saturday 01:30 open; and a three-day closure is closed at 10:00 on each of its days and open the day before and the day after. The mayCall suite checks the two midnight rules with the same Friday night hours in St. John's and a callee in Honolulu, where those times fall in the calling window.

The design doesn't say how an interval reads on a day the clocks skip or repeat a time. `OrgOpeningInterval` now states one rule for getOrgHours' `open_now`, mayCall's window and call setup alike: each end of an interval is an instant, a repeated time at its first pass and a skipped time moved later by the gap, and the organization is open for the whole span between them. Both reference implementations apply it through the same function (`referenceOpenAt`), and the knowledge and rules suites run the same cases on a day Sydney's clocks go forward and a day they go back (`CLOCK_CHANGE_OPENING_CASES`), so a getOrgHours answer and the outbound hours check can't differ there. Before the review of 2026-12-05 the knowledge fake compared wall-clock times and no suite tested such a day (review defect 59).

### Q154. In what order does getOrgHours list the weekly hours?

**Design.** `GetOrgHoursOutputSchema` gives one entry per interval, with no order.

**Reading.** Any: the suite compares the intervals as a set. The fake lists Monday first, then by opening time.

## Domain services: call tasks, rules, consent and limits (continued)

### Q155. Which numbers does the number guard refuse beyond N11 and short codes?

**Design.** 11.2 step 2 refuses "N11, 900/976, short codes and international numbers", and needs a number that belongs to a contact of the organization. 976 is also a premium exchange inside ordinary area codes, and the Caribbean and the US territories share +1. AGENTS.md allows no real phone numbers in tests.

**Reading.** The 900 and 976 area codes, and the 976 exchange in every area code, are `restricted_number` (`NUMBER_GUARD.BLOCKED_EXCHANGES`). NANP numbers outside Canada and the US are `not_nanp`: the Caribbean and Atlantic countries, Puerto Rico, the US Virgin Islands, Guam, the Northern Mariana Islands and American Samoa (the reference mayCall). `not_a_contact` answers a contact that is gone (null), isn't the task's, or no longer has the task's number (`MayCall` step 2). A 976 number can't be in the 555-0100 to 555-0199 fictional range, so the suite tests the exchange with numbers in area codes 514 and 212, which the guard refuses before any dialling. Open, for the integrator: whether those test numbers are acceptable. The order test (`not_nanp` before `restricted_number`) uses Jamaica's 876 with exchanges that are never assigned, 911 and 155, instead of a 976 number. The suite tests `not_nanp` in all 27 such area codes (NANPA's list as of December 2026), each with a 555-0101 number.

### Q156. When does the engine account's 60% limit refuse?

**Design.** 11.2 step 6 keeps outbound "below 60% of the voice engine account's limit".

**Reading.** Counting the call about to be placed: `engine_account_cap` once the account's outbound calls plus this one reach 60% of its limit (`OUTBOUND_CAPS.DEPLOYMENT_SHARE_OF_ENGINE_LIMIT_RATIO`). With a limit of 50, 28 calls in progress allow one more, and 29 refuse. The suite tests both.

### Q157. What next time do caps and retries answer?

**Design.** `MayCallResult` carries a next time to try, and 11.2 step 6 lets caps that free up by themselves answer "now plus a short delay the implementation chooses". Nothing says whether a next time must fall inside the calling window.

**Reading.** Every next time is after now, and each rule answers its own time, not moved into the window; the window answers when the dialer tries then (`MayCallResult`). `retry_too_soon`: 4 hours after the last attempt. `outbound_minutes_cap`: `cycleEnd`, or now plus a short delay (60 s in the reference) when `cycleEnd` isn't after now, the cycle not yet rolled over (Q159). The suite tests a cycle end before now and at now (a short delay) and one a second after now (answered as is). Calls at once and trunk pacing: now plus a short delay, 60 s and 1 s in the reference (`REFERENCE_MAY_CALL_SHORT_DELAYS_MS`). `MayCall` step 6 bounds every short delay at more than zero and at most 15 minutes, and the suite checks it. The suite pins only times that already fall inside the window. The reference used to answer the later of `cycleEnd` and now plus 60 s, which disagreed with this entry for a cycle ending within the next 60 s; it now follows it.

### Q158. What does countCall say about a free call?

**Design.** 14.4 makes some calls free: rejected ones, outbound calls nobody answered and calls under 10 s. It counts voice seconds and transfers in separate rows, and `CountedCallUsage.free` names one reason.

**Reading.** When several reasons apply, the fake names the first in that order: rejected, then unanswered, then under 10 s. The suite doesn't pin it, since the call is free either way. Open, for W1-LIM. Connected transfers count even when the call's seconds are free; that too is the fake's, and the suite doesn't pin it.

### Q159. Who rolls the allowance cycle over, and what is a canceled account after its cycle?

**Design.** 14.8: `billing.closeCycle` writes "the next cycle's row" (BL-6). 14.5: a canceled plan keeps going until the cycle ends, "Then free".

**Reading.** Since the review of 2026-12-05, `BillingLimits.rollCycle`, run by a W1-LIM job (Q236), and a canceled account keeps its plan until `paidUntil` (Q235); the rest of this entry is the earlier reading, which still describes how the other methods behave. `billing.closeCycle`, not BillingLimits, whose methods read and count into the cycle row they find, also past its end until the cycle is rolled over (`BillingLimits`). The fake stands in for it, so its callers' tests can run past a cycle's end: it opens the next monthly cycle on the same day of the month, or the month's last day, and puts an organization never seeded on Free. A test can hold an organization's cycle past its end instead, as when closeCycle hasn't run yet (`FakeBillingLimits.holdCycle`). After its cycle a canceled account keeps the state `canceled`, which only the provider's webhooks change, with Free limits, no overage and outbound off (`BillingAccountEffect`). Nothing rolls a cycle over in the suite: the subject reads the cycle a test seeded, also past its end (`BillingLimitsDriver.seedAccount`), so the fake's suite runs hold each seeded cycle. The suite reads counters after a cycle ends only in the test of a reservation refused in that gap (Q126).

### Q160. What does `TaskService.create` check, and in which order?

**Design.** 10.4 `POST /v1/call-tasks` takes a contact, a purpose, a goal, a subject and a window; its example makes a `callback` whose subject is a message. OUT-6 keeps a call to the person's own booking, and 11.1 makes a callback's consent basis "their request, stored as the task's subject". The interface lists the refusals without an order.

**Reading.** An appointment subject is always one of the task contact's own, whatever the purpose; another contact's is `invalid_input` (`CallTaskCreateInput.subject`, `TaskService.create`). A callback's message subject must be one that asked for a callback to the contact's number: the message's `callbackNumber` is the contact's phone and its `callback` is `automatic` or `staff_will_call` (Q18), else `invalid_input`. That request is the callback's consent basis, which mayCall takes in place of a recorded grant (`MayCall` step 4), so another person's message, or one in which no callback was asked for, would otherwise let the task skip the consent check. A callback with no subject or an appointment subject stands on a recorded grant, and the check doesn't apply to it. createCallback doesn't apply it either: takeMessage calls it before the answer sets the message's `callback`, so it checks only that the message exists (`TaskService.createCallback`). The suite seeds a message as `not_requested` unless a test asks for a request, since that is how takeMessage holds it, so every createCallback test pins this. Its create test refuses an `automatic` and a `staff_will_call` request to another number, the contact's own request for a callback to another number, and a message that asked for none. The fake checks in this order, and no suite test combines two refusals: an empty goal or a `notAfter` that isn't after both `notBefore` and now (`invalid_input`); the contact and the subject (`not_found`); the subject's owner (an appointment's contact; for a callback, the message's callback number and request), and a reminder, confirmation or reschedule without an appointment subject (`invalid_input`); then mayCall's standing checks.

### Q161. When does a do-not-call entry start and stop counting?

**Design.** L-2 keeps a number on the do-not-call list for 1 year (3 years until Yuri changed it on 8 December 2026, review item 42), and 11.3 puts "stop calling me" on it however it is recorded. `ConsentService.record` takes a past `at` for an import. 12 purges nightly.

**Reading.** The entry starts when it is added, even for a record with a past `at`, and takes the record's source (`ConsentService.record`). It lasts 1 calendar year (`RETENTION_DEFAULTS.DO_NOT_CALL_YEARS`), the same for every number, Canadian or US (review item 42), counted in UTC by every implementation, never as 365 days (`DoNotCallEntry.expiresAt`; the suite tests a date whose daylight saving differs a year later, across a 29 February). A start on 29 February is left open: the fake answers 1 March, and the suite starts on no leap day. `doNotCall` answers null from `expiresAt` on. Adding the number again restarts its year and takes the new source (`ConsentService.addDoNotCall`). The fake keeps expired rows until its `purgeExpired` control, which stands for the nightly job, runs.

### Q162. How do do-not-call lookups survive an HMAC key rotation?

**Design.** 8 `do_not_call` keeps an HMAC-SHA-256 of the number made "with a secret key", and 20.5 W2-CONS asks for key rotation to be tested. Nothing says how a lookup finds an entry made under an older key.

**Reading.** Entries and scrubs keep their key version, and lookups try every key, newest first. Adding a number again restarts its entry (`ConsentService`); the fake stores it under the current key, which the interface and the suite leave open. The MAC covers the E.164 string only, and rows are kept apart by organization. The suite tests rotation as the optional feature `key-rotation`; the fake rotates with `rotateDoNotCallKey`.

### Q163. Who cancels tasks, and how does a task join a campaign?

**Design.** 10.4 has `POST /v1/call-tasks/{id}/cancel`, and 8 `call_tasks.campaign_id` ties a task to a campaign, which W5-CAMP owns. `CallTaskStatusSchema`'s `cancelled` comes through the API or with the campaign, but `TaskService` has no method to cancel.

**Reading.** Both stay outside the interface for now. The suite covers them as the optional features `cancel` (`cancelTask`, for a held or scheduled task, as the API does) and `campaigns` (`seedCampaign`). The fake accepts any campaign ID and reads no campaign, so only the purpose `selling` makes its tasks selling for mayCall, where `MayCallTask.selling` also covers a selling campaign's tasks. Open: cancelling a campaign's tasks needs a `TaskService` method, by change request when W5-CAMP lands.

## Domain services: appointments and verification (continued)

### Q164. What does findOpenings do with an availability slot that breaks the slot rule?

**Design.** Q22 and `ToolSlotSchema`: a slot starts and ends on its date, contains no clock change, and neither starts nor ends at a time the clocks skip or repeat. The availability rules (8) can produce such slots on the nights the clocks change.

**Reading.** It leaves the slot out, never moves or shortens it, and its ID is unknown (`not_found`) to bookAppointment and changeAppointment (`AppointmentService.findOpenings`). A slot fits when its start and its end each occur exactly once on its date in the organization's time zone, and its length in real time equals its length on the clock; 24:00 is checked as the next day's 00:00. The suite tests both Toronto clock changes of 2026. Only the fake's own tests try to book a slot that was never offered, since a suite gets slot IDs from findOpenings alone.

### Q165. In which order does verifyCaller refuse?

**Design.** 10.3 and `CallerVerification.verify` list `not_allowed`, `not_found` and `invalid_input` without an order, and W1-TOOLS refuses a method the call doesn't accept first.

**Reading.** The method first (`not_allowed`), then the value's form (`invalid_input`), then whom to verify (`not_found`), and no refusal uses an attempt (`CallerVerification.verify`). In the fake, a contact already verified on the call then answers `verified`; only after that do `pin` with no PIN on file (`not_allowed`) and a `text_code` value with no code pending (`invalid_input`) refuse. The suite doesn't test the order.

## Domain services: messages, calls and knowledge (continued)

### Q166. How are transfer target names stored, and which name does a transfer command carry?

**Design.** 8 keeps an agent's transfer targets on `agents`, set through `PATCH /v1/agents/{id}`. `CallTransferTargetSchema` trims a name to 1 to 120 characters and needs an E.164 number; transferCall matches the target by name (Q150).

**Reading.** Names are stored as the schema outputs them, trimmed, and the command carries the stored, trimmed name. A bad target refuses the whole list and changes nothing. The suite's driver receives only valid targets, so the fake's own tests check the refusal.

## Domain services: dialer and contacts

### Q167. What does `DialerProgress.report` do with repeated, late, concurrent and early reports?

**Design.** 10.1 makes every handler idempotent on the provider's event ID, 12 de-duplicates by event ID, and 9.2 never rings a phone twice. An Out-B status callback can reach call setup before the dialer has recorded the leg `place` returned, and one call's status webhooks can be handled at once by different edge copies.

**Reading.** `DialerProgress.report` states these rules. An event ID already reported in the organization changes nothing, whatever the report says, while another organization's event with the same ID is another event. A failure is final. Reports for one leg that arrive at once still only move it forward, so the implementation locks the leg or updates it conditionally. A report for a leg not recorded yet is kept, and applied in the order the reports came when the dialer records the leg; this replaces the dialer builder's reading that such reports are ignored. A `LegRef` names exactly one of the two IDs, and a leg belongs to its call: the same vendor ID under another call names another leg. Reports kept for a leg apply in the order they came, not by `at`. The suite tests an event ID repeated on another leg and on another call of the organization, and the fake keeps event IDs per organization. The dialer writes the call before it places a leg (`DialTask.callId`), so the suite keeps reports only for a call that already has a leg; it doesn't test a report for a call with no row. How call setup knows the call of a status that arrives that early is Q174.

### Q168. What does `ContactService.findOrCreate` accept as a name, and as a number?

**Design.** `src/domains/contacts.ts`: findOrCreate "refuses nothing", and a name said on a call fills an empty name only (Q24). The input number is typed E.164 but not validated. 8 `contacts.blocked_at` blocks a contact.

**Reading.** A blank name (empty or spaces only) counts as none: it is never stored and fills nothing (`ContactService.findOrCreate`; the suite tests it). In the fake only, a number that isn't E.164 is a caller's bug and throws a `TypeError` (Q24), while `get` and `findByNumber` answer null. Whether a name fills the empty name of a blocked contact is left open in the suite; the fake fills it.

## Tool dispatcher

### Q169. What does the dispatcher check before it opens a transaction?

**Design.** The dispatcher's header orders the steps: the direction, the input, then the transaction and the facts. With client delegation the runner passes whatever name the model gave (4.3), and `ToolDispatcher.call` never rejects.

**Reading.** A name that is no tool is `not_allowed` with `TOOL_GATE_MESSAGES.notOffered`, as is a tool the direction doesn't offer: only `TOOLS`' own keys are tools, so names such as `toString`, `__proto__` and `TakeMessage` are not. Invalid input is `invalid_input`, worded exactly as `invalidToolInput` words it, so `/mcp`, `/tools/{name}` and client delegation answer alike, and it comes before any gate. Neither step reads a fact or opens a transaction. Input that isn't a JSON object, `undefined` included, is `invalid_input`: the dispatcher never turns a missing input into `{}`, so a route or the runner whose client sent no arguments (MCP's `arguments` is optional) passes `{}` (`ToolDispatcher.call`). The service gets the input as the schema parsed it, its text trimmed. The header of `src/domains/tool-dispatcher.ts` states this, and the suite tests it.

### Q170. Which facts does the dispatcher read, and what if a read fails?

**Design.** The header's step 3 reads "what the gates need: the call's verification state and, outbound, its task". `ToolGateFacts.task` is null inbound "or when it can't be read".

**Reading.** "Can't be read" means `TaskService.get` answered null, so the tools that need the task refuse. A read that throws is a failure: `unavailable`, rolled back and logged, whatever it threw, a `DomainError` included (both reads refuse nothing, so a refusal from one is a bug), and the tool's service doesn't run (the header). A dispatcher may read lazily: the suite doesn't require facts a tool's gates don't use, but requires that facts come from `ctx.callId` and `ctx.taskId`, in the call's one transaction, and that an inbound call reads no task. The fake reads the verification state for every tool, and the task outbound only.

### Q171. When does the dispatcher commit, and what does it log?

**Design.** The header's step 6 parses the output, then commits, and "any failure after step 3 rolls the transaction back". Q25: every failure that reaches the model as `unavailable` with the fixed message is logged with its detail.

**Reading.** It commits exactly when the answer is the output: a gate's refusal rolls back too, and a commit that fails is answered `unavailable` with `TOOL_UNAVAILABLE_MESSAGE`, whatever it threw, a `DomainError` included, never with the output, and is logged (the header; the suite's `transactions` and `log` features). Logging an answer the model can act on (a tool not offered, input that fails its schema, a gate's refusal, a `DomainError` the service throws) is the implementation's choice, and the suite tests none of them. A `DomainError` thrown by a read of the facts or by the commit is `unavailable`, rolled back and logged on every call, like any other failure, and the suite tests it (features `transactions` and `log`). A transaction that can't open is `unavailable` and logged too, which only the fake's own tests check: no driver method makes the open fail. The fake logs every exception it catches but a gate's refusal, the service's `DomainError`s included, and never a tool not offered or invalid input. The contracts have no logger interface, so W1-TOOLS picks its own.

## Telephony vendors: voice engine, carrier and outbound route

### Q172. How does `registerOutboundNumber` treat numbers, repeats and names?

**Design.** `Carrier.registerOutboundNumber` registers "a number the account holds", and a carrier with no equivalent yet answers `unsupported` (Q12). 11.3 and 12 "Outbound spam labelling" register the numbers shown as outbound caller ID, which W2-CID does. Nothing covers other numbers, repeats, the name's limits or a released number.

**Reading.**

- A number the bound account doesn't hold, another account's or nobody's, is a `VendorError` `not_found` or `invalid_request` (the suite accepts either; the fake answers `not_found`), and nothing is registered.
- `unsupported` describes the carrier, not a number: such a carrier lists `outbound-registration` in the suite's skip. The fake models it with `outboundRegistration: false`, which makes no request.
- Asking again answers the vendor's current state, with no error and no duplicate: `pending` while the vendor reviews the registration, `registered` once it approves it.
- The suite uses a short ASCII name, and the fake refuses only a blank one (`invalid_request`). Whether an adapter cuts or refuses a name over the carrier's CNAM limit is left to W2-CID and the adapters, after phase 0.
- In the fake, releasing a number drops its registration. The design doesn't say, so the suite doesn't test it.

## Supporting vendors and greetings

### Q173. What does a key rotation mean to the key wrapper?

**Design.** 7.5 wraps each credential's data key with KMS, and `WrappedKey.keyId` keeps "the KMS key that wrapped it, so a rotated key can still unwrap old rows". Nothing says whether a rotation gives the key a new ID.

**Reading.** After a rotation, new wraps name the key the driver's `rotateKey` returns, and keys wrapped before still unwrap. The ID need not change, so KMS's automatic rotation under the same ID passes too. The suite tests this as the optional feature `rotation`.

## Domain services: dialer and contacts (continued)

### Q174. How does call setup report an Out-B status that arrives before `place` answers?

**Design.** 10.1 sends a carrier's call-status webhooks to `/hooks/{carrier}/{routeToken}/call-status`, where the token names the credential, not the call, and a default credential serves every organization. 9.2: an Out-B leg's status can arrive before `place` has answered with the carrier's call ID. `DialerProgress.report` needs the call (`LegProgressReport.callId`) and runs in the organization's transaction.

**Reading.** The dialer adds the Voice call's ID to `DialAndBridgeInput.statusUrl` as the `call` query parameter. The carrier sends the URL back with every status, and the adapter keeps its query (the carrier suite requires it, and allows the adapter's own query next to it). Call setup (W1-SETUP) finds the call, and so its organization, from the call row the dialer wrote before placing, as for the bridge (Q12), and reports in that organization's transaction, only when the status's credential is the one the dialer placed that call's legs with. A carrier that doesn't sign the URL carries the call ID in its own per-call state instead (Telnyx's `client_state`). Open, for W2-DIAL and W1-SETUP, with W3-TX for Telnyx: confirm the parameter and the credential check.

## The contracts package

### Q175. How does DevResponse Kit get `spec/kit-token.json`?

**Design.** 20.1 row 9 makes the kit token spec the contract between the two repositories, and the W1-KIT card is done when the kit's tokens match it. W1-KIT works in `devresponse/devresponsekit`, under that repository's rules, and `@devresponse/voice-contracts` is a private workspace package the kit can't import.

**Reading.** The kit keeps a copy of `spec/kit-token.json`, with the Voice commit and the spec's `version` it came from, and its tests check its tokens against that copy. A change request that changes the spec names W1-KIT as affected, and the kit takes the new copy in its own pull request. Where the copy lives in the kit is W1-KIT's choice. Open, for the integrator and W1-KIT.

### Q176. Which types get a Zod schema?

**Design.** 20.1 row 3 asks for IncomingCall, SessionPlan, AnswerResult, LiveSession, DialTask, Credential, TextRequest, Mail, RatedLine and BillingEvent to be written "as TypeScript plus Zod". The F3 card in 20.5 asks for every type the interfaces use, with Zod for the 14 tools and the event payloads.

**Reading.** Zod only for data that crosses a process or HTTP boundary or is stored as JSON (README rule 2). Of the ten, only BillingEvent does (`BillingEventSchema`: the provider's webhook). The others stay TypeScript only: LiveSession is behaviour; IncomingCall, DialTask and Credential carry `Secret`s; SessionPlan carries the bearer call token, and a schema would invite putting it in job payloads; AnswerResult, TextRequest and Mail are in-process arguments and results; RatedLine is a `billing_ledger` row. A package that needs to queue or store one asks for a schema by an additive change request (20.3.3).

## Domain services: uploads

### Q177. Do POST /v1/uploads, POST /v1/uploads/{id}/complete and the 24-hour cleanup belong in the UploadService interface?

**Design.** 20.2 and 20.5 give `uploads/` to W1-UPL, which serves both routes and runs the cleanup (10.4 "Uploads"; 10.9 steps 1-4). 20.1 row 7 asks for the interfaces other domains call. Other domains only take an upload by `upload_id` (10.9 step 5: W1-KNOW's POST /v1/knowledge/documents, W1-API's PATCH /v1/agents/{id}; 10.4 "Agents" also lets POST /v1/agents set a greeting recording by `upload_id`) and compare stored objects with `uploads` (7.7 "Orphans").

**Reading.** No. The interface holds only what other domains call: get, attach, release and liveKeys, plus the key helpers uploadStagingKey, uploadFolder and uploadFinalKey. The routes and the cleanup stay inside W1-UPL. The domain file's header states the order the cleanup must follow, because attach depends on it (Q179). The suite's driver seeds uploads as the routes leave them (pending, ready or rejected), made now or at an earlier createdAt (Q189). The fake's seedUpload can also seed attached uploads for other packages' tests.

### Q178. What happens to an attached upload's row and objects when its document is deleted, or its agent is deleted or re-recorded?

**Design.** 7.7 "Deletion": step 1's transaction sets the document to `deleting` and writes the `deletions` row (never the file name). Step 4 deletes the document's file prefix (the original, the extracted text and the OCR output) in R2 and S3 "whatever the upload record says". Step 5 clears the content columns, leaving a tombstone with IDs only. A deletion can end `failed`. 7.6 "Drift" deletes "objects that no document or upload owns". 8 gives `kb_docs` a file prefix without saying what it is. Nothing says what becomes of the `uploads` row.

**Reading.** Whoever lets the upload go calls release(tx, id, kind) in its own transaction, and the row is deleted there:
- W1-KNOW, in deletion step 1's transaction. The row and its file name go at that commit, before step 4, so a deletion that ends `failed` leaves no file name behind. Until step 4, the `kb_docs` file prefix keeps the files from the drift job.
- W1-API, in the transaction that deletes an agent, or replaces or removes its greeting.

release never deletes an object, even when the caller's transaction commits: a transaction that rolls back can't bring a deleted object back, and the objects go with deletion step 4 or the drift job. Rows always go before objects. Where its driver can read the object store and the stored rows (features storage and stored-rows, Q189), the suite tests both halves: the objects stay, and the row with its file name goes at the commit and stays on a rollback.
- A document's file prefix is its upload's folder, `orgs/{org}/files/{upload}/`. W1-KNOW sets the prefix with uploadFolder, so step 4 deletes the original together with the extracted text and the OCR output.
- A greeting's folder goes with the next drift run.

release answers false and changes nothing when there is nothing to release, so a deletion step can run twice. Keeping the row would keep the file name after the purge and keep the folder live forever.

### Q179. In what order does the 24-hour cleanup delete an expired upload, when an attach may be in progress?

**Design.** 10.9: uploads "finished but never attached, are deleted after 24 hours". 10.9 step 5: attaching and queueing the work happen in one transaction. Nothing orders the cleanup against an attach that is still in progress.

**Reading.** Rows go before objects.
1. The cleanup takes an upload whose expiresAt has come only by deleting its row under a condition that excludes attached uploads. For example: `DELETE FROM uploads WHERE id = $1 AND status <> 'attached' AND expires_at <= now() RETURNING staging_key, final_key`. That waits for an attach in progress and skips the upload when the attach commits.
2. It commits that delete.
3. Only then does it delete the objects of the rows it deleted.

So an attach that commits always keeps its row and its file. An attach that comes after the delete gets not_found. An object whose delete fails is left as an orphan: a final key for the drift job, which lists the organization's file prefix, and a staging key for the R2 lifecycle rule on the staging prefix (10.9; Q182).

This is stated in the header of src/domains/uploads.ts. No suite tests it, because the cleanup is outside the interface, so W1-UPL's own cleanup test (16 "Uploads") must cover it. For W1-UPL to confirm.

### Q180. Can a ready upload be attached after its 24 hours are up but before the cleanup has deleted it?

**Design.** 10.9 and 12: uploads "finished but never attached, are deleted after 24 hours". 8 has `uploads.expires_at`. Nothing says what attach does between expiry and the cleanup's run.

**Reading.** No. From its expiresAt on, attach refuses the upload with conflict, whether or not the cleanup has run, so a document or agent never takes a file the cleanup may be deleting. The user uploads the file again.
- get still answers the upload until the cleanup deletes it.
- liveKeys keeps its folder until then, because an attach that started before expiry may still commit.

Attaching leaves expiresAt as it was. An attached upload never expires: get answers it, its folder stays live, and release takes it however late.

### Q181. From when are the 24 hours counted, and must /complete refuse an expired upload?

**Design.** 10.9 says unfinished and unattached uploads are deleted after 24 hours. 8 gives `uploads` one `expires_at`, and "timestamps" on every organization table. 10.9 step 4 doesn't mention expiry.

**Reading.** expiresAt = createdAt + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS, fixed when POST /v1/uploads makes the row. Neither /complete nor attach moves it.

Whether /complete refuses a pending upload past its expiresAt is W1-UPL's choice. Nothing in this contract depends on it: attach refuses such an upload anyway, and liveKeys keeps its staging key until the cleanup deletes the row. Refusing it (conflict, "upload the file again") would tell the user at once. For W1-UPL.

### Q182. What does liveKeys answer, and what does an upload own?

**Design.** 7.7 "Orphans": the daily drift job lists each organization's file prefix in both stores, compares it with `kb_docs` and `uploads`, and deletes objects older than the longest processing time plus the staging window. 7.6 "Drift": "objects that no document or upload owns". 10.9 steps 2 and 4 give the staging key `staging/{org}/{upload}` and the final key `orgs/{org}/files/{upload}/original`, and delete the staging object at /complete. BlobStore.list and deletePrefix match raw string prefixes. Nothing says where converted greeting clips are stored.

**Reading.** liveKeys answers UploadLiveKeys = { stagingKeys, folders }:
- stagingKeys: the staging key of each pending upload, matched exactly.
- folders: the folder of each ready or attached upload (uploadFolder, `orgs/{org}/files/{upload}/`), matched as a prefix.

Each entry stays until the upload's row is deleted, by release or by the cleanup (rows first). Expiry alone changes nothing, because work begun before expiresAt may still commit: a /complete copying the file, or an attach. It never answers anything of a rejected upload, nor a finished upload's staging key. Each entry appears once, in no set order.

Folders, not final keys: an upload owns its folder, and W1-API may keep a greeting's converted clips there; otherwise the drift job would delete the clips agents play. The trailing '/' keeps `upl_1/` from covering `upl_10/`.

Staging keys lie outside the file prefix the drift job lists. They guard only a sweep of the staging prefix, where the cleanup and the R2 lifecycle rule take what is left.

Open, for W1-API and W1-KNOW: where converted clips are stored.

### Q183. Where is the upload's file name kept, and how is it protected?

**Design.** POST /v1/uploads takes the file name (10.4 "Uploads"; 10.9 step 1), but 8's `uploads` lists no file name column. 7.7 "Thin payloads", "Deletion" and the retention table: never a file name in events, webhooks, jobs, audit or deletion records.

**Reading.** UploadRecord.fileName keeps it, so W1-KNOW can give a document its first title and W1-API can show a greeting's name. W1-UPL adds a file_name column to the table it owns (AGENTS.md rule 5).

The file name is the user's own words. It never goes in an event, a log line, an object key, a problem+json message or a deletion record. The fake's refusal messages never contain it, and the suite checks that. release deletes the row (for a document, in deletion step 1's transaction), so the name goes at that commit. The suite's stored-rows test checks this with no other upload in the organization. After a release that rolls back, the stored rows hold the upload's ID and file name. Once a release commits, they hold neither (Q189). Another upload of a file with the same name keeps its own row, and its own copy of the name.

### Q184. Which type and size does the record carry?

**Design.** 8 `uploads` lists the declared and checked type and the size. 10.9 step 4 checks the real size and the first bytes, and files are served with the checked type. The parser takes ExtractableType and GreetingType.

**Reading.** checkedType is the parser's short type for the kind (UploadFileTypes):
- pdf, docx, txt or md for a knowledge_document;
- wav or mp3 for a greeting.

A caller passes it unchanged to DocumentExtractor.extract or GreetingConverter.convert, and W1-UPL maps it to and from content types.

size is the real size /complete read, from 1 byte up to the kind's limit. finalKey, checkedType and size are set together, only on ready and attached uploads. The declared type and declared size belong to W1-UPL and aren't exposed.

### Q185. In what order does attach refuse, and with which codes?

**Design.** The design names no refusals for taking an upload. 10.4 "Knowledge" and "Agents" take a knowledge_document upload and a greeting upload respectively.

**Reading.** attach checks in this order:
1. not_found: unknown, another organization's, released, or deleted by the cleanup. Another organization's upload looks exactly like an unknown one, so nothing leaks between organizations.
2. invalid_input: an upload of the other kind, whatever its status, so a caller that passes the wrong kind always learns that first.
3. conflict: pending, rejected, already attached, or ready with its expiresAt come.

A refusal changes nothing, even when the caller's transaction commits. It also leaves that transaction usable (no failed statement aborts it), so the caller can go on in it and commit it. After every refusal the suite reads the upload again in the same transaction, expecting what it read before the attach, and then commits. A read or a commit that fails fails the test. So a transaction that a failed statement aborted shows up even where its COMMIT quietly rolls back, as PostgreSQL's does: PostgreSQL answers COMMIT with ROLLBACK, and node-postgres, which pg-boss uses, reports no error. Messages say what to do next (a pending upload is completed and then attached; otherwise the user uploads the file again) and never contain the file name. release refuses nothing: it answers false where attach answers not_found or invalid_input, and for an upload that isn't attached (pending, rejected, or ready, expired or not). An attached upload of the kind given, which attach refuses as already attached, is the one release gives up, and it answers true.

### Q186. What does W1-API do when PATCH /v1/agents/{id} sends the agent's current greeting upload again?

**Design.** 10.4 "Agents": greeting "(text, or a recording by upload_id)". attach refuses an upload that is already attached with conflict, and can't tell "attached to this agent" from "attached elsewhere". A settings form usually re-sends unchanged fields.

**Reading.** W1-API doesn't call attach for it. It compares the request's upload_id with the agent's current greeting, and calls attach only when they differ. In that same transaction it releases the upload it replaces. Saving an agent unchanged then changes nothing, instead of answering 409. attach's JSDoc states that a caller attaches only an upload it doesn't hold yet. For W1-API.

### Q187. What do the key helpers accept as an organization or upload ID?

**Design.** 12: "Every key includes the organization's ID". 10.9 names the two key formats. common.ts: IDs are opaque strings of 1 to 128 characters (IdSchema). Kit organization IDs are UUIDs (devresponsekit `app_organizations.id uuid`), and Voice's own IDs are prefixed (10.4 "Format": `con_`, `msg_`…).

**Reading.** uploadStagingKey, uploadFolder and uploadFinalKey accept an ID of 1 to 128 letters, digits, '_' or '-'. They throw a TypeError for anything else:
- empty, or over 128 characters;
- '/' or '\', which URL parsers read as '/';
- a '.' or '..' segment, or a '%' escape such as %2e%2e, which URL parsers remove as a dot segment;
- whitespace or non-ASCII.

Any of those could name a key under another prefix once the key is in a URL. On Bun and Node 24, `new URL('https://b/orgs/../files/upl_1/original').pathname` is `/files/upl_1/original`.

The fake's seedUpload throws the same. For F2: Voice's ID generator stays within this alphabet.

### Q188. What counts as a caller's bug rather than a refusal?

**Design.** Q24: a caller's bug throws, and fakes throw a TypeError, never a DomainError.

**Reading.** A kind outside UPLOAD_KINDS, or a transaction without an organization, makes every method of the fake throw a TypeError. No input names an organization, so none can disagree with the transaction. The suite passes only valid kinds.

### Q189. How does the suite move time, and which optional features does it have?

**Design.** README "Optional features"; the 24-hour expiry (10.9); 7.7 "Deletion".

**Reading.** Three optional features, each with its driver method, which 6 of the suite's 27 tests need:
- `clock` (setNow), 4 tests:
  - the creation stamp and the 24-hour expiry;
  - attach refused from expiresAt, to the millisecond, for both kinds;
  - the live keys unchanged at expiresAt−1, at expiresAt and 7 days later, for both kinds;
  - an attached upload never expiring.
- `stored-rows` (uploadRows: the organization's uploads rows as stored, file name included), 1 test: release deletes the row, and the file name with it, at its caller's commit, and a rollback brings both back (Q178, Q183).
- `storage` (storedKeys: the keys the subject's object store holds under a prefix), 1 test: release never deletes an object, even when its transaction commits (Q178).

An implementation that leaves time to the database's clock lists 'clock' in skip. The expiry refusal itself is also tested without the clock. A seed may give createdAt (never after now; default now by the subject's clock), and one test reads the subject's now from a fresh upload's createdAt. Ready uploads of both kinds made UNATTACHED_EXPIRY_MS plus an hour before it are refused with conflict (invalid_input for the other kind), get answers them unchanged, and the live keys keep their folders. Ones made UNATTACHED_EXPIRY_MS minus an hour before it attach. Only attach reads the clock. Without a clock, FakeUploadService stands still at 2026-01-01T00:00:00Z, as the other fakes do.

### Q190. How do attach and release behave in transactions and under concurrency?

**Design.** 10.9 step 5: attaching and queueing the work happen in one transaction. TransactionDriver and README "Contract suites": calls made at once run at once, and a test of calls made at once first calls expectConcurrentTransactions.

**Reading.** attach and release run in the caller's transaction and roll back with it: a rolled-back attach leaves the upload ready, and a rolled-back release leaves it attached.
- Of two attaches at once, exactly one succeeds and the other gets conflict.
- Of two releases at once, exactly one answers true.
- The implementation locks the row or updates it conditionally.

Both tests of calls at once first check that the driver runs transactions at once, so a driver that queues them fails instead of letting a service without a lock pass. The suite's driver must roll back when the work throws.

FakeUploadService has no row locks. Its rollback throws, changing nothing, when another transaction has changed one of its uploads since, a state no database reaches.

### Q191. Is there a foreign key from kb_docs.upload_id, or from an agent's greeting, to uploads?

**Design.** 8 gives `kb_docs` an upload_id, and its tombstone keeps IDs only after a purge. `uploads` is W1-UPL's table, `kb_docs` W1-KNOW's and agents W1-API's. AGENTS.md rule 5 requires a change request to change another package's table.

**Reading.** No foreign key at all.
- release deletes the uploads row while the document (from deletion step 1 to its tombstone) or the agent may still hold the ID, so a restricting foreign key would make release fail.
- ON DELETE SET NULL would null the upload_id that the tombstone keeps.

The ID is kept as a plain value. For W1-KNOW, W1-API and W1-UPL to confirm.

### Q192. Who deletes an organization's uploads rows in the organization purge?

**Design.** 7.7 "Organization purge": when a deleted organization's retention ends (6.4), "the same machinery" drops its index spaces, deletes its prefixes in a loop, "deletes its rows in batches" and issues a deletion certificate with each store's counts. uploads rows hold file names, and attached ones never expire. W1-API owns the retention purge job (20.5). The design doesn't say how the purge reaches each package's tables (AGENTS.md rules 1 and 5).

**Reading.** The mechanism that deletes every other organization table's rows in batches also deletes `uploads` rows, and counts them for the certificate. No domain interface carries a purge method: ContactService, MessageService, KnowledgeService and the rest hold names and content too. So UploadService gets none either, rather than guessing at that mechanism for one table.

Open, for the integrator: who owns the organization purge, and how it deletes each package's rows. If it goes through each domain, UploadService gets a `purge(tx)` (every status, answering the count) by change request.

## Domain services: call tasks (continued)

### Q193. What happens to a task the dialer finds paused, suspended or without the current terms?

**Design.** 14.5: a `past_due` account's outbound is "Paused at once", and "Paid: back to `active`". 10.4: `POST /v1/ops/orgs/{id}/suspend|resume`. L-5: each organization accepts the outbound terms (`orgs.outbound_terms_version`). mayCall answers its feature reasons with no next time (`MayCallResult`), and so does the minute reservation for `org_suspended` and `outbound_paused` (`OutboundReservation`), while `finishAttempt` ends a skipped task without one as `not_callable` (Q112). Nothing says what becomes of the tasks that come due meanwhile.

**Reading.** `outbound_paused`, `org_suspended` and `terms_not_accepted` wait, because each has a way back: the invoice is paid, the operator resumes the organization, or it accepts the current terms. For them the dialer finishes the attempt as `skipped` with the time it will check again, which it chooses as it does after failed routes (Q115), never null, so the task stays `scheduled` (`CallTaskAttemptResult.nextAttemptAt`, `TaskService.finishAttempt`); a `notAfter` still expires it. Ending them would lose every task due during a pause, callbacks the agent promised as `automatic` included, and a new terms version would end every due task of every organization. Every other feature reason (`outbound_disabled`, `outbound_not_in_plan`, `purpose_not_in_plan`) still ends the task as `not_callable`, as a block or consent reason does: a callback has no `notAfter` (Q111), so an organization that stays on Free or loses a purpose would otherwise have its tasks checked again forever. A new task is still refused for any of the three (Q113), and a callback asked for meanwhile is held for staff (Q18). FakeTaskService throws a TypeError when one of the three comes with no next time (Q24). The suite tests that each of the three waits when given a next time, that a `notAfter` before that time still expires it, and that the other three feature reasons end the task. For Yuri to confirm (Open items): if these tasks should end instead, `TaskService.finishAttempt` says so and the suite's test changes.

## Vendor interfaces (continued)

### Q194. Is an exhausted account that a vendor reports with another status `quota`?

**Design.** 7.3 names the meaning only: "one organization's exhausted quota or suspended project". Q6 gave two forms, a 402 or a 429 whose body names the quota. Anthropic, a `TextModel` adapter (Q17), answers an exhausted credit balance with a 400 `invalid_request_error`, which `failureKindForStatus` reads as `invalid_request`: our own mistake, never counted.

**Reading.** The meaning decides, and Q6's forms are examples. An adapter reads the vendor's error body and reports `quota` whatever the status, so an exhausted account opens its breaker (an organization's at once, Q6) instead of failing every call as our mistake. `VendorFailureKind` and `failureKindForStatus` say so. The suites' drivers plan `quota` as their vendor really sends it, so an adapter that misses it fails. A payment provider's declined card is not `quota`; our account with the provider, unpaid or suspended, is, so the billing provider suite plans it too.

## Vendor interfaces: readings from the review of 2026-12-05

### Q195. Do failed probes alone open a breaker when there is no traffic?

**Design.** 7.3: at least 50% vendor-side failures over at least 10 attempts within 60 s open the breaker, and "a failed synthetic probe call (13.4) counts as an attempt, so an outage is caught at night with no traffic". 13.4: one API check a minute for each vendor, and one test call every 5 minutes on the live path.

**Reading.** Decided by Yuri on 8 December 2026 (review item 63): a second trigger. Three failed probes in a row on the platform's own account open its breaker (`BREAKER_RULE.FAILED_PROBES_IN_A_ROW`), with or without traffic. A passing probe starts the count again, and traffic and failures that never count toward a breaker (`countsTowardBreaker`) neither add to it nor reset it. An organization's own account is never opened this way: its owners fix it, and its traffic still opens it by the volume rule. That rule of 7.3 stays beside the new one, and a failed probe still counts as an attempt beside the traffic of the same window. `FakeHealthRecorder` applies both, and the failover suite checks them at the 13.4 rhythm, on a clock that moves: three failed API checks a minute apart open the breaker, the count restarts after a passing probe, nine failed requests and one failed probe within a window open it too, and an organization account's breaker stays closed. The operator is still paged after two failed probes in a row (`SYNTHETIC_PROBES.FAILURES_IN_A_ROW_TO_PAGE`), one probe before the switch. Design 7.3 carries the trigger.

### Q196. What is a plan's call limit?

**Design.** IN-6, 6.3 and 9.3 end a call "at the plan's call limit", but 14.3 gives plans no such column and no number. Every call start needs one (`SessionPlan.maxDurationSeconds`), and the call token's expiry is computed from it (`callTokenExpiresAt`).

**Reading.** Decided by Yuri on 8 December 2026 (review item 47): 30 minutes on every plan, stored with the plan, so a plan the operator sets by hand can differ. The catalog's plans carry `call_limit_seconds` (`CatalogPlanSchema`; 1,800 in the draft catalog), null on a managed plan, whose limit lives on each account with its allowances. `BillingAccountEffect.callLimitSeconds` gives the limit that applies now: the paid plan's, the Free plan's under Free limits, or the operator's on a managed account, and `PLAN_CALL_LIMIT_SECONDS` (1,800 seconds) wherever none was set. Call setup and the dialer pass that one value as `SessionPlan.maxDurationSeconds` and to `callTokenExpiresAt`, so the engine's limit and the call token's expiry can't disagree. At the limit the agent hangs up after a warning, as the runner does when nothing is left (14.5). The billing limits suite tests the plan's own limit, the operator's, the default and the Free plan's under Free limits; the catalog test refuses a managed plan with a limit and a plan without one. This settles Q65's sentence that a plan's call limit is plan data. Design IN-6 and 14.3 carry the limit. A host that can't keep an old copy running for a whole call during a deploy (9.3) may force a lower number; that comes back to Yuri.

### Q197. Which dependencies never switch automatically, and where may a search index switch go?

**Design.** 7.1's "Automatic?" column says "Operator" for payments, and for the search index "Back to Postgres: yes. To an external index: operator". 14.2: Stripe needs our own tax registrations before it takes checkouts. Q1 made only `carrier.numbers` manual.

**Reading.** `MANUAL_ONLY_DEPENDENCIES` now holds `payments` beside `carrier.numbers`, so `BindingSchema` refuses a payments binding in `auto` mode, and `fakeBinding` and the suites default it to `manual`. `search.index` may be bound `auto`, but `AUTO_SWITCH_TARGETS` lets an automatic switch move it only to `postgres`: a failing external index hands searches back to Postgres by itself, and a breaker that opens on Postgres moves nothing, because an external index needs a backfill first. `autoSwitchAllowed(dependency, to)` answers both rules, `FakeHealthRecorder` applies it, and the failover suite tests each: no automatic move of `payments`, none from Postgres to `turbopuffer`, and the move back to Postgres. DNS, monitoring, the host and the runtime are operator-only in 7.1 too, but they are not bindings.

**See also.** Q246: the automatic switch reaches Postgres wherever it stands in the binding's order (`autoSwitchCandidates`).

### Q198. How does a call's plan carry the rule that the vendor keeps no copy of the conversation?

**Design.** 10.2: on GPT-Live "`store` is `false`", so OpenAI keeps no copy of the conversation. 12 and 18 make it a privacy default. 19 has phase 0 check that the recording download and the sideband still work with it, and 20.1 row 10 leaves the alternative behind a flag.

**Reading.** `SessionPlan.vendorStoresConversation`, a required boolean, with `VENDOR_STORES_CONVERSATION_DEFAULT` set to false. Call setup and the dialer pass the default on every call. The flag of 20.1 row 10 is whatever makes them pass `true`: a deployment setting of W1-SETUP that only phase 0's finding turns on. Every engine passes the value to its vendor: the driver's `receivedPlan` reports it as `store`, and the engine suite checks false by default and that the plan's value is the one sent. The design states the default for GPT-Live only. Reading it for every engine is the stricter reading, because a call that fails over to Ultravox or ElevenLabs is the same conversation. What those vendors offer is not known yet: it joins the list in Q200.

### Q199. Which account and carrier may send a text or show a caller ID from a number?

**Design.** 7.1: "New numbers, outbound routes and SMS use the fallback. Existing numbers stay with their carrier". 13.1: "Outbound and SMS move to Telnyx; Twilio numbers wait for Twilio". 7.5: an organization whose own credential fails uses the operator's default. 11.3 and 12: caller ID only from numbers held at the dialing carrier. Verification codes are texted from the organization's own number (`CallerVerification`). Q103 let the carrier fake accept any sender.

**Reading.** A carrier sends a text only from a number the sending account holds, and dials only with a caller ID the account holds or has verified. `Carrier.sendText` and `Carrier.dialAndBridge` say so and throw a `VendorError` `invalid_request` otherwise, `FakeCarrier` refuses such a sender (replacing Q103's shortcut), and the carrier suite tests both, with the default account trying an organization's number and the other way round. The suite's own texts and dials now come from a number each account bought. Tests that need a sender quickly use the fake's `holdNumber` control. Code that texts from an organization's number binds the carrier that holds the number, with the credential of the account that holds it (`adapter('carrier', id, { credential })`), not the active adapter of the `carrier` binding and not whatever `credentialFor` answers.

Both points the design left open are decided (Yuri, 8 December 2026). A text always goes out through the carrier and the account that hold its number, and while that carrier is down it waits and is tried again; it never moves to the other carrier (review item 65). An organization whose number was bought at Telnyx texts through Telnyx, and W3-TX texts only from numbers Telnyx holds. An organization on its own carrier account waits for that account (review item 64; Q202). Meanwhile a caller who can't get a texted code uses the keypad PIN or leaves a message (`CallerVerification`, `unavailable`). Design 7.1 and 13.1 say texts from an existing number wait for its carrier. A shared sender number for codes (review item 25) is still open. An engine-dialled call through the operator's trunk is not covered by this check: `OutboundRoute` takes its termination from the carrier credential's account, which W2-DIAL and W2-CID must match to the caller ID (Open items).

### Q200. What does the engine contract require that has not been checked for Ultravox and ElevenLabs?

**Design.** 3 (principle 3) and 17 have phase 0 smoke-test every fallback vendor before the interfaces are frozen. 20.5 opens those accounts "before Wave 3". 10.2 lists for ElevenLabs only agent and webhook setup, the outbound SIP call and conversation data. 19's row for the fallback engines covers none of the points below.

**Reading.** The interfaces were frozen before any fallback engine was tried. The engine suite requires these of every engine, and only GPT-Live is known to do them: a signed time on every webhook (`VerifiedHook.signedAt`, stated as fact in Q2 and Q99), an instruction during a call (`LiveSession.instruct`), `hangUp`, `transfer`, `recording`, and passing on `vendorStoresConversation` (Q198) and the inbound notice before the greeting (Q201). Q2 and Q99 are corrected by this entry: for Ultravox and ElevenLabs these are assumptions. `VoiceEngine` and `verifyWebhook` now say so. The suite is not loosened, which is the conservative reading: an engine that can't do one of them needs a change request to the interface, the suite and the fake before W3-UV or W3-EL starts, with the packages it affects (W1-RUN, W1-SETUP). The smoke tests of review item 2 are where this is found out. Until they run, no fallback engine adapter should start early.

### Q201. Who makes sure every inbound caller is told it is an AI and that the call is recorded, and what does a recorded greeting need?

**Design.** IN-1: the agent "greets them, says it's an AI and that the call is recorded". 10.4 lets an organization set its greeting as "text, or a recording by `upload_id`". 9.1: a recorded greeting is played with a fixture on GPT-Live, and on Ultravox and ElevenLabs the first message is set in the plan. 9.2 fixes the outbound opening, which says both statements.

**Reading.** The platform says it, before the organization's own greeting, as Yuri decided on 8 December 2026 (review item 22). `GreetingPlan.notice` carries the fixed sentence on every inbound call, built by `inboundNotice(organizationName, language)` from `INBOUND_NOTICE_TEMPLATES`: "Hello, this is the automated assistant for {organization}. This call is recorded." in English, and "Bonjour, ici l'assistant automatisé de {organization}. Cet appel est enregistré." for French. Another language gets the English sentence, and a language tag's letter case doesn't matter (`FR` is French). It is null only on outbound calls, whose opening already says both. `checkSessionPlan` refuses an inbound plan without it, and one whose notice is not a template's exact wording around a name (`isInboundNotice`), so call setup can't pass a sentence of its own; every engine calls it in `answer` and `placeCall` before any vendor request, and the engine suite checks that the notice reaches the engine before the greeting, with a text greeting and with a recorded one, and that a plan without it is refused with a TypeError. How GPT-Live delivers the sentence, spoken or as a rendered clip, is W1-OA's and W1-SETUP's, since GPT-Live does not always follow a spoken greeting command (Appendix B).

`GreetingPlan.text` is never empty, with or without a clip, and `checkSessionPlan` refuses an empty one. An engine that plays no clips speaks the text, so an organization that uploads a recorded greeting gives its text as well. That reads 10.4's "text, or a recording" as "text, and optionally a recording", the conservative reading: W1-API refuses a recorded greeting without a text.

The English wording above is Yuri's decision of 8 December 2026. **Decided** (Yuri, 9 December 2026, item 5 of the open decisions after Wave 1): the French one as written (review item 104).

### Q202. Does an organization's own carrier credential fall back to the operator's default?

**Design.** NF-5 and 7.5 "Resolution": when an organization's own credential is missing or failing, its work uses the operator's default. 7.5 "Trunks": an organization's numbers live in its own Twilio account. 11.3: caller ID only from numbers held at the dialing carrier.

**Reading.** No. Decided by Yuri on 8 December 2026 (review item 64): an organization that brought its own account at a phone carrier (`CARRIER_VENDORS`: Twilio and Telnyx) never gets the operator's default for that carrier, because the operator's account holds none of its numbers. While its credential there is `unverified` or `invalid`, or the breaker on its account is open, `credentialFor` throws `OwnCarrierUnavailableError` with the reason. That is not a VendorError, so it never counts toward a breaker, and `withFailover` passes it through without running or recording anything. The organization's texts and outbound calls wait until its account works again: W1-TW and W1-APPT keep texts for later, W2-DIAL holds its outbound tasks, and a texted code during a call answers `unavailable`, so the caller uses the keypad PIN or leaves a message. Its owners are told at once: `reportFailure` alerts them when the credential is refused or its quota runs out, and W1-FAIL when the breaker on its carrier account opens. Calls to its numbers keep being answered while its account itself is active, since they arrive on its own webhooks; a suspended account gets none. Every other vendor falls back as 7.5 says, OpenAI included. The resolver suite tests both Twilio cases, a Telnyx one and that the other vendors still fall back, and the failover suite tests the pass-through. Design NF-5 and 7.5 "Resolution" carry the exception.

### Q203. What happens to a cancellation set for the cycle's end when the customer picks a plan again?

**Superseded** by Q286: `ProviderRenewals.set` says what the next renewal does, so the latest choice holds.

**Design.** 14.5: a canceled account keeps its paid plan until the cycle ends. 14.2: `checkout` on a live subscription answers `changed`. 14.6 names `subscription.canceled` and `subscription.updated`, and no event for a withdrawn cancellation. Q76 says only that a change made now drops a scheduled change.

**Reading.** The latest choice holds, as in Q76. A plan picked now, by `changePlan` with `now` or by `checkout` on a live subscription, withdraws a cancellation set for `cycle_end`: the subscription is no longer set to end, and it renews. The provider sends `subscription.updated`, after the `subscription.canceled` it sent when the cancellation was made. No event names the withdrawal, so `billing.reconcile` (W4-BAPI) reads a `subscription.updated` that follows a `subscription.canceled` whose `endsAt` has not passed as the cancellation withdrawn, and keeps the account on its plan. A change only scheduled for `cycle_end` withdraws nothing, and the subscription still ends. `BillingProvider.changePlan`, `checkout` and `cancel` say so. The billing provider suite tests the withdrawal for both ways of picking a plan, the event, and the renewal, so every adapter does the same: an adapter whose provider keeps the cancellation flag through a price change clears it in the same call. The scheduled case is the fake's own behaviour and binds no adapter.

### Q204. Who may hold the operator permissions, and where do they count?

**Design.** 10.4 "Scopes": "`/v1/ops` needs `voice.ops.read` or `voice.ops.manage`", and `DR-Act-As` is for their holders. 10.9 adds all nine keys to the kit's permission catalog. Nothing says in which organization the two operator keys may be held, and the kit gives its Platform Administrator role every catalog key each time its seed runs.

**Reading.** Decided by Yuri on 8 December 2026 (review item 52): only super admins, and people a super admin names one by one inside DevResponse's own organization. The operator keys (`OPERATOR_PERMISSIONS`) count only on a token for the operator's own organization, DevResponse's. The kit puts them into `scope` only for that organization, for a super admin or a person a super admin named there: only a super admin can give a person either key, one person at a time, through a role in that organization that only a super admin can assign, and no role receives them automatically (`spec/kit-token.json`, `rules`, version 3). Voice is configured with that organization's kit ID and passes it to `kitCallerFromClaims(claims, { operatorOrgId })`, which refuses, with a `KitTokenRefusedError`, any token that carries an operator key for another organization, and every such token when no ID is configured. F4 adds the setting to its `env.ts`, passes it, and answers the refusal as a refused token; W1-KIT keeps the two keys out of the Platform Administrator role's automatic list and tells the operator which organization ID to configure.

### Q205. May a kit admin who impersonates a user get a Voice token for that user?

**Design.** 10.9 lists impersonation among the kit's features and gives the Voice UI the kit's session. 12 "Operator access" promises that every operator access is audited and visible to the organization. Q59's list of what the session grant refuses does not mention impersonated sessions, and the token has no claim for an impersonator.

**Reading.** No, as Yuri decided on 8 December 2026 (review item 53). The session grant refuses a session that a kit admin opened by impersonating the user, with 400 `invalid_grant`, as the kit's own cross-app sign-on does (`spec/kit-token.json`, `rules`, version 2). Staff who help a customer use `DR-Act-As`, which Voice audits and limits. Nothing changes in Voice's code, and no impersonator claim is added. This adds to Q59.

### Q206. Does a token's scope follow the person's current permissions?

**Design.** 6.4: a removed member or a suspended organization "stops reaching Voice within 15 minutes". Nothing is said about a person who stays a member but loses a permission. Today the kit mints an API key's or OAuth client's stored scopes, and checks them against the person's live permissions only when its own API is used, which Voice cannot do.

**Reading.** Yes. For every grant the kit works out `scope` when it mints the token: the `voice.*` keys the user in `sub` holds in `org` at that moment, narrowed by the credential's stored scopes and by the request's `scope` parameter (`spec/kit-token.json`, `rules`, version 2). A permission taken away then leaves Voice within the token's 15 minutes, as a removed member does. This is new work for W1-KIT on the API key and client credentials grants. This adds to Q57.

### Q207. Which kit credential does Voice read organizations and people with?

**Design.** 6.4 reads every enabled organization, and people's names and emails, "using a platform OAuth client". The kit confines every machine credential to the organization it was made in and has no platform-wide machine reach. Q60 named the kit's general `admin.orgs.read`, and named nothing for the people lookup, which the kit serves with `admin.users.read`.

**Reading.** This replaces the permission in Q60, as review item 100 proposes. The platform client holds one scope of its own, `platform.voice.lookup` (`KIT_PLATFORM_LOOKUP_SCOPE`), and no other. The scope opens exactly two lookups by ID for any organization, `GET /api/v1/organizations/{id}` and `GET /api/v1/users/{id}` (`KIT_API_PATHS`, `KitUserResponseSchema`), with no listing; the kit refuses it on every other route, never counts it as an `admin.*` permission, never includes it when it expands a wildcard, and records every use. Only a super admin can create the client. It is the one exception to the kit's rule on machine credentials, so W1-KIT builds it with a test for each limit and records it in the kit's own decision record; its estimate rises. The scope's name is W1-KIT's to change, by change request.

### Q208. How does Voice learn that the kit deleted an organization?

**Design.** 6.4: the organization job "suspends only on an explicit `suspended` or `deleted` answer, never on a timeout or an error", and a deleted organization's data is purged. Q60 has the kit answer 200 with `deleted`. The kit has no such status: it deletes the organization's row and keeps only an audit entry, so today a deleted organization could only answer 404.

**Reading.** Q60's answer stands, and the spec now says what the kit must add to give it: a record of each deleted organization's ID and last name, written in the same transaction as the deletion, from which the lookup answers 200 with `deleted`; the kit never gives the ID to another organization (`spec/kit-token.json`, `rules`, version 2). Voice still treats 404 as an error and never as a deletion, because a 404 can also come from a wrong ID or a client that lost its reach, and a purge can't be undone. New work for W1-KIT.

### Q209. Who are an organization's owners and billing managers?

**Design.** 10.9: the organizations lookup gives "(name, status, owners)"; 7.5 and 12 email owners about vendor keys; 14.5 emails billing managers about allowances and the cap. The kit has no owner flag on a membership, and nothing named a source for billing managers.

**Reading.** Both are defined by permission, as review item 98 proposes, and the kit works them out when it answers. `owners` keeps the design's name: the organization's active members who hold `voice.credentials.manage` in it, or who administer its users in the kit (hold `admin.users.manage` there), so that someone other than the person who changed a key sees the alert. `billing_managers` is new: its active members who hold `voice.billing.manage` (14.9). Each entry is `{ user_id }`, and emails come from the people lookup. Either list may be empty; W1-CRED and W1-LIM then alert the operator. Item 98 would replace `owners` with a new field; the name is kept here because 10.9 uses it. This adds to Q60 and answers part of Q56.

### Q210. What do the permission descriptions say about actions that need two keys?

**Design.** As Q54: 10.9 gives no wording. Q54 says each line states what `ROUTE_SCOPES` lets the key do, but the first lines offered phone numbers and Voice settings under `voice.agents.manage` alone and said nothing of the writes that `voice.calls.read` and `voice.agents.manage` open together.

**Reading.** A description first says what the key does by itself. Where a write needs two keys together, each of the two descriptions names the other key, and `test/permissions-descriptions.test.ts` checks this against `ROUTE_SCOPES`. The two operator descriptions say the keys count in the DevResponse organization only. A line is at most 200 characters (`VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH`), up from 120, which W1-KIT should check against its catalog screen. The two rules a handler checks beside its group's rule are now constants, like the upload and vendor ones: `APPOINTMENT_FIELD_EXTRA_PERMISSIONS` (Q48) and `OPS_ORG_CHANGE_EXTRA_PERMISSIONS` (Q50). This revises Q54.

## Domain services: readings from the review of 2026-12-05

Each entry that names a review item awaits the owner's answer to that item
(`phase-1-review-evidence.md`), and the reading stands until then, unless the entry says the item is
decided.

### Q231. What does a callback become when mayCall refuses and gives no next time?

**Design.** OUT-8 runs a callback on its own. 11.2 lists mayCall's refusals; some carry a next time to try and some don't.

**Reading.** `createCallback` makes the task `held` for the staff, and takeMessage answers `staff_will_call`, whenever mayCall refuses the call now and gives no next time, whatever the reason, and not only for the standing reasons of Q18. A task that nothing would ever run must not be promised as automatic. A refusal with a next time (outside the calling window, for example) stays `automatic`. The task suite tests both (review defect 4).

### Q232. How many times may a task be skipped because every route failed?

**Design.** 9.2 and OUT-7 fail over across routes, and 11.2 allows 3 attempts per task. Q115 doesn't count a failed route as an attempt, so nothing ends a task whose routes always fail.

**Reading.** `CallTask.routeFailures` counts the attempts skipped with `route_failed`. When it reaches `OUTBOUND_RETRIES.ROUTE_FAILED_SKIPS_PER_TASK`, read as 3, finishAttempt ends the task `done` with the outcome `failed`, and `attempts` still doesn't change. The number isn't in the design: for Yuri to confirm (Open items; review item 38, defect 35).

### Q233. Which consent allows a selling call to a US number?

**Design.** L-6 and 11.1 ask for prior express written consent for selling calls to US numbers. Nothing says what counts as written, and a consent record had no mark for it.

**Reading.** The recommendation of review item 40, the stricter reading. `ConsentRecord.inWriting` marks a grant given in writing: a text reply from the number, or a form the organization records or imports with its wording. A grant whose source is a call is never in writing, and `record` refuses one marked so. `ConsentService.taskConsentInWriting` answers whether the grant a task stands on is in writing, the dialer passes it as `MayCallContact.consentInWriting`, and mayCall refuses a selling call to a US number with `no_consent` without it. A spoken yes still counts for Canadian numbers. This awaits the owner's answer to review item 40 (defect 5).

### Q234. What happens to a message when its callback task can't be created?

**Design.** 10.3: takeMessage with a callback request creates a callback task. Nothing says what happens to the message when that fails.

**Reading.** The message is kept and the output's `callback` is `not_arranged`: the agent tells the caller the message was taken and that it couldn't arrange the callback, and the staff see the message. A caller's message is never lost because the task service failed. The service catches whatever `createCallback` throws, a programmer's error included, so it must report what it caught, with the organization and the message, to the log and the error tracker: otherwise a broken task service would turn every callback into "no call promised" without a trace. `FakeMessageService` keeps the errors for its `callbackFailures` control, and the suite reads them through the driver's `reportedCallbackFailures`. `MessageCallbackSchema`, the task's message subject and the `message.created` event accept `not_arranged`. Review item 20 asked whether the task service exists in phase 1 at all (defect 7); Yuri decided on 8 December 2026 that held callbacks are built in Wave 1, with W2-CONS (design 20.5), so the task service answers in the pilot and this reading covers its failures.

### Q235. Until when does a canceled yearly plan keep its limits?

**Design.** 14.5 and 14.2 apply a cancellation "at cycle end", and BL-6 makes the allowance cycle monthly, also on yearly plans.

**Reading.** Until the end of the paid period, as review item 78 recommends and its "If unanswered" line also says. `BillingAccountEffect.paidUntil` is that instant, the `endsAt` of the provider's `subscription.canceled` event, and null in every state but `canceled`. `BillingAccount.paidUntil` (`src/vendors/billing-provider.ts`) is where the stored account carries it, set by `billing.reconcile` from the event and cleared when a later `subscription.updated` withdraws the cancellation (Q203); F2's `billing_accounts` needs a `paid_until` column for it. A canceled account keeps its plan's limits until `paidUntil`, through each monthly allowance cycle on the way, and has Free limits, no overage and outbound off from then on. The billing-limits suite tests a yearly account canceled in its second month. This awaits the owner's answer to review item 78 (defect 36).

### Q236. Who opens the next allowance cycle?

**Design.** 14.8: `billing.closeCycle` writes "the next cycle's row" (BL-6). W4-RATE builds it (20.5, "cycle close"), and W1-LIM, which serves the limits from wave 1, had no job on its card.

**Reading.** `BillingLimits.rollCycle(tx)`: it opens the next monthly cycle when the current one has ended, carries nothing over, and changes nothing otherwise, so it is safe to run as often as wanted. Until W4-RATE's closeCycle exists, a W1-LIM job calls it for every organization; afterwards closeCycle may call it. Without it a wave 1 organization would stay refused forever after its first month. Adding the job to W1-LIM's card is a design change (20.5), which needs Yuri's approval (Open items; defect 38). This replaces the part of Q159 that left every roll-over to closeCycle.

**Decided.** Yuri, 9 December 2026 (review defect 38): the job is on W1-LIM's card (design 20.5) and in 14.8's jobs. It runs every few minutes from phase 1, so an ended cycle is rolled within minutes (Q126), until `billing.closeCycle` exists.

### Q237. Are texts and transfers refused when nothing is left to pay for them?

**Design.** 14.3's draft catalog says "Refused" past the Free allowance of minutes, text segments and transfers. 14.5 names no moment at which a text or a transfer is refused, and BillingLimits had a check for calls only.

**Reading.** The recommendation of review item 94, the more restrictive reading. `BillingLimits.checkUse(tx, { kind: 'text_segment' | 'transfer', paidBy })` refuses with `suspended`, `allowance_used` (nothing left and the account may not go past its allowance: Free, or a managed account without overage) or `cap_reached` (the spending cap can't pay for one more). An account that pays overage is never refused below its cap. It reserves nothing: `countCall` and the text counter still count what was used. `CallCommands.transferCall` answers `unavailable` when it refuses, and so does a new texted code in CallerVerification (Q239). Every other sender of a text asks it first. This awaits the owner's answer to review item 94 (defect 37).

### Q239. What limits identity checks across calls?

**Design.** IN-5 asks for a keypad PIN or a texted code and sets no limit. 11.2's number guard and opt-outs are written for outbound calls. The current product locks a PIN after 5 wrong entries in a row and refuses to text an opted-out customer or a number it can't reach.

**Reading.** The recommendations of review items 92 and 95, the more restrictive readings, with their numbers in `CALLER_VERIFICATION`:

- A contact's PIN locks after 5 wrong keypad entries in a row, counted over all calls and all callers. The right PIN clears the count, and an empty entry (nothing typed) isn't counted. A locked PIN is refused with `not_allowed`, using no attempt, and a check that was waiting when it locked answers `not_verified`. Only the staff setting a new PIN unlocks it; time doesn't.
- A PIN is 4 to 8 digits (`CallerPinSchema`), so that the lock bounds guessing.
- At most 5 codes are texted for one contact in any 24 hours, over all calls. The next start is refused with `unavailable`.
- No code is texted to a contact who opted out (`ConsentService.optedOut`), nor to a number on file that the outbound number guard refuses (outside Canada and the US, premium-rate, or not dialable): `not_allowed`.
- No code is texted when `BillingLimits.checkUse` refuses a text segment: `unavailable` (Q237).

Each refusal uses no attempt and texts nothing, and checking a code already texted is never refused by these limits. The order is: opt-out, number guard, the cap, the limits, then the call's attempts (Q131). The suite tests each. This awaits the owner's answers to review items 92 and 95 (defects 39 and 40).

### Q240. When does a booking taken by the agent get reminder calls?

**Design.** OUT-2 and 11.1 give bookings reminder calls once the organization has opted in. No setting in 8 or 10.4 turns reminder calls on for phone bookings, and `bookAppointment` has no field for it.

**Reading.** The "If unanswered" line of review item 93: never by the tool. `bookAppointment` sets `reminderCall` false, booked at once or as a request, and the staff turn it on for an appointment through the API. The agent may still ask for reminder consent and record it (Q19); the consent then waits for the staff or for the setting. The recommendation, an organization switch that is off by default, needs a new setting in the design (8 and 10.4), so it waits for the owner's answer to review item 93 (defect 58).

### Q241. How does a change answered `requested` reach the staff?

**Design.** 10.3's changeAppointment answers `requested` when the organization makes the change itself. 10.4 has no field or resource for such a request and 10.5 no event.

**Reading.** Decided by Yuri on 8 December 2026 (review item 21): the staff get a short email with a link. The request is a defined record that can be read: `AppointmentChangeRequest` (the appointment, the action, the slot asked for, the call and the time) and `AppointmentService.changeRequests(tx, id)`, oldest first, which the suite reads in place of the test hook it used before, so W1-APPT can't store a request where nothing can show it. `GET /v1/appointments/{id}` shows them as `change_requests` (10.4). Storing one raises `appointment.change_requested` (10.5, on the organization's stream and its webhooks), whose payload is the appointment, the action and the call. W1-APPT's staff email (10.4 "Staff emails") goes after each call that left a message or booked, moved, cancelled or asked to change an appointment, and for each voicemail the safety net records: it says something is waiting and links to it, marked urgent when the caller said so, and carries none of the caller's details or words. The recipients are the organization's members who may read calls and messages: the kit lists them as `call_readers` on the organization lookup (`KitOrganizationSchema.call_readers`, members holding `voice.calls.read` or `voice.calls.manage`; spec version 3), and when the list is empty the operator is alerted. The choice of recipients was the integrator's, as the item said.

### Q242. What may staff acting for a customer do on the outbound groups and webhooks?

**Design.** 10.4: `DR-Act-As` works "on any /v1 call" with `voice.ops.manage`. 11 and 12: every outbound call starts from the organization's own action, and every operator access is audited and shown to the organization. 10.5: a webhook sends the organization's events to its own system.

**Reading.** Decided by Yuri on 8 December 2026 (review item 45): no outbound actions, and webhooks become view-only. Under the header, staff may read every outbound group and may write only what stops or restricts calling: cancel a planned call (`POST /v1/call-tasks/{id}/cancel`), pause or cancel a campaign, add a do-not-call entry (`POST /v1/do-not-call`), and on contacts add one, correct one (`PATCH`, and `PUT` or `DELETE /v1/contacts/{id}/pin` for its keypad PIN: briefs QUESTIONS.md Q17) or block one (`ACT_AS_WRITES`; `RouteGroupScope.actAs` `listed_writes`). They may not start or schedule calls, create or resume campaigns, record or change consent (`consents` is `read_only` under the header), remove a do-not-call entry, unblock or delete a contact, or change a webhook (`webhooks` is `read_only`). Unblocking and deleting a contact are refused because either one lifts a block and so allows calling: the integrator's reading of "the contact list stays changeable" beside "only stop or restrict calling". A reminder call on an appointment is refused under the header, since `voice.outbound.manage` never stands in (`extraPermissionAllowed`), and `PATCH /v1/org` refuses a change to the outbound settings, which W1-API's handler checks; operators turn outbound off through `/v1/ops/orgs/{id}`. `requiredScope` takes the request's path for these groups and answers null for any write not listed, and the permissions test checks every outbound endpoint both ways. Staff who must do more are added to the organization by the organization itself.

## Domain services: the people lookup

### Q243. How do the packages that email an organization's people find them?

**Design.** 6.4 "People details": owner emails "come from the kit's `/api/v1/users` through the same platform client, cached for 10 minutes", and W1-API's card builds the "people lookup cache". 7.5 emails owners about vendor keys (W1-CRED), 14.5 billing managers about allowances and the cap (W1-LIM), and 10.4 "Staff emails" the call readers (W1-APPT). Q209 and Q241 put the three lists on the kit's organization lookup. Domains reach each other only through interfaces here (AGENTS.md rule 3), and none was defined for the lookup.

**Reading.** `PeopleDirectory` (`src/domains/people.ts`), which W1-API implements and passes `peopleDirectoryContract`, and which W1-CRED, W1-LIM and W1-APPT are given; none of them calls the kit. `list(orgId, list)` gives the people on `owners`, `billing_managers` or `call_readers`, in the kit's order, each once, with their emails and names. It answers from a read less than `KIT_SYNC.PEOPLE_CACHE_TTL_MS` old, even while the kit is down, and never from an older one: past that age it reads the kit again and throws a `PeopleLookupError` if it can't, so the caller's job retries rather than email a list that may name someone who has left. For the same reason a person whose lookup fails throws, while one the kit answers 404 for is left out. An organization the kit answers 404 for throws too (6.4: never read as a deletion). An empty list answers empty, and the caller alerts the operator (Q209). The answers live in memory only. The integrator's reading, since 6.4 gives the cache's lifetime but not what happens when the kit is down.

## Domain services: termination secrets

### Q244. Through what does the termination password get stored, rotated and read back?

**Design.** 7.3 gives trunks termination credentials and 12 rotates them monthly; 8's `trunks` has no column for a password. Q9 left open who keeps it. The integrator's briefs (docs/briefs/QUESTIONS.md Q7) give it to W1-CRED and ask for this interface by change request first.

**Reading.** `TerminationSecrets` (`src/domains/termination-secrets.ts`), which W1-CRED implements in a table of its own keyed by trunk, envelope-encrypted with the `KeyWrapper` as organization credentials are (7.5), and which passes `terminationSecretsContract`. It is not an organization's domain service: a trunk may be the platform's (`trunks.org_id` null), so it takes a trunk ID and no transaction. Storing a new password is two steps around `Carrier.ensureTrunk`: `issue` makes and stores a waiting version with a fresh password of `TOLL_FRAUD_CONTROLS.TERMINATION_PASSWORD_CHARS` (32) characters, and `activate` makes it the one `active` returns once the carrier holds it, so a carrier that refuses the new password leaves the old one working. Issuing again before `activate` is refused while the waiting version is younger than its lease, and replaces it after (Q249); activating a superseded or replaced version throws; activating the active one again does nothing. `dueForRotation(now)` lists the trunks whose active version is at least `TERMINATION_CREDENTIAL_ROTATION_DAYS` old, oldest first, for the monthly rotation job. `remove` forgets a deleted trunk's versions. The username stays the same across versions. Callers: `drv ops prepare` (W1-FAIL) and the rotation job (W1-CRED) issue and activate; the dialer (W2-DIAL) reads `active` to fill `TerminationRef.auth`. The 32 characters are the integrator's choice, not a design number. The rotation job is not on 6.2's list of jobs; it is W1-CRED's own job, by the briefs' Q7. Two rotations of one trunk never overlap, or the carrier could end up holding one version's password while another is active: `issue` serializes them per trunk, as Q249 sets out.

## Restores: the deletion log

### Q245. What does the deletion log hold, and when is an entry written?

**Design.** 7.7 "Restores": every deletion record is also written, IDs only, as an append-only object in a separate bucket, and the runbook replays every deletion logged after the restore point before reopening. Nothing fixes the object's key, its body or when it is written. W1-INFRA owns the bucket, its retention and the replay (infra/QUESTIONS.md Q1, Q2); W1-KNOW and W1-API write the records.

**Reading.** The format is a contract, because the writers can't import `infra/`: `deletionLogKey`, `deletionLogEntry`, `loggedAtOfKey`, `DeletionLogEntrySchema` and `DELETION_LOG_PREFIX` (`src/documents.ts`), as W1-INFRA first wrote them. One object per change of a `deletions` row, never overwritten or deleted: key `deletions/{YYYY}/{MM}/{DD}/{logged_at}.{id}.{status}.json`, body `{ logged_at, record }`, with the record checked by `DeletionRecordSchema`, so no title or file name can reach the log. The entry for a new deletion, `running`, is written before the transaction that inserts its row commits (7.7 step 1, and the organization purge's first step): a log write that fails fails the request or the step, and nothing commits, so no deletion is ever accepted without its entry, whatever point a restore picks. Later changes (`verified`, `failed`) are logged after their transaction commits, retried with the job, because the replay sets every logged deletion back to `running` and needs only the first entry. An entry logged just before a commit that a restore point falls between is still replayed, because the replay reads from a margin before the restore point (infra), and replaying a deletion twice is harmless (7.7: every step can safely run twice). The integrator's reading.

### Q254. How do W1-KNOW and W1-API reach the deletion log's bucket?

**Design.** 7.7 "Restores": the log is a bucket of its own, copied to the second provider with the backups from phase 3. W1-KNOW's card has "the verified deletion workflow, the deletion log", and the organization purge is W1-API's. `adapterFor('storage')` gives the files bucket, and a package never builds a store or an adapter itself (AGENTS.md, "Services").

**Reading.** A `DeletionLog` service (`src/domains/deletion-log.ts`) with one method, `append(record)`. It writes the record as a new entry at `deletionLogKey` with `deletionLogEntry`'s body, by the service's clock, each entry at least a millisecond after the one the same service wrote before it, so it never writes a key twice and the bucket's lock never has to refuse an overwrite. A record the contracts refuse throws before anything is written, as the caller's mistake. A bucket that doesn't take the entry throws `DomainError('unavailable')` with the store's failure as its cause: a request to delete a document answers 503 and nothing commits (Q245), and a job tries again. The integrator implements it in apps/server over a store of its own, made from the storage adapter's `R2_DELETION_LOG_*` settings (a second token, allowed on that bucket only) and never registered as an adapter, and wires it as the `deletionLog` service (api-kit `DomainServices`). `FakeDeletionLog` and `deletionLogContract` are the test double and the suite.

While R2 is down nothing can be logged, so a new deletion is refused until it answers. The log has no second store to fail over to: the design copies it to the second provider from phase 3 (W3-AWS) instead, and infra's replay reads it from R2. A `running` entry is written before its transaction commits, so a request that fails after that leaves an entry for a deletion that never committed; a later restore's replay then carries that deletion out, which is what the person asked for. The integrator's reading.

## Credentials: readings from the review of W1-CRED's first pull request

### Q247. What does `credentialFor` throw when an organization's own carrier key can't be decrypted?

**Design.** 7.5 and Q202: an organization on its own carrier account never gets the operator's default, and `OwnCarrierUnavailableError` names why its own account can't be used (`unverified`, `invalid`, `account_open`). Nothing covered a stored key that can't be decrypted: the key service is down, or the row is damaged.

**Reading.** A fourth reason, `unreadable`, so the jobs that keep an organization's texts and outbound calls waiting (W1-TW, W1-APPT, W2-DIAL) treat it like the others instead of seeing a plain `Error`. It is not a `VendorError`, so no carrier breaker counts it, and the operator is told through W1-CRED's log line and the key service's own check. Adding a reason is additive; a caller that switches on `reason` handles `unreadable` as it does `account_open`: wait and try again. The fake never produces it (it holds no encrypted keys); W1-CRED tests it (credentials Q18).

### Q248. Which version does `reportFailure` report on?

**Design.** 7.5 "On failure": a vendor refusing an organization's key makes it `invalid`, and its owners are told. `reportFailure(id, kind, reason)` named no version, and a call keeps the version it started with (7.5 "Per call").

**Reading.** An optional fourth argument, `version`: the version the refused work used (`CredentialRef.version`), when the caller knows it. A report for a version older than the credential's latest changes nothing and alerts no one, for `auth` and `quota` alike: the owner has saved a new key since, and the old one being refused says nothing about it; if the new key fails too, its own report says so. Without `version` the report is about the latest version, as before. The fake applies it, and the credentials suite tests both a superseded version and the latest. W1-FAIL passes the version of the credential its work ran on (credentials Q17).

### Q249. How does a caller of `TerminationSecrets.issue` learn that another rotation of the trunk is in progress?

**Design.** 7.3 and 12 give none of it. Q244 said an implementation serializes rotations per trunk, and W1-CRED's store did so with a lease of 10 minutes and an error of its own (modules/ops/credentials QUESTIONS.md Q16, Q19), which neither `drv ops prepare` (W1-FAIL) nor the dialer could import, while the suite's test issued twice at once and expected the second to replace the first.

**Reading.** The contract itself serializes them, so every implementation and its callers agree. `issue` throws `TerminationRotationBusyError` (`src/domains/termination-secrets.ts`, with the trunk ID and `retryAfterMs`) and stores nothing while the trunk has a waiting version younger than `TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS` (10 minutes, W1-CRED's number); an older waiting version is a rotation that crashed between `issue` and `activate`, and the new version replaces it, so the crashed rotation's late `activate` throws. Of two `issue`s at the same moment, one succeeds and the other is busy. A caller that is busy tries again after `retryAfterMs`: the rotation job leaves the trunk for its next run, and `drv ops prepare` answers 409. The fake applies the lease with its clock, and the suite tests a busy `issue` and, with its `clock` feature, the replacement of a crashed rotation's version. The integrator's reading, from W1-CRED's change request (credentials Q19).

## Failover: where an automatic switch goes

### Q246. Where does an automatic switch go when the adapter it may go to comes first in the order?

**Design.** 7.1's order for the search index is Postgres (live), turbopuffer, then Kosha, and its "Automatic?" column says "Back to Postgres: yes". 7.3: "Falling back to Postgres is automatic", and switching back is the operator's for everything else.

**Reading.** Q197 made Postgres the only automatic target of `search.index`, but the fake and the failover suite moved work only to an adapter later in the order than the failing one, and the suite's binding put turbopuffer first. With 7.1's order a failing turbopuffer found only Kosha, which `autoSwitchAllowed` refuses, so searches never fell back (found in the review of W1-FAIL's first pull request). `autoSwitchCandidates(binding, from)` now answers where an automatic switch may go, best first: the adapters after `from` in the order, never an earlier one; and for a dependency in `AUTO_SWITCH_TARGETS`, only those targets, wherever they stand in the order. The caller still checks that a candidate is Ready, that its platform breaker is closed, and the capacity check. `FakeHealthRecorder` uses it, the failover suite tests the fallback with Postgres both first and last in the order, and W1-FAIL's automatic switch uses it too. Moving searches back to Postgres by hand stays `switch-back` (W1-FAIL's Q7).

## Telephony: what a later patch of a trunk needs

### Q250. Where does later work find a trunk's name, its credential list and its geo permissions?

**Design.** 8 gives `trunks` the columns carrier, carrier_trunk_id, origination list, termination_uri and credential_id. `ensureTrunk` creates or patches the trunk named `TrunkSpec.name` (Q8), and its `termination` is whole: `credentialRef`, `username`, `password` and `geo` together. An inbound failover patches `origination` (7.3) and the monthly rotation patches `termination` (12) long after the trunk was made, and neither had where to read the name or the credential list from (modules/ops/credentials QUESTIONS.md Q19). 12 allows termination to dial Canada and the US only.

**Reading.** Two columns on `trunks` (packages/db, the integrator's change to F2's table): `name`, the trunk's name at the carrier, unique per carrier account (`UNIQUE (carrier, credential_id, name)`), and `termination_credential_ref`, the carrier's credential list, set when the trunk has termination and unique per carrier account too: rotating a list replaces what it holds (W1-TW's adapter adds the new username before removing the old one), so a list two trunks shared would lock one of them out. Whoever creates a trunk writes both with the row; the rotation job (W1-CRED) and the `voice.inbound` switch effect read them, bind the carrier to the row's `credential_id`, and send the same name. The geo permissions are the same for every trunk, `TOLL_FRAUD_CONTROLS.TERMINATION_GEO` (`['CA', 'US']`), not a column. The username and password come from `TerminationSecrets` (Q244). Who creates trunks and writes their rows (the platform's through `drv ops prepare carrier`, 7.3; an organization's own Twilio account's, 7.5 "Trunks") is the integrator's to assign in the briefs that need one. The integrator's reading. Built (9 December 2026): the platform's trunk at a live carrier is made and kept by the runner's job `server.platform_trunk`, since `prepare` readies only fallbacks (apps/server QUESTIONS.md Q12).

## Telephony: the address engines dial out through

### Q251. In what form does a carrier give its termination address, and an engine take it?

**Design.** 6.1 draws the carrier and the engine joined by "SIP/TLS + SRTP", and 9.1's sequence sends the INVITE over TLS. 4.2 Out-A has the engine dial "the carrier's termination URI". `TrunkRef.terminationUri` and `TerminationRef.uri` said only "the trunk's termination SIP URI", so the Twilio adapter answered `sip:<domain>` while OpenAI's Live API takes only a `sips:` `provider_url` (W1-OA's QUESTIONS.md Q11): Out-A would have failed with `invalid_request` on every call (found in the review of W1-OA's pull request).

**Reading.** The termination address is a `sips:` URI with its port, such as `sips:<host>:5061`: engines reach the carrier over TLS, so a carrier adapter answers its TLS address, with the port so no engine depends on DNS SRV records the carrier may not publish. An engine adapter passes it on in its vendor's form (GPT-Live as given; an engine that wants `sip:…;transport=tls` rewrites it). The carrier suite requires a `sips:` URI, the fakes answer one, and the Twilio adapter answers `sips:<trunk domain>:5061`, the form phase 0's Out-A check already dials (`phase0/src/checks/live-common.ts`). Whether Twilio also needs its `Secure` flag (SRTP) for an engine stays phase 0's (W1-TW's QUESTIONS.md Q11). The integrator's reading.

## Organization settings and archived calls

### Q252. Where do the organization's outbound settings and an archived call live?

**Design.** 10.4 `/v1/org` reads and changes the organization's "outbound window, caps, voicemail", and "Calls" offers archive next to delete. Section 8 gives `orgs` none of those three settings and `calls` no archive column, so the API had nowhere to keep them (found preparing W1-API's brief).

**Reading.** Five columns on `orgs` (packages/db, the integrator's change to F2's table), each the organization's own setting that `voice_app` may update: `outbound_window` (jsonb, contracts `OrgCallingWindow`: `{ "weekdays", "weekends" }`, each `{ "start", "end" }` or null for no calls on those days), `outbound_calls_at_once` and `outbound_calls_per_day` (whole numbers, not negative), `outbound_minutes_percent` (0 to 100, `OrgOutboundCaps.monthlyMinutesPercent`; the API's `share_of_included_minutes` is the same value divided by 100), and `outbound_leave_voicemail` (on by default, 9.2 step 4). A null setting keeps the design's default: `OUTBOUND_CAPS` for the caps, and L-3's window alone. A setting can only narrow the default: the `/v1/org` route refuses a wider one, and mayCall applies the smaller of the two anyway (Q119, Q120), so a wider value that reaches the table some other way changes nothing. `calls.archived_at` is null until the organization archives the call: archiving hides the call from the default list and keeps everything else, and deleting it stays separate (12). A partial index on `(org_id, started_at DESC)` over the calls not archived serves the default list. The integrator's reading.

## Billing: the operator's managed accounts

### Q253. How does the operator's API read and change a managed account, and who opens an organization's account?

**Design.** 10.4 `GET/PATCH /v1/ops/orgs/{id}` shows and changes "allowances, outbound on or off" (W1-API), 14.6 `PUT /v1/ops/billing/accounts/{org}/managed` puts an organization on a managed plan (W1-LIM), and 14.7 keeps the allowances on `billing_accounts`, W1-LIM's table. `BillingLimits` had no way to read or change them, and nothing said who opens an organization's account when the operator enables it (found preparing W1-API's brief).

**Reading.** Two methods on `BillingLimits`. `managedTerms(tx)` answers a managed account's `ManagedTerms`: its allowances, phone numbers included, the call limit the operator set or null (Q196), and the outbound switch; for any other account, null. `changeManagedTerms(tx, changes)` changes them and keeps what it isn't given, the cycle and its counters, and the calls in progress with their reservations, so new allowances apply from the next check on to what the cycle has counted. The outbound switch is the API's `outbound_allowed`: on gives `all` (14.3 Enterprise "All") unless the account already had outbound, and off gives `off`, which refuses later reservations. It refuses `conflict` for an account that isn't managed, since putting an organization on a managed plan and taking it off stay W1-LIM's own routes (14.6), and `invalid_input` for an allowance that isn't a whole number of 0 or more or a call limit under one second; either way it changes nothing. The overage flag (Q128) isn't among the terms, and no route sets it yet. For an account that isn't managed, W1-API shows `allowances` as null and `outbound_allowed` as whether `effect().outbound` is anything but `off`. An organization the operator has just enabled has no account: every method treats it as `free`, its first cycle starting when the service first reads it, as FakeBillingLimits already does, so enabling an organization opens nothing. The suite tests reading, each change, the switch with a reservation held, both refusals and isolation; the fake passes it. The integrator's reading.

## Organizations: what suspends one

### Q255. What suspends an organization in Voice, and who reads it?

**Design.** 6.4: "A suspended kit organization is suspended in Voice: inbound calls go to its safety net and outbound tasks pause", and the sync suspends "only on an explicit `suspended` or `deleted` answer". 10.4 gives the operator `POST /v1/ops/orgs/{id}/suspend|resume`, and IN-7 passes a suspended organization to its safety net. Section 8 keeps both on `orgs` (`operator_suspended_at`, `kit_status`). `BillingAccountEffect.suspended` read "suspended by the operator", and call setup, the dialer, transfers and texts already refuse on it, so a kit suspension had no check that saw it (found preparing W1-API's brief).

**Reading.** An organization is suspended in Voice while the operator has suspended it, or while the kit's last explicit answer was `suspended` or `deleted`. `BillingLimits.effect().suspended` reports both, read from the organization's own `orgs` row in its transaction, so every check that refuses a suspended organization sees one flag and no package but W1-API reads the kit. W1-API writes both columns: suspend and resume set and clear `operator_suspended_at`, and the organization sync sets `kit_status`. The interface is unchanged: FakeBillingLimits takes `suspended` as it did, and the suite seeds it the same way. The integrator's reading.

## Uploads: where a greeting's clips go

### Q256. Where is a recorded greeting's converted clip stored, and how does call setup find it?

**Design.** 10.9 step 5: the transaction that attaches a greeting queues its "conversion to the engine's format". `GreetingPlan.fixtureUrl` is call setup's (W1-SETUP). No contract named the clip's key, and W1-SETUP may not import W1-API's package (org-api QUESTIONS.md Q14, change request).

**Reading.** `greetingClipKey(orgId, uploadId, format)`, next to `uploadFolder`: `orgs/{org}/files/{upload}/clip-{rate}-{channels}.{wav|mp3}`, one per distinct `fixtureFormat` among the `voice.inbound` engines that play clips, written by W1-API's `greetings.convert` to the active store. Call setup signs the active engine's clip; a missing one means the engine speaks the text (Q201). In the upload's folder, the drift job keeps the clips while the upload is live and they go with it (Q182). The integrator's reading, taking W1-API's key unchanged.

### Q257. How does the organization purge drop an organization's knowledge spaces and look after the vector index?

**Design.** 7.7 "Organization purge": "the same machinery drops its index spaces, deletes its prefixes in a loop (not lifecycle rules, which R2 caps at 1,000 a bucket), deletes its rows in batches, rebuilds the HNSW index and issues a deletion certificate". 7.7, Postgres: "A large purge rebuilds the HNSW index with `REINDEX INDEX CONCURRENTLY` before vacuum". Briefs QUESTIONS.md Q14 gives the purge to W1-API, which may not import W1-KNOW's package, and knowledge QUESTIONS.md Q6 lists what it needs from W1-KNOW.

**Reading.** A domain service, `KnowledgePurge` (`src/domains/knowledge-purge.ts`), implemented by W1-KNOW and reached as `domain(services, 'knowledgePurge')`. `dropSpaces(orgId)` runs before the rows go: it drops each space the organization's `kb_index_state` rows list in an index outside the database and checks each counts 0, throws while an index fails, and is safe to run again. It answers with the record's evidence for those indexes, one `DeletionStoreRecord` (`store` `search_index`, `counts.index_spaces`) per index that held spaces, which the purge adds to the record's `stores`; W1-API asked for that, so the record names the indexes that held the organization's chunks rather than the ones bound now, and needs no `search.index` binding. `afterPurge(orgId, deleted)` runs once the rows are gone, with the rows the purge deleted per table, and W1-KNOW rebuilds `kb_vectors`' HNSW indexes there when it judges the purge large. W1-API keeps the rest: the record and its log entries, the objects by prefix in every store, the rows of every organization table (knowledge's included) and the certificate. FakeKnowledgePurge and knowledgePurgeContract. The integrator's reading, from knowledge Q6.

## Calls: hand-over, token, webhook events, counting and greeting

### Q258. How does call setup hand a call to the runners?

**Design.** 9.1 step 5: once the engine accepted it, call setup "hands the call to the runners", and a runner attaches to the engine's call (6.1, 10.6). The W1-SETUP card leaves the hand-over to call setup and the W1-RUN card the attaching to the runner, and neither may import the other's package (AGENTS.md rule 1).

**Reading.** A domain service, `CallHandoff` (`src/domains/call-handoff.ts`), implemented by W1-RUN and reached as `domain(services, 'handoff')`. `handOff(tx, callId)` hands the call over in the caller's transaction: the hand-over exists only if that transaction commits, and handing over a call already waiting does nothing more, so a retried webhook is safe. It throws `DomainError('not_found')` when the transaction's organization has no such call, another organization's included. How the runners pick the call up (a pg-boss job, a LISTEN wake-up, or both) is W1-RUN's, behind the interface. FakeCallHandoff and callHandoffContract. The integrator's reading.

### Q259. Who signs and checks the call token?

**Design.** 6.3: "the same service signs and checks the token", HS256 with two live keys, expiring at the call's limit plus 5 minutes. The W1-SETUP card lists "HS256 call token with two keys"; the tool server (W1-TOOLS) checks it on every request, and the dialer (W2-DIAL) mints one for each outbound call. None of the three may import another's package.

**Reading.** api-kit implements it, since it checks every request's credentials: `createCallTokens({ keys })` in `src/call-token.ts` signs and verifies with WebCrypto's HMAC-SHA256, and `callTokenAuth` checks the bearer on `/mcp` and `/tools/*` before a handler runs (401 without a valid token, 503 when the server has no keys). The keys are api-kit's setting `CALL_TOKEN_KEYS`, on the edge and the runner (`kid:secret`, newest first, one or two; api-kit QUESTIONS.md Q16). The server builds one instance per process, gives it to the app, and wires it as `domain(services, 'callTokens')`, through which call setup and the dialer `sign` the claims (`CallTokenClaimsSchema`, `exp` from `callTokenExpiresAt`). W1-SETUP still mints each call's token, with the claims and the expiry it decides. The revocation when the call ends is the tool server's: on every request it reads the token's call as the organization before the tool runs, and refuses a token whose call has ended (`calls.ended_at`) as 401. The integrator's reading; no behaviour of 6.3 changes, only which package holds the code.

### Q260. How do call events that an engine sends by webhook reach the runner?

**Design.** 9.1 4b: on a fallback engine, the runner "follows call events"; 10.1: Ultravox sends call events and ElevenLabs the post-call transcript and audio to the edge's webhooks, and every handler is idempotent on the provider's event ID. `VoiceEngine.parseEvents` says call setup stores them and the runner feeds them to the call's handler, but no contract named the store, and W1-SETUP and W1-RUN may not import each other's package (AGENTS.md rule 1).

**Reading.** `CallHandoff.deliverEvents(tx, callId, events)`, beside `handOff`: W1-SETUP passes what `parseEvents` read, in the organization's transaction, and W1-RUN keeps them for the call, once per event ID within the call, and feeds them to the call's handler with what `follow` delivers, de-duplicated by ID across both. A call another organization has, or none, is `not_found`. FakeCallHandoff keeps them (`delivered`), and callHandoffContract checks the order, the de-duplication, the per-call keys and the refusal. GPT-Live sends its events through the sideband, so in phase 1 nothing calls it outside tests; the Ultravox and ElevenLabs adapters (phase 3) do. The integrator's reading.

### Q261. Who counts a call's usage once it has ended?

**Design.** 9.1 step 8: the runner writes "turns, usage, outcome". 14.5: the dialer's reservation "is settled when the call ends". `BillingLimits.countCall` said W1-LIM's own job calls it, but W1-LIM built no such job, and its QUESTIONS.md Q2 and its brief read that the runner and the dialer count every call they finish.

**Reading.** The runner (W1-RUN) calls `countCall` for every call it followed, in the transaction that records the call's end, and the dialer (W2-DIAL) for an outbound call no runner took, such as one nobody answered, so every reservation is settled. A call refused at call setup took no reading and holds nothing, so nothing counts it. The integrator's reading, aligning the contract with W1-LIM's.

### Q262. What does an inbound agent say after the notice when its organization set no greeting?

**Design.** 8: `agents.greeting` is optional, and 10.4 lets an organization set its greeting as a text or a recording. IN-1: the platform's notice comes "before the organization's own greeting". `GreetingPlan.text` is never empty, and `checkSessionPlan` refuses an empty one (Q201), so an agent without a greeting would fail every inbound call.

**Reading.** A fixed default greeting: `DEFAULT_GREETING_TEMPLATES` in `src/vendors/voice-engine.ts`, "How can I help you today?" in English and "Comment puis-je vous aider aujourd'hui?" in French, chosen by the agent's first language as the notice is. `inboundGreetingText(agents.greeting, language)` gives the agent's own greeting, trimmed, or the default; call setup (W1-SETUP) builds every inbound plan's text with it, and the runner's greeting nudge (W1-RUN) repeats the same words. An agent with a recorded greeting always has its own text, since W1-API refuses a recording without one (Q201), so the default never stands beside a clip. That settles Q201's open item for W1-API and W1-SETUP: no inbound plan is built with an empty greeting.

**Decided** (Yuri, 9 December 2026, item 5 of the open decisions after Wave 1): both wordings as written (review item 104).

### Q263. Where does the opening-hours reading live, so that every package applies the same one?

**Design.** 6.2: call setup tells the agent whether the organization is open now and when it next opens. 10.3 getOrgHours answers `open_now`, and 11.2 step 5 narrows the dialer's window by the opening hours. Q153 gives the one reading of OrgOpeningInterval and OrgClosure they all apply, but the contracts kept it only in a fake (`referenceOpenAt` in `src/fakes/rules.ts`), which product code may not import, so call setup and W1-KNOW each wrote their own copy (calls/setup QUESTIONS.md Q4).

**Reading.** `src/hours.ts`, in the main entry: `referenceOpenAt(hours, at)`; `referenceOpeningAt(hours, at)`, which also gives the next opening when closed, looked for within `OPENING_LOOK_AHEAD_DAYS` (15: two weeks covers any weekly pattern with a holiday in it); `referenceOpenSpans`; and the wall-clock helpers they rest on (`zonedDailySpans`, `zonedInstant`, `localDateAt`, `addLocalDays`, `wallClockMs`). `referenceMayCall` and FakeKnowledgeService read hours through the same module, and `src/fakes/rules.ts` still exports `referenceOpenAt` for the tests that import it from there. Call setup (W1-SETUP), W1-KNOW and the dialer (W2-DIAL) use it in place of their own copies, as appointments uses `referenceNumberGuard` (appointments QUESTIONS.md Q16). The integrator's reading of call setup's change request.

### Q264. Who builds the outbound opening, and what does it say without a name or in French?

**Design.** 9.2 "Opening": "Hello, this is the automated assistant for {organization}. This call is recorded. Am I speaking with {first name}?". 8 `contacts.name` is optional, and the design gives no French wording. Call setup's Out-B bridge (W1-SETUP) and the dialer's Out-A plan (W2-DIAL) both open with it, and no contract built it (calls/setup QUESTIONS.md Q8).

**Reading.** `outboundOpening(organizationName, contactName, language)` in `src/vendors/voice-engine.ts`, beside `inboundNotice`: the inbound notice's words for the organization (INBOUND_NOTICE_TEMPLATES), then the question that asks for the callee by the first word of the contact's name (OUTBOUND_NAME_QUESTION_TEMPLATES), left out when the contact has no name. French for `fr` and its regions and English otherwise, as for the notice; the caller passes the language the callee prefers, else the agent's first. The plan's GreetingPlan.text is the opening, with no `notice`, since it already says both statements (L-4).

**Decided** (Yuri, 9 December 2026, item 5 of the open decisions after Wave 1): the French question, "Est-ce que je parle à {first name}?", as written (review item 104).

### Q265. How does call setup tell which organization a text's status belongs to?

**Design.** 10.1 sends a text's status to `/hooks/{carrier}/{routeToken}/sms`, and `sms.status` carries only the carrier's message ID and the segments, not the sending number. 14.4 counts text segments per organization, and the operator's default account holds every organization's numbers, so the webhook's credential alone doesn't name one (calls/setup QUESTIONS.md Q11).

**Reading.** Whoever sends a text (W1-APPT's codes, W2-DIAL, later texts) gives `sendText` a status URL with the sending number as the `number` query parameter, as the dialer puts the call's ID on a leg's status URL as `call` (Q174); both names are `CARRIER_STATUS_URL_PARAMS` in `src/vendors/carrier.ts`, and the carrier's signature covers them. Call setup counts the segments only when that number is in `phone_numbers` and its credential is the webhook's (an organization's own account can't sign for another's number), and drops any other status. A text sent without a status URL is counted only by its sender, from what `sendText` answers: W1-APPT counts `segments` when the carrier gives them at once, and a count the carrier gives only later is lost. The integrator's reading of call setup's change request.

### Q266. How does a safety-net voicemail become a message, and how is it told apart from a call's?

**Design.** IN-10 and 9.1: the safety net records a voicemail when Voice can't answer, and a job imports it "as `messages` once Voice is back". 10.4 "Staff emails" emails the call readers "for each voicemail the safety net records", and a message opens on the messages screen. 8 `messages` keeps a call's message when the call is deleted, with `call_id` set to null.

**Reading.** `MessageService.recordVoicemail(tx, { from, receivedAt, durationSeconds })` stores the voicemail as a message with `source` `voicemail` and no call: `from` is also the number to call back; there is no name; it isn't urgent; its callback is `not_requested` with no task; `createdAt` is the time the carrier recorded it; and the body is `voicemailMessageBody(durationSeconds)`, such as "The caller left a voicemail of 42 seconds while the agent could not take the call.", in English like the staff emails, since what the caller said is in the recording. It emits `message.created` with `call_id` null and sends the voicemail's own staff email, both in the caller's transaction. W1-SAFE's import job calls it once per voicemail, in the transaction that writes its `safety_net_voicemails` row, whose unique key stops a second import; the method itself stores a new message each time. A number that isn't E.164 or a time that isn't one throws a TypeError, and a bad length a RangeError, before anything is written: the import job turns a withheld or odd caller ID into null. `source` (`MessageSourceSchema`; the column `messages.source`, default `call`; `source` on the API's `Message`) tells a voicemail from a call's message whose call was deleted, which `call_id` alone can't, so the Voice UI can show it as a voicemail. A transcript or a link to play the recording would come beside this, if Yuri asks for them. The integrator's reading.

**Decided** (Yuri, 9 December 2026, item 5 of the open decisions after Wave 1): the body's wording as written, in English only like every staff email. Yuri also decided that staff can play the recording (the card on the voicemail playback link, 9 December 2026): `GET /v1/messages/{id}/recording` answers a redirect to a signed URL valid 5 minutes, as a call's recording does. The design and the catalog gain the route, and W1-SAFE implements it from `safety_net_voicemails.recording_key`. Built by the integrator as the catalog's `getMessageRecording` (group `messages`, so reading messages is the scope) and W1-SAFE's `src/routes.ts`, which finds the voicemail by `message_id`: a message the agent took on a call, a purged recording and one in no store answer 404.

## Knowledge: removing a document from a dropped index space

### Q267. What do `remove` and `count` do on an index space that was dropped, or never made?

**Design.** 7.7 deletion step 2 removes the document from the external search index "and checks for a count of zero with a consistent read". 7.6 "Generations" drops generation n once an organization flips to n+1, and 8 gives its `kb_index_state` row the status `retired`. W1-KNOW's deletion (#118) removes and counts in every space `kb_index_state` lists for an external index, retired generations included, so a removal can reach a space the index has already dropped. The interface didn't say what happens then.

**Reading.** `SearchIndex.remove` on a space that was dropped, or never made, does nothing and doesn't fail, and `count` there answers 0, as FakeSearchIndex already does. The search index suite tests both, so the turbopuffer and Kosha adapters (W3-TPUF, W3-KOSHA) treat a namespace their vendor reports missing as empty, instead of failing the deletion until it's overdue.

## Storage: which stores may hold an object

### Q268. Which stores do a read that tries both, a deletion in every store and the storage reconciler reach?

**Design.** 7.1 object storage: "New writes go to the fallback; reads try both". 7.7 deletion step 4 deletes the file prefix "in R2 and S3 whatever the upload record says", the organization purge deletes `orgs/{org}/` in each store, and the drift job "lists each organization's file prefix in both stores". 7.4 sets each adapter's level: Coded (implemented and contract-tested), Ready (can take traffic), live. The server's first bindings start S3 Coded (`apps/server` migration `20261209234000_server_vendor_bindings.sql`), and the S3 store has no settings until it is made Ready, so every call to it fails as `auth`. Every package that looped over `adapters('storage')` reached it: a deletion or a purge could never verify, the drift job failed every day, and a read missing from R2 failed instead of answering not found. FakeAdapterLookup makes every adapter but the active one Ready, so no test saw it.

**Reading.** These go through `storesThatMayHold(lookup)` (`src/vendors/blob-store.ts`): every storage adapter but a Coded one, in the binding's order. A store takes writes only while it is the live one, an adapter becomes live only from Ready (W1-FAIL refuses a switch to anything else), and nothing sets a level back to Coded, so a Coded store never held an object. A Ready store stays in: it may hold what it took while it was live. W1-KNOW's deletion, drift job and reads, and W1-API's call recordings, greetings and organization purge use it; so does every later package that reads or deletes in every store (W1-SAFE's voicemail recordings among them).

## Telemetry: what Voice measures, and who records it

### Q269. Which metrics measure 13.4's SLOs, who records them, and how does a dead man's switch report?

**Design.** 13.4 sets six SLOs, alerts on each one's error budget by burn rate, and lists eight dead man's switches. 20.5 gives W1-OPS "OpenTelemetry setup; SLO metrics; ... `/v1/ops/slos`; alert rules as code". The design doesn't say how each SLO is measured (from when to when, which calls count), which package records it, or how a switch reaches W1-OPS. Every event behind an SLO happens in another package (W1-SETUP, W1-RUN, W1-TOOLS, W1-EVT, W1-SAFE), so W1-OPS can't measure them alone.

**Reading.** `src/telemetry.ts` is the catalog, and the packages record against it:

- **Metrics.** `METRICS` gives each metric's name, unit, buckets and attributes, and who records it. Packages record with core's `countMetric` and `recordDuration` (packages/core `src/metrics.ts`), which keep every attribute to the catalog's values, or `other`, so no ID, number, name or words reach a metric (12) and its cardinality stays bounded. W1-OPS registers the OpenTelemetry SDK and decides where the data points go and how `/v1/ops/slos` reads them.
- **SLOs.** `SLOS` measures each SLO as the share of good events among those counted, over the calendar month in UTC; the error budget is `1 - target` of the counted events. "p95 under X" is the share of events at or under X, with a target of 95%: the same test as p95 at or under X, and one that adds up across copies and minutes. Every threshold is a bucket boundary (`LATENCY_BOUNDARIES_MS`), so the share is counted, not interpolated.
- **Inbound calls answered.** `voice.inbound.calls` counts each inbound call once, by who answered it. W1-RUN records `agent`, `nobody` or `caller_left` when it finishes the call; W1-SAFE's import records `safety_net` or `safety_net_limits` per call item it counts (briefs Q27). Two values count in neither availability SLO: `caller_left`, a caller who hung up before any of the agent's audio within 1.5 s of Voice accepting the call (the first-audio SLO's own threshold, inside which the agent was still on time), and `safety_net_limits`, a call passed to the safety net on purpose for the organization's limits (IN-7). A call Voice turns away on purpose (a number it doesn't serve, a blocked caller) and outbound calls aren't counted.
- **Latencies.** Call setup: from the webhook's arrival to Voice's answer, once per incoming call, by outcome; the SLO counts `accepted`. Tool answer: every tool call, a result or an error, timed by W1-TOOLS's dispatcher. First agent audio: inbound calls only, from Voice accepting the call to the agent's first `audio-level` or `said` event; an outbound call's opening waits on the person called, so it isn't Voice's latency. Events stream lag: from an event's `at` to its write on each open stream, W1-EVT; events replayed after a reconnect aren't counted, since they are old by design.
- **Dead man's switches.** `DEAD_MANS_SWITCHES` gives each switch's owner, what it reports, how often, and when it fires. The owner reports after the work it watches, with packages/db's `reportDeadMansSwitch(db, name, ageMs)`: a beat (0), or the age of the oldest thing waiting. Reports go to `dead_mans_switches`, one row per switch timed by the database's clock (migration `20261210050000_db_dead_mans_switches.sql`, through the SQL function `voice_report_dead_mans_switch`, which the Postgres image's backup loop calls by SQL). A report runs in a transaction of its own and never fails the work: one that can't be saved leaves the switch to go stale, which pages. W1-OPS reads the table every minute and pages when a report is older than `staleAfterMs` or its age passes `maxAgeMs`.
- **Thresholds**, all readings: every switch that reports each minute fires after 5 minutes without a report. Ages: pg-boss's queue 10 minutes; WAL-G's last archived segment 5 minutes (`archive_timeout` is 1 minute, NF-17, and the switches' own reports write every minute, so an idle database still archives); the safety-net map 10 minutes; the search outbox's oldest row 15 minutes; the oldest queued document 30 minutes. The daily storage reconciler and the backups fire after 26 hours without a report, and the backups when the oldest kept is more than 32 days old: 30 days any minute of which can be restored, the day older its base backup may be (infra QUESTIONS.md Q9), and a day between deletes.

W1-OPS's brief takes it from here: the SDK, `/v1/ops/slos`, burn-rate alerts and the evaluator. The owners add their metric and their switch in their own packages.

### Q270. How does a carrier place 13.4's synthetic probe calls?

**Design.** 13.4: "A real call from a test number to a test organization every 5 minutes on the live path, and hourly on each Ready fallback. It checks the greeting, one tool and the hang-up." Results feed the breakers (7.3, three failed probes in a row open the platform account's) and the switch-back screen; `GET /v1/ops/probes` lists them (10.9). 20.5 gives W1-OPS "synthetic probe calls through the adapters". The Carrier interface had no way to place such a call: `dialAndBridge` is Out-B, with answering-machine detection and a bridge to an engine, and nothing in it plays a caller.

**Reading.** Two optional Carrier methods, present together or not at all (`src/vendors/carrier.ts`):

- `placeProbeCall(input)`: the carrier rings `to` (the test organization's number) from `from`, a number the bound account holds or has verified, as for `dialAndBridge` (Q199). Once the call is answered it runs a short script in order: pauses, while the agent speaks, and lines its own text-to-speech says, in English or French. Then it hangs up. `ringSeconds` bounds the ringing and `maxDurationSeconds` the call. There is no answering-machine detection and no webhook. `ProbeCallInputSchema` and `PROBE_CALLS` bound the input: at most 8 steps, pauses of 1 to 30 s, lines of at most 200 characters of letters, digits, spaces and plain punctuation, so no line can carry markup into a carrier's call script (Twilio's TwiML, at most 4,000 characters). An input the schema refuses, or a `from` the account may not show, is a `VendorError` `invalid_request`, and nothing rings.
- `probeCallStatus(carrierCallId)`: the call's status as the carrier reports it now, the billed duration once it is over, and the SIP code where the carrier gives one (Twilio's call resource gives none). Another account's call or an unknown ID is `not_found`. `hangUp` ends a probe call too.

The prober learns what the agent did from Voice's own records of the call (the `calls` row, its turns), not from the carrier: the carrier can only say whether the call was answered and how long it lasted. Telling a carrier fault (the call never answered) from an engine or Voice fault (answered, but no greeting) is why the status is there. A probe can ring a number any carrier holds, so a carrier without the methods (Telnyx until W3-TX adds them) leaves its numbers to probes placed from another carrier's account. The suite tests them under the feature `probe-calls`; `FakeCarrier` implements them, and the Twilio adapter lists the feature in `skip` until W1-TW adds them (inline TwiML: `<Pause>`, `<Say>`, `<Hangup>`, with `Timeout` and `TimeLimit`). Which test numbers, scripts and checks the probes use is W1-OPS's brief.

### Q271. What is the reference of a consent or a do-not-call entry recorded through the API?

**Design.** L-1: each consent record keeps its "source, wording, call or message". 8 gives `consents.source_ref` and the do-not-call entry's source; 10.4 lists `POST /v1/consents` and `POST /v1/do-not-call`. The contract said the `api` reference was the kit user ID of whoever recorded it, for both.

**Reading (integrator, 9 December 2026).** Two different references. A consent recorded with `POST /v1/consents` keeps the organization's own reference for it, the body's `source_ref` (such as the ID of the signed form in their records), because L-1's proof is the document the person signed, and an ID only the organization can look up is the useful one. A do-not-call entry added with `POST /v1/do-not-call` keeps the kit user ID of the caller (the token's subject), because the entry's proof is who asked for it. The audit log records who made each request, so a consent's recorder is still known. `ConsentSourceSchema` is unchanged (`kind` and `ref`); only its documentation says which reference each route stores.

## Breakers: a read that takes no probe place

### Q272. How does work that records no outcome read an organization account's breaker?

**Design.** 7.3: once a breaker has been open for 5 minutes, it lets one call through as the probe, and the first sample on the account closes or reopens it. 7.5 "Trunks" (9 December 2026): while an organization's OpenAI key can't be used, its trunks point at the operator's project, and they point back once it can. W1-API's keeper (`orgs.keep_trunks`, modules/core/org-api QUESTIONS.md Q34) works out each trunk's origination every minute with `credentialFor`.

**Reading (integrator, 9 December 2026).** `BreakerState.orgAccountOpen` is not a pure read: once the breaker is half-open, it gives the probe place to its caller. A reader that records no outcome, such as the keeper, would take that place every few minutes, swing the trunks back to the organization's project for a minute while no sample decides, and leave the place lost to the work that would report one. So `BreakerState` gains `orgAccountClosed(credentialId)`, which reads the breaker without taking a place and answers false while it is open or half-open, and `credentialFor(orgId, vendor, { probe: false })` reads with it: a half-open account counts as open, so the answer is the default (or OwnCarrierUnavailableError for a carrier) until a sample closes the breaker. Work that reports its outcome, through `withFailover` or as a call does, keeps the default, `probe: true`, and may be the probe. W1-FAIL implements the read (`VendorFailover.orgAccountClosed`, over `Breakers.status`), W1-CRED the option, and W1-API reads the keeper's origination with it. The suites test both: `failoverContract` that the read leaves every probe place free and turns true only once a sample closes the breaker, and `credentialResolverContract` that a half-open account answers the default to `{ probe: false }` while the next caller that may probe still gets the organization's credential.

## Erasing a person: their call tasks

### Q273. How does the step that erases a person take their call tasks?

**Design.** 12 "Erasing a person" (Yuri, 9 December 2026): before production, one step erases a contact: "it deletes their closed call tasks, cancels and deletes their open ones, removes their name and number from their appointments, and deletes the contact. Their consent records and do-not-call entry stay, kept by number (L-1, L-2)." Until then, deleting a contact that has a task or an appointment answers 409 (10.4 "Contacts"; briefs QUESTIONS.md Q41).

**Reading (integrator, 9 December 2026).** `TaskService.eraseContact(tx, contactId)` takes the tasks, and W1-API's `DELETE /v1/contacts/{id}` calls it in the transaction that then removes the person from their appointments and deletes the contact. It cancels the open tasks (`held`, `scheduled`) as `POST /v1/call-tasks/{id}/cancel` does, raising `call_task.updated` for each (its payload holds IDs only), then deletes every task the contact has, the closed ones included, and answers the IDs (`CallTaskErasure`). While one of the tasks is `in_progress`, the whole step is refused with `conflict` and nothing changes: the call is under way, and deleting its task would leave the dialer finishing a task that no longer exists. The person can be erased once the attempt finishes, as a task can be cancelled then. The service locks the contact's tasks before it checks them, so of an erase and a claim at the same time, either the claim wins and the erase is refused, or the erase wins and the claim answers `not_found`. A call or a message that named a deleted task keeps the ID, which then answers 404, as after the nightly purge of closed tasks (briefs QUESTIONS.md Q43). The suite tests the erase of open and closed tasks, the refusal while one is in progress, the race with a claim, and that a contact with no task, an unknown one or another organization's erases nothing. AppointmentService's part of the step waits for Yuri's choice of how an erased person's appointments look in the API (Open items).

### Q274. What does the text chat add to the contracts?

**Design.** 21: a chat answers from the organization's facts and knowledge, from Postgres alone (level 1) or with one streamed model call (level 2). `llm.chat` is a dependency of its own, OpenAI live and Anthropic coded. The public API takes AG-UI's `RunAgentInput` and answers with its events. The organization gets 300 AI replies a month, "a stored setting".

**Reading (integrator, 25 December 2026).**

- `ChatModel` is apart from `TextModel`: it takes a conversation and streams. `open` resolves only once the first text is there, or the answer ended refused or stopped, so `withFailover` counts everything that fails before the visitor sees a word, and the caller can still answer from Postgres and give the reply back to the allowance. An answer that ends without any text is a failure, `unavailable`. After the first word a failure is thrown from the stream, and nothing is asked again: half an answer can't be continued by another vendor.
- Whose key a chat request carries is the text model's rule and the same code in each adapter, so `chatModelContract` doesn't repeat it; each adapter tests it.
- `KnowledgeService.findPassages` is `searchKnowledge` for a text chat: it takes its own token budget, and answers with titles, so the visitor can be told where an answer comes from. `keywordOnly` asks no vendor at all: no embedding is made. `getOrgHours` and `getServices` need only the organization, so they take `OrgContext`, which every `CallContext` is.
- `src/chat.ts` holds what the widget, the API and the service share: the limits, the settings' values and the wire format. The run input keeps AG-UI's names and reads only what the chat uses: the thread, the run and the last message. Earlier messages a client sends are ignored: the history is the stored one, so a visitor can't write the agent's lines.
- 300 is `CHAT_DEFAULT_MONTHLY_AI_REPLIES`, the value the platform's setting starts from. It isn't read anywhere else: the operator changes the stored setting, or one organization's.

### Q275. Who may use the chat's admin and operator endpoints, and how does a widget name its languages?

**Design.** 21.4: widgets need `voice.agents.manage`; conversations have the "same permissions as calls"; the allowance and the operators' endpoints give none. 21.3: a widget shows "title, greeting, colour, languages, suggested questions".

**Reading (integrator, 25 December 2026).**

- No permission is new, so the kit needs no change. Reading and erasing a conversation take what reading and erasing a call take, and `GET /v1/chat/usage` takes `voice.agents.manage`, for whoever sets the widgets up, or either billing permission. Changing the allowance changes what the operator pays for, so `ops.chat` writes take `voice.ops.manage` and `voice.billing.manage` together, as the other writes about money do.
- A greeting in one language is no use in another, so a widget has one entry per language, with its own title, greeting and suggested questions (`ChatWidgetPublicSchema.texts`). The first is the default. The languages are those the chat has words of its own in: English and French.
- A widget's websites are origins: `https`, with an optional `*.` for every subdomain, or this computer for a developer (`ChatWebsiteSchema`). The pattern allows no space, quote or semicolon, because each goes into a `Content-Security-Policy` header as it is.

### Q276. How does a visitor of the text chat reach the team?

**Design.** 21.1 level 3, "Actions": "Taking a message, asking for an appointment, handing over to the team; at most 3 model steps". 21.7 step 3: "Messages, appointment requests, team replies and handover". 21.5: a conversation has "who answers". Nothing says how each works.

**Reading (integrator, 25 December 2026).**

- **The visitor fills in a form; the model takes no step.** The chat offers the form (`ChatAnswerInfo.offer`) when a visitor asks for a person or an appointment, or when nothing was found, and the panel always has its button. So it works on a widget without AI, costs nothing, is within "at most 3", and a passage that tries to instruct the model can't send anything to anybody. A visitor who asks for a person is answered without the model.
- **What they leave is a message** (`MessageService.recordChatMessage`, source `chat`), in the list staff already read, with a name and a phone number, an email address or both. Nobody verified them, so the message isn't filed under a contact, and it asks for no callback: a stranger on a website can't make the agent dial a number. Erasing the conversation, or its 90 days, takes the message along.
- **An appointment is asked for in words**, a service and the times that suit, and isn't a row in `appointments`: that needs a contact and a slot, and a slot held for anybody who asks could fill a calendar with nobody. The team confirms it.
- **Who answers.** The assistant, until one of the team writes or takes the conversation over; then the team, until it hands it back or for 24 hours after it last wrote (`CHAT_LIMITS.STAFF_HOURS`), so a visitor isn't left with nobody. While the team answers, an AG-UI run finishes without a text message, and the visitor's client reads the reply with `GET /chat/v1/messages`.
- **Emails.** As the other staff emails (10.4): the members who may read calls, a link, and none of the visitor's details. At once for a request; for a visitor's message to the team, once it has waited 5 minutes, and once per wait.
- Reading a conversation takes `voice.calls.read`; replying and taking over take what updating a message does, `voice.calls.manage`.

### Q277. How does the text chat work in a messaging app?

**Design.** 21.7 step 4: "Messaging apps behind one channel adapter: Telegram first, then Messenger and Instagram, WhatsApp, SMS". 21.5 names the table `chat_channels`. Nothing says how each works.

**Reading (integrator, 25 December 2026).**

- **One interface, `ChatChannelAdapter`** (`src/vendors/chat-channel.ts`), with a fake and a suite every app's adapter passes: check a key, point the app's messages at an address and stop them, read a webhook, send, and show that an answer is being written. An app is not a dependency of 7.2: people write in the app they have, so there is no second adapter to fail over to and no binding.
- **An organization connects its own account to a widget** (`/v1/chat/channels`), and so reuses the widget's agent, words, languages and answer level. Connecting takes `voice.credentials.manage`, as any vendor's key; reading also `voice.agents.manage`. The operator acting for an organization reads only.
- **One webhook for all**, `POST /hooks/chat/{routeToken}`, checked with a secret of the connection's own. It stores the message and answers the app; a job on the runner answers the person, so an app never waits for a model.
- **The team is reached by a word**, "team" or "équipe", or by asking for a person or an appointment. No form and no contact details: the app keeps the conversation, so the team replies in it from the same screens. The greeting says so, and that the assistant is automated (21.6).
- **Delivery.** `delivery` on a message of ours says whether the app took it: `waiting`, `sent` or `failed`. It is tried again for up to 24 hours and may, after a lost answer from the app, arrive twice.

### Q278. How does an app a person approved, such as Claude, get a Voice token?

**Design.** 10.11 (approved by Yuri on 26 December 2026): Voice is controlled from Claude first, over MCP and the same `/v1`, with the Voice UI as the backup.

**Reading (integrator, 26 December 2026).**

- The kit already lets a person approve an app (kit ADR-0004), but that token names only the person: no organization, no role, no `voice.*` key. So Voice's connector exchanges it at the kit's token endpoint (RFC 8693) for an ordinary Voice token, and calls `/v1` with that. Voice's own checks don't change: the only new thing in a token is the source `connected_app:<approval id>`.
- The connector authenticates as Voice's platform client. The app's token alone then opens nothing, so an app can't skip the connector, which is where a read-only approval and the kept-back secrets are enforced. The platform client still reads nothing new: on this grant its secret only proves who is asking.
- Two connectors, two audiences (`CONNECTOR_PATHS`). The organization connector never carries an operator key, so a super admin's everyday connection can't reach other organizations by mistake.
- An organization isn't chosen on the approval page: the kit uses the only one the person can use Voice in, or answers `organization_required` with the list, and the tools then take the organization by name in each request. One connection then serves a person with several organizations.

## Names of downloaded files

### Q279. Under what name does a signed download save?

**Design.** 10.9: downloads are served "always as attachments with the checked type". It gives no name, so a browser saves the file under the last part of its key, such as `ema_…` with no ending, which no program opens.

**Reading (integrator, 29 December 2026).** `BlobStore.signGet` takes an optional `fileName`, and both stores put it in the signed `Content-Disposition` (`attachmentDisposition`), still always `attachment`. The name can come from a stranger, so folders, control characters and invisible characters that reorder what is shown are left out of it. The email module gives it for attachments. Recordings and documents keep their calls as they are.

### Q280. How does a system outside Voice send a one-time code?

**Design.** Nothing. 10.3 has caller verification, which checks a person during a call with an agent, and section 11 covers calls an AI agent makes to an organization's contacts. AlloPages needs a third thing: proving that whoever claims a business can answer its public phone, before the business is a customer (Yuri, 30 December 2026: "verification of a business via SMS or phone call").

**Reading (integrator, 30 December 2026).** `CodeMessageService`, `POST /v1/code-messages`, and two optional carrier methods, `placeCodeCall` and `codeCallReply`.

- The system that asks makes the code and checks it. Voice delivers it from the organization's own number and says what became of it, so no second place decides who proved what.
- A text goes through `SmsService` as a verification text: at once, digits masked where it is stored, the STOP list and the text allowance respected.
- A call is a recording-like script, not an AI agent: who calls and why, then "press 1 to hear the code, 9 if this is not for you". Only a keypress gets the code, so a voicemail or an answering machine never records it. The code is in no request that places the call; it is only in the answer to the signed keypress webhook, and in the row only encrypted, until the call is over.
- A message is sent at most once per `reference`. One that may have gone when a process stopped fails as `unknown_outcome` rather than going twice.
- It asks the number guard, the do-not-call list and the opt-outs first, and allows 5 messages to a number and 500 per organization in 24 hours. These two numbers are ours.
- It doesn't ask consent, the calling hours or the outbound minutes of section 11: somebody just asked for this one code and waits for it. **For Yuri:** whether code calls should wait for a calling window, and whether their minutes count toward an allowance. Today neither is so.
- **Email** (added the same day, Yuri: "Build #4", claiming by email). Channel `email` takes a subject, an address and a text with a one-time link, and no code. It goes from the organization's mailbox that sends (the deployment's sender with Reply-To the mailbox, while its domain isn't verified), through `EmailService.sendUnrecorded`, which keeps no thread and no text: anybody on the team could otherwise open the link. An email may expire after up to 7 days, and has its own limits, 10 to an address and 2,000 per organization in 24 hours, so notices don't use up the texts and calls. A provider that is away is tried again for about five hours: unlike a text or a call, an email that comes twice does no harm. `sent` is the last status an email gets; a bounce puts the address on the suppression list, and the next email to it fails as `suppressed`.
- Telnyx's adapter (W3-TX) adds both methods or lists `code-calls` as skipped.

### Q281. How do AI credits replace the allowances of minutes, texts and transfers?

**Design.** `docs/design/billing-design.md`, approved by Yuri on 30 December 2026, which replaces section 14 of the main design where they differ: one balance of credits for calls, texts, chats and emails, and no overage.

**Reading.** `BillingLimits` keeps its name and its callers, and answers from the credits:

- **Hold, then charge.** `clock`, `reserveOutbound` and `holdUse` set credits aside; `countCall` and `countUse` charge the exact use and give the rest back. Each use names its source (`{ module, id }`), so a retried job charges once, and counting it again with another quantity corrects it.
- **Amounts** are whole thousandths of a credit (`…Milli`). `clock` still answers in seconds, because the runner ends calls by time.
- **Refusals** keep the words callers and screens know: `out_of_minutes` for a call, `allowance_used` for a text or a reply, `no_minutes_left` for the dialer. New: `fair_use`, for free emails past the number a day. `cap_reached` stays in the enums and nothing answers it.
- **Free uses are recorded** all the same: staff emails, emails received, instant chat answers, calls under 10 seconds, claim codes of AlloPages (`SMS_CLAIM_CODE_SOURCE`).
- **Superseded:** Q117's and Q126's half of the included minutes is half of the month's credits; the flag of overage, `checkUse` for one text segment at a time and `countTextSegments` are gone.

### Q282. What the billing API says since AI credits

**Design.** 14.6 lists the calls with allowances, an overage cap and ledger lines per call. docs/design/billing-design.md, section 10, changes some and adds others, without their shapes.

**Reading.** The billing operations answered 501, so their shapes were corrected before they are built (apps/server/QUESTIONS.md Q9). Credits leave as numbers of credits with up to three decimals. `/v1/billing/cap` is gone: credits are paid in advance, so there is no overage to cap, and `billing.cap_reached` is never sent. `/v1/billing/entitlements` needs only a valid token, because every member's screens and AlloPages say why something is locked; it shows no money. An operator's gift of credits past `GIFT_ALONE_CREDITS` in `GIFT_WINDOW_DAYS` waits for another operator: that is our reading of the answer to question 11, which named no person. The connector gives a link to pay and changes no plan ("Claude can't pay, change the tier or switch on automatic top-up").

### Q283. How does the rest of Voice ask what a tier has?

**Design.** docs/design/billing-design.md, section 3: features and limits per tier; "the server refuses what the tier lacks".

**Reading.** `Entitlements` (`src/domains/entitlements.ts`), which `BillingLimits` extends, so there is one service and one account to read. `requireFeature` and `requireRoom` throw `PlanRequiredError`, a `DomainError` with the code `not_allowed`, so a tool on a call reads it as before; the API answers it as `plan_required` with the feature or the limit and the lowest tier on sale that has it. `requireRoom` takes the total there would be, not the number to add, so the caller counts under its own lock. `holdUse` refuses with the reason `plan_required` for a text or an email the tier lacks (`USE_FEATURES`), which costs its senders no second question. A managed account has every feature, and no limit but its phone numbers.

### Q284. How does AUTH learn which tier an organization is on?

**Design.** docs/design/billing-design.md, section 3: "Buying a tier gives the organization a plan role in AUTH"; section 13: sent "on change, then every 5 minutes until accepted".

**Reading.** `PlanRoles` (`src/domains/plan-roles.ts`): billing decides what to send, and the organization API, which holds the clients that speak to the kit, sends it with `PUT /api/v1/organizations/{id}/plan`. The client is one of its own that holds only `platform.plans.write`, so the client that reads people can't change a plan. `version` grows with every change. The kit answers with the version it holds, so after a restore of either database the two agree again. Voice never reads the tier back from AUTH: its own answer decides, and a server without the client sends nothing.

A managed account whose operator switched outbound off is sent as a tier of its own (`enterprise-no-outbound`), because organizations on one version of a tier share one role in AUTH.

### Q285. How does another product say that a business is verified?

**Design.** docs/design/billing-design.md, section 1: "AlloPages asks Voice to open the account. This needs one new, narrow permission in place of operator access"; section 10: `PUT /v1/orgs/{id}/enrolment`, "Opens an account for a verified business", AlloPages only.

**Reading.** One permission of its own, `voice.enrolments.manage`, on one path, which names the business's organization while the token is for the product's. The permission counts only in the organizations named in `VOICE_PRODUCT_ORG_IDS`, so a role that grants it somewhere else opens nothing, and `DR-Act-As` is refused there. Spec version 5 asks the kit to give it to no role by itself.

`Enrolments` (`src/domains/enrolments.ts`) is billing's: the organization API reads the kit, writes the organization's row and calls it. The product sends its own ID of the business, a version that grows, and when the claim is final. An older version, or the same again, changes nothing, so a message may come twice or late. One organization stands for one business; another business or another product for it is a `conflict`.

A lost claim has two sides. AlloPages takes the people out in the kit, and tells us with `DELETE` on the same path (`Enrolments.end`), because section 5 of the billing design then ends the subscription and pays the unused time back, which only billing can do. The organization is never enrolled again: a business that is claimed anew gets a new one.

The answer has the tier, its limits (AlloPages counts `directory_posts`) and the trial, so the product reads one call. `GET` answers the same later.

### Q286. What does Voice ask of a payment provider?

**Design.** docs/design/billing-design.md, section 9: "The provider does two things: charge a fixed amount, and tell us what happened. Everything else is ours." Stripe is live and Authorize.net second.

**Reading.** `BillingProvider` (`src/vendors/billing-provider.ts`) sells the items we name: a price per key and version, paid once, each month or each year. Tiers, credits, codes, trials and the account's state stay in our tables.

- **Our order names the sale.** `checkout`, `charge` and `refund` carry our ID, and the same ID is never charged or paid back twice. The provider answers our ID with its record.
- **A webhook is a hint.** `webhook` checks the signature and says which record to look at (`ProviderMessage.about`), and `read` answers that record as it is now. So a late, repeated or reordered message does no harm, no personal details are stored with it, and the job that asks by itself when no message came shares the code.
- **What a provider can't do is said, not hidden.** `renewals` is null where we must charge every period ourselves, and `salesTax` false where we must work out the tax. Authorize.net has neither: its recurring billing can't charge taxes that change or take part in our upgrades.
- **An upgrade is a charge of ours** (`charge`), and then `renewals.set` with what the subscription charges from the next period on. A provider's own proration is never used, so a second provider gives the customer the same price.
- **A discount is said with every change of terms.** A page takes the discount with the sale. `renewals.set` names what is left of it, by its ID and number of payments, or null for none. The provider then charges exactly that from the next payment on, whatever it counted by itself: Stripe counts months from the day a discount was put on, which isn't always the number of payments.
- **A card can be entered without a sale** (`cardPage`), because no card moves between two providers: a subscriber who comes over from another one enters it again, pays nothing that day, and is charged with `charge` from then on. It works the same at a provider that could renew by itself, so there is one way to move and not two.
- **A refused card is an answer, not an error.** `charge` comes back `failed` with a page where the customer can pay by hand, and doesn't count toward the provider's breaker.
- **`mode` is null until the keys are set.** Every method then fails as `auth`, and Voice says that payments aren't set up yet.

The suite has four optional features: `renewals`, `disputes`, `failures` and `signed-time` (Authorize.net signs no time).

### Q287. How does another product charge its own AI work?

**Design.** docs/design/billing-design.md, section 10: `POST /v1/billing/holds`, `/holds/{id}/settle` and `/release`, "A trusted product charges credits for its own AI work", for "a platform client".

**Reading.** The same server and the same permission as the enrolment (Q285): `voice.enrolments.manage`, in an organization of `VOICE_PRODUCT_ORG_IDS`, and only for an organization that product enrolled. The body names the business's organization. The permission's text in the kit speaks of opening accounts only: it is told to one server of ours, and a change of the text would be a new version of the token spec.

- **Hold, then settle or release** (`ProductHolds`, `src/domains/product-holds.ts`), as our own calls and texts do, so a business never ends below zero and two products can't spend the same credit. All that is asked for is held, or nothing: half a page text is no use.
- **The product says what the work costs**, in credits and to the thousandth, because only it knows its work. Voice has no price list for it. One hold takes `PRODUCT_HOLDS.MAX_CREDITS` at most, so a mistake over there can't empty an account at once.
- **It says what the credits were for** in words the business reads in its credit history (`note`), and nothing about the business's customers.
- **Nobody said how it ended:** the credits come back at `expires_at`. The product may still settle after that, and then gets what is there. Work that was done is paid for where it can be, and the balance stays at zero or above.

## Open items

Decisions still to take, with the entries they touch and who takes them.

- Q9, Q244: the trunk termination password is W1-CRED's, through `TerminationSecrets` in a table of its own (briefs Q7). W1-CRED implements it and its rotation job; W1-FAIL's `drv ops prepare` and W2-DIAL call it: the integrator, in their briefs.
- Q5: `calls.credential_version`, and each dialled leg's carrier credential ID and version: change requests to F2.
- Q12: the recording job's 24-hour give-up, which the design doesn't give: Yuri to confirm it, then a constant (the integrator).
- Q12: whether the engine renders clips (`renderClip`) or a speech dependency with two adapters does: Yuri.
- Q3, Q8, Q12, Q172: Telnyx after phase 0: a credential change request for its public-key webhooks, per-number forwarding on failure, and an equivalent of `registerOutboundNumber`: W3-TX, with W1-SAFE for the forwarding.
- Q12, Q25: what phase 0 confirms (20.1 row 1; P0-2): `question.text`, how GPT-Live's MCP client treats `isError`, `structuredContent` and `outputSchema`, and `/tools/{name}` answering HTTP 200: the integrator, folding phase 0's recordings into the fakes (P0-2).
- Q12: which `VendorFailureKind` each SIP code before ringing maps to, in a `failed` LegProgress's `failure` (`src/domains/dialer.ts`), since VoiceEvent `failed` and CarrierEvent `call.status` carry only `sipCode`: W1-RUN, W1-SETUP and W2-DIAL.
- Q12: 9.2's table covers a busy or no answer only after ringing, and the reading treats one before ringing the same way. Which codes before ringing are the callee's answer is also open: 408 and 487 can follow a route that timed out or the dialer's own hang-up: Yuri, with W2-DIAL.
- Q12: how the dialer gets W2-VM's clips (the outbound opening for `SessionPlan.greeting.fixtureUrl`, the voicemail recording for `DialTask.voicemailAudioUrl`): W2-DIAL and W2-VM.
- Q172: whether a caller name over a carrier's CNAM limit is cut or refused: W2-CID and the carrier adapters, after phase 0.
- Q74: whether quota alerts are throttled, and through which channel they go: W1-CRED.
- Q270: `placeProbeCall` and `probeCallStatus` in the Twilio adapter: W1-TW. In the Telnyx adapter: W3-TX.
- Q273: how an erased person's appointments look in the API: no contact (`contact_id` may be null, a one-time change before production) or the old contact ID with nothing behind it. Then AppointmentService's part of the step that erases a person: Yuri, then the integrator.
- Q48, Q242: `voice.calls.manage` in the kit's permission catalog and on its organization lookup's `call_readers`: W1-KIT. Refusing outbound-setting changes on `PATCH /v1/org` under `DR-Act-As`: W1-API.
- Q56: whether the kit's user IDs match Voice's: W1-KIT.
- Q67: whether `ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT` moves into the Twilio adapter: the integrator.
- Q68: the 7-day past-due grace, until 14.10 confirms it: Yuri.
- Q21: whether an outbound call may give the organization's hours, services and knowledge (`getOrgHours`, `getServices`, `searchKnowledge`) before `confirm_subject` succeeds, which 11.3 read literally rules out and the catalog refuses with `not_verified`: Yuri.
- Q131: whether a call's verification checks are limited at all, which the design doesn't ask for (its IN-5 sets no limit and its verifyCaller returns only `verified`), then the number (`CallerVerificationOptions.attemptsPerCall`, read as 3) and the `attempts_left` output: Yuri.
- Q134: whether the words that confirmed the subject are kept as proof at all, which the design doesn't ask for (11.3 only requires the check), then how long (suggested: the transcripts' retention): Yuri.
- Q232: the limit of attempts skipped because every route failed (`OUTBOUND_RETRIES.ROUTE_FAILED_SKIPS_PER_TASK`, read as 3), which the design doesn't give (review item 38): Yuri.
- Q233: what counts as written consent for selling to a US number (review item 40): Yuri.
- Q237: whether texts and transfers are refused when nothing is left to pay for them (review item 94): Yuri.
- Q239: the PIN lock (5 wrong entries in a row), the PIN length (4 to 8 digits), the cap of 5 texted codes per contact in 24 hours, and the country and opt-out checks on texted codes (review items 92 and 95): Yuri.
- Q240: an organization setting that turns reminder calls on for phone bookings (review item 93): Yuri.
- Q241: the staff email (10.4 "Staff emails") and the `change_requests` field: W1-APPT, with W1-API for the field. `call_readers` on the kit's organization lookup: W1-KIT.
- Q243: W1-API implements `PeopleDirectory` (its people lookup cache) and passes `peopleDirectoryContract` on Bun and Node 24, which its 20.5 card doesn't list; W1-CRED, W1-LIM and W1-APPT find whom to email through it: the integrator, in their briefs.
- Q193: whether tasks wait through a past-due pause, a suspension or a new outbound terms version (the reading), or end `not_callable` as the other feature reasons do: Yuri.
- Q155: test numbers in the 976 exchange, which can't be in the fictional range: the integrator.
- Q153: how opening hours read on a day the clocks skip or repeat a time. One rule is now stated and tested for both services (ends are instants); W1-KNOW and W2-RULES build to it, and the integrator confirms the rule.
- Q158: which `free` reason countCall gives when several apply: W1-LIM.
- Q163: a `TaskService` method to cancel a campaign's tasks: W5-CAMP, by change request.
- Q174: the `call` parameter on Out-B status URLs, and the credential check before reporting an early status: W2-DIAL and W1-SETUP, with W3-TX.
- Q175: where the kit keeps its copy of `spec/kit-token.json`, and how a spec change reaches it: the integrator and W1-KIT.
- Q178, Q191: W1-KNOW sets the `kb_docs` file prefix with `uploadFolder` and releases the upload in deletion step 1's transaction, and no foreign key points at `uploads`: W1-KNOW and W1-API, with W1-UPL.
- Q179, Q181, Q183: W1-UPL's cleanup deletes rows before objects (and its own test covers it), whether `/complete` refuses an expired upload, and the `file_name` column on `uploads`: W1-UPL.
- Q177: W1-UPL implements `UploadService` (get, attach, release, liveKeys) and passes `uploadServiceContract` on Bun and Node 24, which its 20.5 card doesn't list; likewise W1-API for `ContactService` and W2-DIAL for `DialerProgress`: the integrator, in their briefs.
- Q182: where a greeting's converted clips are stored: W1-API and W1-KNOW.
- Q186: W1-API skips attach when an agent is saved with its current greeting: W1-API.
- Q187: Voice's ID generator stays within the key helpers' alphabet: F2.
- Q189: W1-UPL's suite driver seeds uploads at a past createdAt, and gives uploadRows and storedKeys or lists stored-rows and storage in skip: W1-UPL.
- Q192: who runs the organization purge and how it deletes each package's rows, `uploads` included: the integrator, with W1-API.
- Q196: a managed account's call limit, which the operator sets with its allowances (`BillingAccountEffect.callLimitSeconds`): W1-LIM stores it, and the operator sets it through W1-LIM's `PUT /v1/ops/billing/accounts/{org}/managed`; no Wave 1 screen does (W1-UI's card has none). Whether the host's deploy drain allows a 30-minute call (9.3): W1-INFRA, back to Yuri if it doesn't.
- Q199, Q202: sending each text through the carrier and account that hold its number, and keeping it for later while that carrier or the organization's own account can't be used: W1-TW and W1-APPT. Holding an organization's outbound tasks while `credentialFor` throws `OwnCarrierUnavailableError`: W2-DIAL. Telling the owners when the breaker on an organization's own carrier account opens: W1-FAIL, with W1-CRED. Matching an engine-dialled call's trunk to its caller ID: W2-DIAL and W2-CID. A shared sender number for codes (review item 25): Yuri.
- Q200: what Ultravox and ElevenLabs sign and offer (a signed time, mid-call instructions, hang-up, transfer, recordings, a no-storage setting), in the fallback smoke tests (review item 2): the integrator, with P0-1.
- Q201: how GPT-Live delivers the notice: W1-OA and W1-SETUP.
- Q198: the deployment setting behind `vendorStoresConversation`: W1-SETUP, after phase 0.
- Q265: a status URL on the verification codes W1-APPT texts, so a segment count the carrier gives only later is settled: W1-APPT.
- Q204: keeping the operator keys out of every role but the one a super admin assigns, in DevResponse's organization only: W1-KIT. Voice's setting for that organization's kit ID: F4.
- Q205: refusing a Voice token for an impersonated session: W1-KIT.
- Q234: reporting the error behind a `not_arranged` callback to the log and the error tracker: W1-APPT.
- Q235: the `paid_until` column of `billing_accounts` for `BillingAccount.paidUntil`: F2, by change request; W4-BAPI's `billing.reconcile` fills it.
- Q246, and the review of W1-FAIL's first pull request: what each switch does besides moving the binding (7.3, "What switching on a fallback does"). W1-FAIL calls an `effects` hook after every switch commits and pages when one fails; the integrator wires the implementations: the trunks' origination order through `ensureTrunk` for `voice.inbound` (Q8), the route order for `voice.outbound` and `outbound.routes` (W2-DIAL), and the re-embed for `embeddings` (W1-KNOW). Paging the operator when 429s affect inbound calls, and a breaker per outbound route that W2-DIAL can read (`BreakerState` has only `orgAccountOpen`): the integrator, before W2-DIAL's brief.
- Q248: W1-FAIL passes the credential's version to `reportFailure`, and W1-CRED ignores a report for a superseded version. Q247: the jobs that keep an organization's texts and outbound calls waiting treat `unreadable` like `account_open` (W1-TW, W1-APPT, W2-DIAL).
