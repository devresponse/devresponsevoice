# W1-SUPA: Email and LLM adapters

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-SUPA "Email and LLM adapters" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-supa-adapters, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-SUPA reads" in docs/briefs/W1-SUPA.md; and
design section 7.1 in docs/design/devresponse-voice-design.md. Read nothing else of the design
unless a question forces you to.
You own: packages/adapters/email-ses/, packages/adapters/email-postmark/,
packages/adapters/llm-openai/ and packages/adapters/llm-anthropic/. Write nowhere else. Need a
contract change? Open a contract change request.
Build: Mailer × 2 (Amazon SES, Postmark) and TextModel × 2 (OpenAI, Anthropic).
Done when: mailerContract passes for each mailer and textModelContract for each text model, on Bun
and Node 24; automatic failover between each pair works with the fakes; plus the definition of
done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains: in CI each adapter talks to
an HTTP-level fake of its vendor in its own test/ folder, never to the vendor.
Record anything the design doesn't answer in the QUESTIONS.md of the adapter it concerns, choose
the most conservative reading, and flag it in the pull request.
```

## The contracts W1-SUPA reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites") |
| `src/vendors/mailer.ts` and `src/vendors/text-model.ts` | The two interfaces: `Mail` and `Mailer`; `TextRequest` and `TextModel`, with its `vendor` |
| `mailerContract` in `src/suites/mailer.ts` and `textModelContract` in `src/suites/text-model.ts`, with `src/suites/instance.ts` | The suites each adapter passes, their drivers, and the features a run may skip (`MailerFeature`, `TextModelFeature`) |
| `src/fakes/mailer.ts`, `src/fakes/text-model.ts`, and how `test/supporting.test.ts` runs the suites against them | What passing looks like, and drivers to copy from |
| `src/vendors/errors.ts` | `VendorError`, `VENDOR_FAILURE_KINDS` and `failureKindForStatus`: the failure kinds `check()` and every call report |
| `CredentialBinding` and `AdapterOf` in `src/vendors/dependency.ts`; `CredentialResolver`, `Secret`, `OpenAiCredential` and the default credential IDs in `src/vendors/credentials.ts`; `FakeCredentialResolver` in `src/fakes/credentials.ts` | How the OpenAI text model is bound to an organization's own key, an exact credential, or the operator's default (Q4, Q17) |
| `FakeAdapterLookup`, `fakeBinding`, `FakeHealthRecorder` and `FakeFailover` in `src/fakes/adapter-lookup.ts`, and the email switch tests in `test/adapter-lookup.test.ts` | The automatic switch your pair test runs through (7.3): the breaker on the live adapter opens and new work moves to the next Ready one |
| `QUESTIONS.md` entries Q4, Q6, Q13, Q17, Q79, Q80, Q81, Q85, Q86 and Q194 | The readings the suites test: bindings (Q4, Q17), checks (Q13, Q80), skipped features (Q79), sandbox runs (Q81), what `json` promises (Q85), idempotency keys (Q86), and `quota` read from the error body whatever the status, never reported as `rate_limited` or `invalid_request` (Q6, Q194) |

## Notes for this repository as it is today

- **The folders don't exist yet.** Each adapter is its own package, named in `workspace-layout.json` (`@devresponse/voice-adapter-email-ses`, `@devresponse/voice-adapter-email-postmark`, `@devresponse/voice-adapter-llm-openai` and `@devresponse/voice-adapter-llm-anthropic`), of kind `adapter`: it may import the contracts, `packages/core` and the test API, and is the only kind of package that may import a vendor SDK (`vendorSdks` there lists `@aws-sdk/*`, `postmark`, `openai` and `@anthropic-ai/*`). An SDK is optional: plain `fetch` is fine. Any library you choose has an exact version at least 24 hours old and runs on Bun and Node 24 without `Bun.*` (AGENTS.md, "Dependencies").
- **IDs.** Name the adapters `ses`, `postmark`, `openai` and `anthropic`, the vendor part of each folder's name. An adapter's `id` is the ID it is registered under (`AdapterFactory` in `packages/jobs/src/lookup.ts`), and the first rows of `vendor_bindings` use these IDs (`docs/briefs/QUESTIONS.md` Q8).
- **Wiring.** Each package exports a factory that takes its settings and gives the adapter. The integrator registers the factories in `apps/server` (packages/jobs README, "The adapter lookup") after your merge. Your pull request shows the call.
- **Whose key.** The OpenAI text model reads no key from the environment: it is given a `CredentialResolver` and uses `credentialFor(orgId, 'openai')` at each request when bound to `{ orgId }`, exactly the credential when bound to `{ credential }`, and `byId('env:openai')` when unbound (Q17). Send what the credential carries: its key, and its `projectId`. W1-CRED builds the resolver; use `FakeCredentialResolver` in tests. Anthropic has `vendor: null`, holds no organization credential and ignores any binding. The mailers have no `vendor` at all: they send from the operator's accounts.
- **Settings.** The keys of SES, Postmark and Anthropic, SES's region, the sender address and each text model's model name are declared in the adapter's own `src/env.ts` (AGENTS.md rule 4), for the edge and the runner, never the parser. One package owns each variable (`checkEnv` refuses a name two packages declare), so name each with its vendor, such as `SES_FROM` and `POSTMARK_FROM`, never a shared `EMAIL_FROM`. For the same reason, give the AWS SDK its keys from your own settings rather than letting it read `AWS_*` variables, which W1-CRED's KMS adapter may use with other keys. `bun run smoke` starts every role with none of your settings, and a fallback has no keys until it is made Ready. So a missing setting must not stop a role from starting: the adapter's `check()` fails with `auth`, naming the setting. Record this reading. Choose each text model's default model from the vendor's current models, for short summaries and translations (7.1 "LLM jobs"), and record your choice for Yuri.
- **Errors.** Every call and `check()` throws a `VendorError` of the right kind. Read the vendor's error body, not only its status: an exhausted account or credit is `quota` whatever the status, such as Anthropic's 400 for a spent credit balance or a 429 that names the quota, while a plain rate limit is `rate_limited` (Q6, Q194). `check()` makes one read-only request, such as listing models or reading the account or server, and keeps no failure state (Q13, Q80). Check each vendor's current error codes and endpoints in its API reference.
- **Mail.** `send` sends exactly what `Mail` says: every address in `to`, the text part, the HTML part when there is one, `replyTo`, and `tag` where the vendor has tags or headers for it. A repeated `idempotencyKey` always resolves, and a failed send doesn't use up its key (Q86). If a vendor has no idempotency keys, list `idempotency-keys` in the run's `skip`, say so in the pull request, and record how the key is handled instead.
- **Text.** `complete` sends `system`, `prompt`, `maxOutputTokens` and `temperature`, aborts at `timeoutMs` with a `timeout` failure, and maps `format: 'json'` to the vendor's JSON mode where it has one (Q85: the caller still validates the answer). Log `purpose` for costs, never the prompt: it holds callers' words.
- **The pair test.** "Automatic failover between each pair" is tested in each adapter's own `test/` folder, because an adapter may not import another adapter. Register your adapter over its vendor fake in a `FakeAdapterLookup` with a `fakeBinding('email', …)` or `fakeBinding('llm.jobs', …)` in `auto` mode, with the contracts' `FakeMailer` or `FakeTextModel` standing in for its partner. Send work through `FakeFailover`: when your live adapter's vendor fake keeps failing, the breaker opens and new work goes to the partner; when your adapter is the fallback, new work reaches it after the partner fails. The integrator checks the real pairs after wiring them in `apps/server`.
- **Tests.** No vendor key may be in GitHub (AGENTS.md, "Where keys live"), and CI runs only Postgres. So each adapter's suite runs in CI against an HTTP-level fake of its vendor in the adapter's `test/` folder, built from the vendor's API reference: take the vendor's base URL or `fetch` as an option so a test can answer for it. Skip only a feature that fake truly can't give, and say in the pull request which features ran.
- **Live runs.** Running each suite against a real sandbox (README "Contract suites"; Q81) waits for the protected GitHub environment that only Yuri creates. Until then, each adapter's README gives the command that runs its suite against a sandbox with keys from the shell, for the operator.
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch. Build a made-up key, token or signing secret at run time from short parts, and never commit a vendor's published test-vector secret (the first batch lost a pull request to one).
- **Required settings.** A variable your `env.ts` makes required fails the smoke, roles and image checks until `apps/server/check-env.json` has a made-up value for it, which only the integrator can add. Prefer optional settings, with a call that fails `auth` naming the missing one; if one must be required, give its placeholder in your README and pull request, and tell the integrator.
