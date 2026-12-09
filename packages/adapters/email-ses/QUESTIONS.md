# Questions: SES mailer (W1-SUPA)

Questions the design didn't answer while building the Amazon SES mailer, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. `email-ses` and `email-postmark` share Q1 to Q3.

### Q1. Where does the code the mailers share live?

**Reading.** Each W1-SUPA adapter holds the same `src/http.ts`, and each mailer the same `src/sent-keys.ts`, as W1-SUPB's embedders share theirs (embed-openai QUESTIONS.md Q1). Moving them into a shared package needs a layout change by the integrator.

### Q2. What does a mailer do without its settings?

**Design.** `bun run smoke` starts every role with none of the adapters' settings, and a fallback has no keys until it is made Ready (7.4).

**Reading.** Every setting is optional. Without them the mailer is still built, and every call, `check` included, fails as `auth`, naming what is missing (`SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_FROM`), so the API check shows what to set. The keys are SES's own (`SES_*`), never the AWS SDK's `AWS_*` variables, which W1-CRED's KMS adapter may use with other keys.

### Q3. What happens to `idempotencyKey`? *(flagged in the pull request)*

**Design.** `Mail.idempotencyKey`: "sent at most once, where the adapter supports it"; contracts Q86.

**Reading.** SES has no idempotency keys (nor does Postmark). Each mailer remembers, in its process, the keys it sent, for 24 hours and at most 10,000 of them (`src/sent-keys.ts`): a repeated key resolves without sending, a send of a key in flight waits for it, and a failed send leaves no key, so its retry is delivered. Another process, or the same one after a restart, can send a repeated key again. The run lists `idempotency-keys` in `skip`, as the brief asks for a vendor without the feature. A guarantee across processes needs a table of sent keys, which belongs to the package that sends (W1-CRED, W1-LIM, W1-APPT) or a change request for a shared one.

### Q4. How is `tag` sent?

**Design.** `Mail.tag`: "for analytics and suppression lists, such as `credential.invalid`".

**Reading.** Twice: exactly, in an `X-DR-Tag` header, and as an SES message tag named `dr-tag` (for event publishing through a configuration set), whose value SES limits to letters, digits, `_` and `-`, so other characters become `_` (`credential.invalid` is `credential_invalid`).

### Q5. What is `quota` at this vendor?

**Design.** Q6 and Q194: an exhausted quota or credit, or an unpaid or suspended account, is `quota` whatever the status; the body decides.

**Reading.** `AccountSuspendedException`, `SendingPausedException`, and any error whose message speaks of the daily or sending quota are `quota`. `TooManyRequestsException`, throttling and "Maximum sending rate exceeded" are `rate_limited`. Refused credentials and signatures are `auth`; `MessageRejected` and other 400s `invalid_request`; 5xx and network errors `unavailable`. *(Verify the spent-quota answer on the sandbox.)*

### Q6. What does `check` read?

**Design.** Q13: a read-only call that checks the account.

**Reading.** `GetAccount` and `GetEmailIdentity`, which send nothing. Sending disabled, an account `SHUTDOWN`, or a 24-hour quota fully used is `quota`; a sender that is not a verified identity, by its domain or its address, is `auth`, naming `SES_FROM`. So a fallback is never made Ready with a sender SES would refuse.

### Q7. How long does a request wait, and does the mailer retry?

**Reading.** 10 seconds per request, and no retries inside the mailer: the failover (7.3) and the jobs' retries do. A mail goes to at most 50 recipients, SES's limit; more is refused as `invalid_request` before any request.
