# Questions: the briefs

Questions the design didn't answer while the integrator filled in and corrected the briefs after the review of 5 December 2026, with the reading chosen (AGENTS.md rule 9). The integrator or Yuri can overrule any of them.

### Q1. Must an agent read all of `packages/contracts`?

**Design.** The template in 20.8 says "Read first: AGENTS.md, packages/contracts (all), and design sections \<list\>". The package as merged is about 59,000 lines, most of them other interfaces' fakes and suites, and its README ("What to read") says not to read it whole (review defect 45).

**Reading.** The template here and every brief name the contracts files and the `QUESTIONS.md` entries the package needs, after the contracts README. This differs from the design's template on purpose. The design itself is not edited here: the wording proposed for 20.8 is "Read first: AGENTS.md, packages/contracts/README.md and the contracts files your brief lists, and design sections \<list\>", and it waits for Yuri's approval of a design change.

### Q2. What may P0-1 write outside `phase0/`, and what does "fixtures the fakes can replay" ask for?

**Design.** 20.2 gives P0-1 `phase0/`. The P0-1 card asks for "a traffic recorder that saves every webhook and sideband message as fixtures for the fakes". The P0-2 card has the integrator update the fakes in `contracts/` from the recordings. The fakes are in-memory implementations with test controls and load no file. The first brief said "Write nowhere else" and also asked for fixtures "the fakes can replay" (review defects 23 and 60).

**Reading.** P0-1 writes only in `phase0/`, with one exception that is already used: the `"phase0"` line in the root `workspaces` list (root `QUESTIONS.md` Q7). P0-1 never edits `packages/contracts`. "Replay" means that `phase0/src/replay.ts` returns a recording as the contracts' own types (`RawRequest`, `VoiceEvent`), which a test passes to a fake through the fake's test controls. Folding recordings into the fakes is P0-2, done by the integrator in a contract change request. The recording format, its folders and what is removed before anything is written are in `phase0/QUESTIONS.md` Q1 to Q3 and Q15, and the brief repeats the rules.

### Q3. Where may the keys for the phase 0 scripts be kept?

**Design.** The P0-1 card says nothing about keys. AGENTS.md says never to commit secrets. The design does not say whether a real key may be stored in GitHub, where every agent that can push a branch could read it.

**Reading.** Decided by Yuri on 8 December 2026 (review item 7): phase 0 keys stay only on the computer that runs the scripts, in `phase0/.env.local` or the shell. Production keys live only in the hosting platform's secret store. The only real keys GitHub may ever hold are test keys with a spending cap, in a protected GitHub environment that only `main` can read, which Yuri creates; until it exists, no real key goes into GitHub in any form, and no workflow uses one. AGENTS.md ("Where keys live") and the P0-1 brief say so.

### Q4. Do the F2 and F4 briefs ask for the fields the review proposed?

**Design.** The contracts already use three values on a managed account that design 14.6 and 14.7 give no column or route field for: the "may go past the allowance" switch (contracts `QUESTIONS.md` Q128), the outbound level and the per-call limit (Q65). The review also proposed other additions to design 8 and 10.4, each waiting for an answer from Yuri.

**Reading.** The F2 and F4 briefs ask only for what the design and the merged contracts require today. They do ask for the two credential columns of contracts Q5, which the review found do not depend on any answer. The F2 brief also asks for the columns and the table that the contract fixes after the review need (its request 4: contracts Q232, Q233, Q235, Q239 and Q241), because the merged contract suites already require the stored values. Yuri decided Q241 on 8 December 2026 (review item 21), and the other readings still await Yuri's answers. Yuri decided the per-call limit the same day (review item 47): design 14.3, 14.6 and 14.7 now carry it, so the F2 brief puts it in the spec for `billing_plans` and `billing_accounts`, and the F4 brief declares it on the catalog's plans and on the managed-account route (contracts Q196). The briefs do not ask for the other two managed-account fields or for any other proposed addition: each is an added column or an added optional field, so it can follow as a change request without breaking the frozen schema or the OpenAPI document. Until then calls stop at the allowance for every managed organization, as the merged limits rules have it. This reading awaits the owner's answer to review item 49.

