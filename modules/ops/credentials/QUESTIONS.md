# Questions: organization credentials (W1-CRED)

What the design and the contracts left open while building `modules/ops/credentials` and `packages/adapters/kms-aws`, with the reading taken (AGENTS.md rule 9). The most conservative reading was chosen each time; the integrator or Yuri can overrule any of them.

### Q1. Is `route_token` unique across every row?

**Design.** SCHEMA.md gives `credentials` one row per version and `UNIQUE (route_token)`. Contracts Q73 keeps the same route token on every version, so the vendor's webhook keeps working.

**Reading.** Both can't hold. The migration makes the token unique among current versions (`WHERE superseded_at IS NULL AND removed_at IS NULL`) and indexes it for every version. Tokens are 192 random bits (`rt_…`), so no two credentials share one. SCHEMA.md (F2's spec) should say so: for the integrator.

### Q2. Are repeated quota alerts throttled, and through which channel does the operator hear? (contracts Q74, left to W1-CRED)

**Reading.** Every `reportFailure`, `auth` or `quota`, writes an error log line for the operator, `credential refused by its vendor`, with the credential's ID, organization, vendor, kind and the vendor's message cut to 300 characters, never a key. A refused key also raises `credential.invalid` (10.5), which reaches the operator stream. Owners are emailed about trouble (a refusal, `quota`, and `carrier_waiting` when their own carrier account's breaker opens, Q12) at most once per `ORG_CREDENTIALS.RECHECK_INTERVAL_MS` (a day) per credential and notice, recorded in columns of our own, `invalid_told_at`, `quota_told_at` and `carrier_told_at`; and the email job runs with policy `exclusive`, keyed by credential and notice, so a burst of failures queues one email (integrator's review of PR #28, item 6). A key that flaps between refused and valid therefore emails once a day. The operator's log line is never throttled. The reason: the account's breaker already moves the work to the default (Q6), and a probe after each breaker period would otherwise email the owners every few minutes. W1-OPS pages on the log line (13.4); naming another operator channel is W1-OPS's.

### Q3. How does the local key wrapper know it must not run?

**Design.** 7.5 wraps data keys with AWS KMS. The brief asks for a local wrapper for development that "must never run in production", and to record how it knows.

**Reading.** The image sets `NODE_ENV=production` in every deployment, staging included (Dockerfile). `LocalKeyWrapper` and `localKeyWrapperFromEnv` throw `LocalWrapperRefusedError` when `NODE_ENV` is `production`, so the role refuses to start with it. It runs only from a checkout: development, tests and CI. `CREDENTIALS_KEY_WRAPPER` (default `kms`) says which wrapper the composition root builds; `local` also needs `CREDENTIALS_LOCAL_KEY`. A row names the key that wrapped it (`key_ref`, `local:…` or a KMS key ARN), so rows written by the local wrapper never unwrap with KMS, and the reverse.

### Q4. What are the defaults of Ultravox, ElevenLabs and Telnyx?

**Design.** 7.5 names seven variables, for OpenAI and Twilio, and says the three fallback vendors "follow the same pattern once they are coded". The resolver suite asks `credentialFor` for every vendor's default (`env:telnyx`).

**Reading.** `ULTRAVOX_API_KEY`, `ELEVENLABS_API_KEY` and `TELNYX_API_KEY`, each with an optional `…_WEBHOOK_SECRET`, optional until those adapters are Ready (phase 3). Without one, `credentialFor` for that vendor throws an error that names the missing variables: nothing calls it before the adapter is Ready.

### Q5. Is a key refused on save an alert?

**Design.** 7.5 "On failure" alerts owners and the operator when a vendor refuses an organization's key. It doesn't say whether a key that fails its first check, on save, counts.

**Reading.** No alert and no `credential.invalid`: the person who saved it gets the answer at once (`status: invalid` in the `PUT` response), and the owners get the "saved" email. A key that was valid and is refused later (`reportFailure`, the daily re-check, `…/verify`, `…/recheck`) raises both, once per turn to invalid.

### Q6. Does `quota` change the status?

**Reading.** No (contracts Q5, Q6): the credential stays `valid`, every report is an alert, and the account's breaker, opened by W1-FAIL at the first `quota` failure, moves work to the default. A re-check is also queued at once after either failure (7.5 "Re-checked daily, and at once after a failure"); for `quota` it normally passes and changes nothing.

### Q7. How do routes and jobs reach the service?

**Design.** Routes and jobs are discovered as module exports (AGENTS.md rule 4), so they can't take arguments, and Wave 0 named no way for them to reach the database or another package's service.

**Reading.** The integrator's convention (apps/server Q5): routes call `services(c)` and jobs `jobServices(job)`. The package exports `createKeyWrapper` (the `keys` service) and `createOrgCredentials` (the `credentials` service), each taking what it needs as options. Its own routes and jobs need the management methods the `CredentialResolver` interface leaves out, so `orgCredentials(services)` reads `domain(services, 'credentials')` and refuses, as a 500, anything but an `OrgCredentials`. W1-FAIL's `BreakerState` is not a `Services` key, so the server passes it to the factory.

### Q8. What does `PUT /v1/credentials/twilio` store as the API key pair?

**Design.** `TwilioCredential` has an account SID, an API key SID and secret, and the auth token (7.5). The catalog's `TwilioCredentialPut` takes `account_sid` and `auth_token` only.

**Reading.** The account SID and auth token serve as the API key pair too (`apiKeySid = account_sid`, `apiKeySecret = auth_token`): Twilio accepts both pairs alike for its REST API. Asking for an API key would need a catalog change (F4's): for the integrator. The account SID must be `AC` and 32 hexadecimal digits, or the answer is 422.

### Q9. Is `project_id` required on `PUT /v1/credentials/openai`?

**Design.** The catalog marks it optional. 7.5 "Trunks": an organization's own OpenAI project needs its own trunk, "because the project ID is in the SIP address", and `OpenAiCredential.projectId` is required.

**Reading.** Required: without it the key can't be used for calls, so the answer is 422 `invalid_input`. Making it required in the catalog is F4's.

### Q10. How does an owner give the OpenAI webhook secret and learn the route token?

**Design.** 7.5 "Webhooks": the owner adds `https://<edge>/hooks/openai/{route_token}` in their project and pastes the `whsec_` secret into the Voice UI. Until then the credential stays `unverified` (contracts Q5), so `credentialFor` never returns it.

**Reading.** The catalog's `Credential` response has no route token and `OpenAiCredentialPut` has no webhook secret. The response's `public` map now carries `route_token` and, for the API-key vendors, `webhook_secret: set | missing`, which fits the declared schema. The secret can't be given through the API yet, so an organization's own OpenAI key stays `unverified` and every call uses the default: safe, but the feature can't be used. Needed, from F4 by change request: an optional `webhook_secret` on `OpenAiCredentialPut` (the service already takes it, and keeps the current one when it is left out). For the integrator.

**Decided (integrator, Check 1, 9 December 2026).** `OpenAiCredentialPut` takes an optional `webhook_secret`: `whsec_` and at least 16 more characters with no spaces, the form of the operator's `OPENAI_WEBHOOK_SECRET`, or the answer is 422. Left out, the version saved before keeps its secret, as the service already did. With the secret the key is checked at once and becomes `valid` when the vendor accepts it; the response never shows the secret, only `public.webhook_secret: set`. The route token comes first, from a save without the secret, since the webhook's URL holds it. The Voice UI's credentials screen needs a field for it (W1-UI).

### Q11. Does every save and removal email the owners?

**Design.** 7.5 "Access": "every organization owner is emailed".

**Reading.** Yes: one email per save (`credential.saved`) and per removal (`credential.removed`), through the `credentials.notify_owners` job, which names no person and shows no part of the key. The email says to check the organization's audit log. Writing the audit log row for each `/v1/credentials` write is W1-API's, which writes the log for every `/v1` write (SCHEMA.md `audit_log`).

### Q12. The hand-off with W1-FAIL when the breaker on an organization's own carrier account opens (contracts Q202)

**Decided (integrator, review of PR #28, item 2): W1-FAIL detects, W1-CRED tells.** W1-FAIL detects the breaker opening on an organization's own carrier account (`HealthAccount` of kind `org` on a dependency of `CARRIER_VENDORS`). A quota failure reaches `reportFailure(credentialId, 'quota', reason)`, which alerts and emails. For any other opening (5xx errors, timeouts), the integrator forwards W1-FAIL's `alerts.breakerOpened` to `OrgCredentials.carrierWaiting(credentialId, reason)`, which logs `organization's own carrier account is not answering` for the operator and queues the `carrier_waiting` email, at most once a day per credential (Q2). It ignores the operator's defaults, vendors that aren't carriers and a credential that is no longer current, and never throws. This package never reads breakers' history itself: it reads `BreakerState.orgAccountOpen` for each `credentialFor`.

### Q13. When are superseded and removed versions deleted?

**Design.** Contracts Q5: a superseded version stays readable "until every call and leg that started on it is final and its recording is stored". Q73: `DELETE` makes every version unreadable at once; whether it should wait for calls still on it is open for Yuri.

**Reading.** Nothing is deleted yet: superseded and removed versions stay encrypted in the table, and `byId` answers null for a removed credential, as Q73 reads. Purging them needs to know when the calls on a version are final (W1-RUN, W1-SETUP); a purge job follows in a later pull request, with that question. Until then a removed key's ciphertext stays in the database and its backups, unreadable without KMS.

### Q14. The trunk termination password (briefs Q7)

**Reading.** W1-CRED owns it. Its interface is proposed by a contract change request in a separate pull request (packages/contracts only), before any storage: a `TerminationSecrets` service that `prepare` and `ensureTrunk` store a new password through and the dialer reads back, kept envelope-encrypted in a W1-CRED table keyed by trunk, rotated at least every `TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS` days. Nothing dials out through a termination before Wave 2. The interface merged as contracts Q244 (PR #33); the store is `TerminationStore` (`src/termination.ts`, Q19).

### Q15. LISTEN without a driver

**Design.** 7.5: `NOTIFY credentials_changed` clears every process's cache. LISTEN needs a direct connection, and a domain package may reach the database through Kysely only (workspace-layout.json), which can't LISTEN.

**Reading.** The package sends `pg_notify('credentials_changed', <org_id>)` in the transaction of every change. `watchCredentialChanges(notifications, onChange)` listens through the server's `Services.notifications` (packages/db: the process's one direct connection outside the pool, which reopens by itself), clearing one organization per notification, and everything at start and on each reconnect. The package's own connection loop (`listenForChanges`) is gone: the integrator's review of PR #28 (item 1) found it multiplied its retries and leaked connections. The package's tests drive it with packages/db's `FakeNotifications`; a test of real LISTEN is packages/db's.

### Q16. How do two rotations of one trunk's termination password stay apart?

**Design.** 7.3 and 12: termination credentials, rotated monthly. Contracts Q244 gives `TerminationSecrets.issue` and `activate` around `Carrier.ensureTrunk`, and says nothing about two callers at once. If `drv ops prepare` and the rotation job interleave (A issues v2, B issues v3, B's `ensureTrunk` lands, then A's), the carrier holds v2's password while v3 is active, and every engine-dialled call through that trunk fails authentication.

**Reading (the conservative one).** Rotations of one trunk are serialized in the store itself, so no caller can get it wrong. `issue` locks the trunk's row (`SELECT … FOR UPDATE`) and refuses, with `TerminationRotationBusyError`, while a waiting version issued less than 10 minutes ago exists: another rotation is in progress, and the caller retries later. A waiting version 10 minutes old or more is a rotation that crashed between `issue` and `activate`, and is replaced. `activate` accepts only the current waiting version, so the crashed rotation's late `activate` is refused. The rotation job also runs with a singleton key per trunk, so it never races itself. The 10 minutes (`TERMINATION_ROTATION_LEASE_MS`) are this package's choice: much longer than `ensureTrunk` takes, short enough that a crash delays the next rotation only briefly. The lock is a transaction-scoped advisory lock on the trunk, since the first `issue` of a trunk has no row to lock. Built in `TerminationStore` (Q19).

### Q17. Which version does `reportFailure` mark invalid?

**Design.** 7.5: a vendor refusing an organization's key makes it `invalid`. `CredentialResolver.reportFailure(id, kind, reason)` (contracts) passes the credential's ID and no version.

**Reading.** The current version is marked, the only one `credentialFor` hands out. So a call that started on an old version and is refused after the owner saved a new key marks the new one invalid, until its next check (at once, since a refusal queues a re-check) turns it valid again; the owners may get one needless email. Open, for the integrator by contract change request: `reportFailure` given the credential's version, so a refusal of a superseded version changes nothing (integrator's review of PR #28, item 8).

**Decided** (contracts Q248). `reportFailure(id, kind, reason, version?)`: a report naming a version the owner has replaced since changes nothing and alerts no one; a report for the current version, or with no version, marks the current one as before. W1-FAIL passes the version of the credential its call used.

### Q18. What does `credentialFor` throw when an organization's own carrier credential can't be read?

**Design.** Contracts Q202: an organization on its own carrier account never gets the default; `OwnCarrierUnavailableError` carries a `reason` of `invalid`, `unverified` or `account_open`. Nothing covers a key that can't be decrypted (KMS down, a damaged row).

**Reading.** A plain `Error` naming the organization's carrier, with the cause attached and an operator log line `credential could not be read`; its work waits, as for the other reasons. Not a `VendorError`, so the carrier's breakers don't count it. Open, for the integrator by contract change request: an `unreadable` reason on `OwnCarrierUnavailableError`, so callers can treat it like the others (integrator's review of PR #28, item 10).

**Decided** (contracts Q247). `OwnCarrierUnavailableError` with reason `unreadable`, the cause logged with the operator line `credential could not be read`; the organization's carrier work waits, as for `account_open`. Still not a `VendorError`. An organization's own OpenAI key that can't be read still falls back to the defaults (7.5), logged.

### Q19. The termination password store, and what it leaves for later

**Design.** Contracts Q244 (`TerminationSecrets`), briefs Q7, 7.3 and 12.

**Reading.**

- `TerminationStore` keeps one row per version in `termination_credentials`, a platform table (`voice_platform_table`): a trunk may be the platform's, so there is no `org_id`. The password is sealed with AES-256-GCM under a data key of its own, wrapped by the `keys` service with the context `{ trunk_id, version, purpose: 'voice.termination' }`. A retired version (replaced while waiting, or superseded once a newer one is active) keeps no password. Usernames are random (`vt_` and 20 characters), so they name nothing. Data keys are cached per process, so the dialer's `active` doesn't reach KMS on each call.
- The contract suite's "issuing again before activate replaces the waiting version" issues twice at once, which this store refuses within its lease (Q16). The suite runs with `leaseMs: 0`, and the package's own tests cover the lease. For the integrator: the suite's test could advance the clock past a store's lease (its `clock` feature) so every store runs it unchanged. **Decided** (contracts Q249): the lease and `TerminationRotationBusyError` (with `retryAfterMs`) are the contract's, `TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS`; the suite tests a busy `issue` and moves the clock past the lease, and this store runs it with its default lease.
- There is no `Services` key for it yet. `createTerminationSecrets({ db, keys, now })` is the factory; the integrator adds a `terminationSecrets` key to `DomainServices` by contract change request, for `drv ops prepare` (W1-FAIL) and the dialer (W2-DIAL). **Decided**: `terminationSecrets` is a `DomainServices` key (packages/api-kit).
- The rotation job followed once `trunks` held the trunk's `name` and `termination_credential_ref` (contracts Q250): Q20.

### Q20. The rotation job

**Design.** 12: termination credentials rotated monthly. Contracts Q244, Q249 and Q250; the integrator's steps for the job.

**Reading.**

- `credentials.rotate_termination_all` runs daily at 07:41 UTC and sends one `credentials.rotate_termination` per trunk from `dueForRotation(now)`, oldest first, with the trunk's ID as its singleton key; that job's policy is `stately` (one waiting and one running per trunk), so a run can send its own retry, on top of the store's own lease (Q16).
- Per trunk: read its `trunks` row as the platform; bind the carrier named by `trunks.carrier` to the account `trunks.credential_id` names (`env:<vendor>` is the operator's default); `issue`; `ensureTrunk({ name, termination: { credentialRef: termination_credential_ref, username, password, geo: [...TERMINATION_GEO] } })` and nothing else, so origination and the safety net stay; `activate`.
- A failed `ensureTrunk` can't wait a day (integrator's review of PR #53): the carrier changes the password of the same username first and the list's name and geo permissions after, so a failure at a later step leaves the carrier holding the new password while `active` gives the old one, and every engine-dialled call on the trunk is refused. So a `VendorError` from `ensureTrunk` is retried with the same version within the run, after `ENSURE_TRUNK_RETRY_DELAYS_MS` (2 and 8 seconds): the same spec again writes only what is missing, and the version is activated. If it still fails, the run logs an error (`alert: termination`), leaves the version waiting, and sends the trunk's job again for `TERMINATION_ROTATION_LEASE_MS` plus a minute later, with the same singleton key, up to `ROTATION_RESENDS` (3) times; that run issues a new version (the lease lets it replace the waiting one), so the carrier and `active` agree again within about 11 minutes. After the third, the trunk waits for the daily run.
- Nothing else throws to be retried; each other case waits for the next daily run, which is safe because a password is due at 30 days. A trunk whose `issue` is refused as busy waits. An organization trunk whose own account is not `valid`, or can't be read, waits (contracts Q202). A trunk with no `termination_credential_ref` is skipped and logged. A trunk whose `trunks` row is gone has its passwords forgotten (`remove`): reading this as a deleted trunk whose clean-up missed them.
- The window between `ensureTrunk` and `activate`, in which the carrier already holds the new password and the dialer still presents the old one, is left to the dialer's retry after re-reading `active` (the integrator's note for W2-DIAL). The job keeps the window short by activating straight after `ensureTrunk` resolves, in the same run; it can't close it, since the carrier changes the password of the same username in place. A carrier with two credentials per list could close it (add, activate, then remove the old one), which `TrunkSpec` can't express today.
