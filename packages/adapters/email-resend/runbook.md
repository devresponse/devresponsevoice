# Runbook: packages/adapters/email-resend

Resend is the live mailer (7.1), with Amazon SES and Postmark behind it. A fallback takes over by itself only once an operator has made it Ready (modules/ops/failover runbook). Switching back is manual.

## Set it up

1. In Resend, add the sending domain, add the DNS records it shows, and wait until the domain is `verified`.
2. Create an API key. "Sending access" is enough. With "Full access" the API check also sees whether the domain is verified. A key limited to one domain can't send from an organization's mailbox on another.
3. Set `RESEND_API_KEY` and `RESEND_FROM` (such as `DevResponse <alerts@voice.devresponse.com>`, on that domain) in the hosting platform's secret store for the edge and the runner, and restart both.

`onboarding@resend.dev` works as `RESEND_FROM` for a first try, but Resend delivers it only to the account owner's own address.

A deployment that sent with SES before this adapter has Resend as its live mailer after the migration, unless its email binding had been switched. To stay on SES, make it Ready and switch to it (`POST /v1/ops/vendors/email/prepare`, then `/failover`).

## The API check fails with `auth`

1. The message names `RESEND_API_KEY` or `RESEND_FROM` as not set: set it, and restart.
2. The domain of `RESEND_FROM` is not in the account or not verified: finish its DNS records in Resend, or fix `RESEND_FROM`.
3. Otherwise the key was refused: create a new one, save it, restart, then delete the old one.

## The API check passes, but sends fail with `auth`

With a Sending access key the check can't see the domain. `[validation_error]` with status 403 means the domain of `RESEND_FROM` isn't verified, or `onboarding@resend.dev` wrote to someone other than the account's owner.

## `quota`

The daily or monthly quota is used up, or the key is suspended. It counts toward the breaker, which moves new mail to the next Ready mailer (7.3). Raise the plan in Resend, or wait for the quota to reset.

## `rate_limited`

Over the account's requests a second, or the same mail is already being sent. It never opens a breaker; jobs retry with backoff.

## `invalid_request` on sends

A bad address, or an organization's mailbox on a domain that isn't verified in Resend: verify it, or take it out of `EMAIL_SENDING_DOMAINS` (modules/email/service runbook).