### Q5. Which packages wait for phase 0, and which rows does the P0-1 brief still ask for?

**Design.** 20.1 row 10 says no agent waits for phase 0, and the H1 card opens the Ultravox, ElevenLabs, Telnyx and turbopuffer accounts before Wave 3. The design's principle 3 and its roadmap put the smoke tests of the fallback vendors in phase 0. The review asked Yuri whether to hold the phone-path packages and whether to open the three accounts now.

**Reading.** The build plan stands: the briefs hold no package for phase 0, and the P0-1 brief asks for the fallback vendors' scripts when their accounts are open, before Waves 3 and 4. The integrator does not start the fallback adapters early. This reading awaits the owner's answers to review items 1 and 2.

### Q6. Who builds the `/v1/webhooks` routes?

**Design.** 10.4 lists webhooks ("CRUD; delivery log and replay"), and the catalog declares seven routes for them. W1-EVT's card builds the delivery side ("outgoing webhooks with Standard Webhooks signatures, 72-hour retries and a payload copy per delivery") and owns `webhook_endpoints` and `webhook_deliveries` (packages/db `SCHEMA.md`), but no card names the routes. W5-API's card gives whatever 501s remain to their owners, assigned by the integrator. Phase 5 of the roadmap is when customers get outgoing webhooks (17).

**Reading.** W1-EVT builds the seven routes in Wave 1, because it owns both tables and its delivery tests need endpoints. When customers see them is still the roadmap's phase 5 (17). Under `DR-Act-As` they stay read-only (contracts `QUESTIONS.md` Q242).

### Q7. Who keeps a trunk's termination password?

**Design.** 7.3 gives trunks termination credentials, and 12 rotates them monthly. 8 gives `trunks` no column for a password. Contracts `QUESTIONS.md` Q9 has `drv ops prepare` and a monthly rotation job make the password, kept envelope-encrypted with the `KeyWrapper`, and leaves open whether W1-CRED or W1-FAIL owns it (review finding V01). 6.2 lists no rotation job.

**Reading.** W1-CRED owns it, because it already owns the `KeyWrapper` and every other stored secret (7.5). It keeps the password in a table of its own keyed by trunk, encrypted as an envelope, never in a `trunks` column; it builds the rotation job (at least every `TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS` days); and it proposes, by contract change request, the interface through which `prepare` (W1-FAIL) and `ensureTrunk` store a new password and the dialer (W2-DIAL) reads it back. Nothing dials out through a termination before Wave 2, so the change request comes first and the storage can follow in a later pull request.

### Q8. Who writes the first rows of `vendor_bindings`?

**Design.** 7.2 gives each dependency one row, which `adapterFor` reads, and 7.1 and 7.4 give each dependency's adapters and their order. F2 created the table with no rows, and F5's lookup answers `no vendor binding` for a dependency without one. No card writes the first rows.

**Reading.** The integrator does, in a migration in `apps/server/migrations/`, when it wires the adapter lookup into the roles (STATUS.md, F5's row). Each row lists 7.1's whole order, with the live adapter `live` and the others `coded`, and mode `auto`, except `manual` for `carrier.numbers` and `payments` (`MANUAL_ONLY_DEPENDENCIES`). The lookup skips an adapter in the order that no build codes yet, so a later fallback needs no new row; `prepare` (W1-FAIL) makes one Ready. A dependency gets its row once its live adapter is coded, and the insert never replaces a row that exists, so it can't undo a switch. The adapter IDs are those the contracts fix (`EngineId`, `CarrierId`, `BlobStore.id`, `SearchIndex.id`, `DocumentExtractor.id`, `BillingProviderId`) and, where the contracts leave them open, those the briefs name, such as `openai`, `cohere` and `voyage` for embeddings (W1-SUPB). W1-FAIL's tests write their own rows.
