# Questions: Postmark mailer (W1-SUPA)

Questions the design didn't answer while building the Postmark mailer, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. Q1 to Q3 are email-ses QUESTIONS.md's.

### Q1. Where does the code the mailers share live?

**Reading.** As email-ses QUESTIONS.md Q1: the same `src/http.ts` and `src/sent-keys.ts` in each mailer.

### Q2. What does a mailer do without its settings?

**Reading.** As email-ses QUESTIONS.md Q2: every setting is optional, and every call fails as `auth`, naming the missing `POSTMARK_SERVER_TOKEN` or `POSTMARK_FROM`.

### Q3. What happens to `idempotencyKey`? *(flagged in the pull request)*

**Reading.** As email-ses QUESTIONS.md Q3. Postmark says it has no idempotency keys (support article "What is an idempotency key?"), so a repeated key is sent at most once per process, and the run lists `idempotency-keys` in `skip`.

### Q4. How is `tag` sent?

**Reading.** As Postmark's own `Tag`, unchanged; one longer than Postmark's 1,000 characters is refused as `invalid_request` before any request.

### Q5. What is `quota` at this vendor?

**Design.** Q6 and Q194: the body decides, whatever the status.

**Reading.** Postmark answers most errors with 422 and an `ErrorCode`. Codes 405 (not allowed to send: out of credits), 412 (account pending approval) and 413 (account not approved to send) are `quota`: the account can't send. 10 (bad or missing token) and 1480 (sending not allowed from this IP address) are `auth`; 100 (maintenance) `unavailable`; other codes, such as 300 (invalid request) and 406 (inactive recipient), `invalid_request`. A 429 is `rate_limited`, 5xx `unavailable`. *(Verify the out-of-credits code on the sandbox: Postmark's error code page doesn't list it.)*

### Q6. What does `check` read?

**Design.** Q13: a read-only call that checks the account.

**Reading.** `GET /server`, which checks the server token and sends nothing. It can't check the sender signature: that needs the account token, which the mailer doesn't hold. A sender Postmark refuses shows as `invalid_request` on the first send.

### Q7. How long does a request wait, and does the mailer retry?

**Reading.** As email-ses QUESTIONS.md Q7: 10 seconds, no retries inside, at most 50 recipients a mail.
