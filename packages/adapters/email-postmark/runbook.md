# Runbook: packages/adapters/email-postmark

Postmark is the second fallback mailer (7.1), behind Resend and Amazon SES. It takes new mail automatically when the live mailer's breaker opens and it is the next one Ready; switching back is manual.

## The API check fails with `auth`

1. The message names `POSTMARK_SERVER_TOKEN` or `POSTMARK_FROM`: set them in the hosting platform's secret store for the edge and the runner, and redeploy. A fallback has no token until it is made Ready (7.4).
2. Otherwise the token was refused (ErrorCode 10) or the IP address isn't allowed (1480): create a new server token, save it, redeploy, then delete the old one; or allow the hosting platform's addresses.

## `quota`

The account is out of credits or not approved to send (ErrorCodes 405, 412, 413). It counts toward the breaker, which moves new mail to the next Ready mailer (7.3). Fix billing or the account's approval in Postmark; switching back is manual.

## `rate_limited`

Too many requests. It never opens a breaker; jobs retry with backoff.

## `invalid_request` on sends

Most often the sender (`POSTMARK_FROM`) isn't a confirmed sender signature or domain, or a recipient is inactive (406). The API check can't see the sender (QUESTIONS.md Q6): confirm it in Postmark before making Postmark Ready.

## Duplicate mails after a restart

Expected rarely: idempotency keys are remembered per process (QUESTIONS.md Q3).
