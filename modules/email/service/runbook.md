# Runbook: the email channel

## Turn on mail in

1. Make a secret: `openssl rand -base64 32`. Set it as `EMAIL_INBOUND_SECRET` on the edge (and the runner, which reads the same variables), sealed, and restart.
2. The organization adds its mailbox: `POST /v1/email/mailboxes` with `{ "address": "hello@mail.example.com", "display_name": "Maple Dental" }`. The answer's `inbound_url` is where its mail is posted (it needs `VOICE_PUBLIC_ORIGIN`).
3. Point the receiving mail service at that URL, with the header `Authorization: Bearer <secret>`, posting the JSON in the README ("Receiving"). An SES receipt rule, a Postmark inbound stream or a Cloudflare email worker each needs a small relay that turns its own form into that JSON; none is in the repository yet.

A 401 means the secret is missing or different; a 404, a route token no mailbox has (the mailbox was deleted).

## Send from the organization's own address

Mail goes from the mailbox itself only when its domain is one the vendors may send from: verify the domain in Resend (and in SES or Postmark, where one is set up as the fallback), then add it to `EMAIL_SENDING_DOMAINS` on the runner and the edge. Mailboxes added after that are verified; one added before is verified by deleting and adding it again (a mailbox with mail is disabled, and adding the address again enables it). Until then mail goes from the adapter's sender (`RESEND_FROM`) with Reply-To the mailbox.

## Bounces and complaints

Post them to the mailbox's URL as `{ "type": "bounce" | "complaint", "recipients": [...], "message_id" | "provider_message_id", "permanent" }`. A suppressed address gets no more mail from that organization: each later mail to it is `failed` with `error = 'suppressed'`.

To take an address off the list, when the person asks to be written to again:

```sql
-- as voice_email_platform
delete from email.suppressions where org_id = 'org_…' and address = 'ana@example.com';
```

## A mail stays queued

`select id, status, status_at, error from email.messages where status in ('queued', 'sending') order by status_at;` as `voice_email_platform`. The job `email.send` retries for about 6 hours; look at the email binding's health (failover) and the job's failures. A mail that failed is not sent again by itself: the person writes it again.
