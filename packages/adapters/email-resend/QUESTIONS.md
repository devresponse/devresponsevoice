# Questions: Resend mailer (W1-SUPA)

Questions the design didn't answer while building the Resend mailer, with the reading chosen (AGENTS.md rule 9). Yuri asked for Resend as the email provider on 30 December 2026. The facts about Resend are from its public docs that day; none was tried on a real account.

### Q1. Where does the code the mailers share live?

**Reading.** As email-ses QUESTIONS.md Q1: the same `src/http.ts` in each mailer. Resend has idempotency keys of its own, so there is no `src/sent-keys.ts` here.

### Q2. What does a mailer do without its settings?

**Reading.** As email-ses QUESTIONS.md Q2: every setting is optional, and every call fails as `auth`, naming the missing `RESEND_API_KEY` or `RESEND_FROM`.

### Q3. What happens to `idempotencyKey`?

**Reading.** It is Resend's `Idempotency-Key`, which Resend keeps for 24 hours. The same key with the same mail answers the first receipt. The same key with a changed mail is refused with `invalid_idempotent_request`; the first mail is out by then, so the send resolves without a receipt, as the contract asks ("sent at most once"). A key that is longer than Resend's 256 characters, or not printable ASCII, is sent as its SHA-256. A key whose first send is still running (`concurrent_idempotent_requests`) is `rate_limited`, so the job tries again.

### Q4. What becomes of `messageId` and `tag`? *(flagged in the pull request)*

**Reading.** Resend writes the Message-ID itself, and its docs name no way to set it, so `messageId` is not sent. That Message-ID isn't made from the receipt's ID, so a reply to a mail sent with Resend joins its thread by sender and subject (modules/email/service README, "Receiving"), not by header. Reading the real Message-ID needs Resend's webhooks or a key with full access; neither is built. `tag` is a Resend tag named `dr-tag`, whose value takes only letters, digits, `_` and `-`, so other characters become `_`.

### Q5. What is `quota`, and whose fault is an unverified domain?

**Reading.** Resend names its errors, and the name decides: `daily_quota_exceeded`, `monthly_quota_exceeded` and `suspended_api_key` are `quota`, and `rate_limit_exceeded` is `rate_limited`, though most of them share the status 429. An invalid key comes as a `validation_error`, which only its message tells apart; it is `auth`. A sender on an unverified domain is a 403: with `RESEND_FROM` it is `auth`, because no mail can go out; with an organization's own `from` it is `invalid_request`, so one organization's mailbox never opens the breaker for everybody.

### Q6. What does `check` read?

**Reading.** `GET /domains`, which sends nothing. The sender's domain must be in the list and not `not_started`, `pending` or `failed`. A key with Sending access is refused there with `restricted_api_key`; Resend only says so to a key it knows, so the check passes. An unverified domain then shows on the first send.

### Q7. How long does a request wait, and does the mailer retry?

**Reading.** As email-ses QUESTIONS.md Q7: 10 seconds, no retries inside, at most 50 recipients a mail.
