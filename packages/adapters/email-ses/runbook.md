# Runbook: packages/adapters/email-ses

Amazon SES is the first fallback mailer (7.1), behind Resend and before Postmark. It takes new mail when Resend's breaker opens, once it is Ready. Switching back is manual.

## The API check fails with `auth`

1. The message names `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY` or `SES_FROM`: set them in the hosting platform's secret store for the edge and the runner, and redeploy.
2. "SES_FROM is not a verified identity": verify the sender's domain (DKIM) in SES, in `SES_REGION`, or fix `SES_FROM`.
3. Otherwise the keys were refused: create a new access key for the IAM user, save it, redeploy, then delete the old one. The user needs `ses:SendEmail`, `ses:GetAccount` and `ses:GetEmailIdentity`.

## `quota`

Sending is paused, the account is suspended or shut down, or the 24-hour quota is used up. It counts toward the breaker, which moves new mail to the next Ready mailer (7.3). Read the account's status in the SES console (reputation, enforcement), fix the cause or ask AWS for a higher quota; switching back is manual.

## `rate_limited`

Over the account's sending rate. It never opens a breaker; jobs retry with backoff. Persistent: ask AWS for a higher rate.

## `invalid_request` on sends

`MessageRejected` or a bad request: look at the job that sent it. A sender outside the verified identity is refused here; the API check reports it as `auth` too.

## Duplicate mails after a restart

Expected rarely: idempotency keys are remembered per process (QUESTIONS.md Q3).
