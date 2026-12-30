# packages/adapters/email-ses

`@devresponse/voice-adapter-email-ses` (W1-SUPA; design 7.1): Amazon SES, a fallback mailer behind Resend, as the contracts' `Mailer`, over the SES v2 API signed with AWS Signature V4 (aws4fetch), registered under the ID `ses`. It sends from the operator's account; no organization holds SES credentials.

| Path | What |
| --- | --- |
| `src/index.ts` | The mailer and `createSesMailer` |
| `src/http.ts` | JSON requests with a time limit, and failures. The same file is in each W1-SUPA adapter (QUESTIONS.md Q1) |
| `src/sent-keys.ts` | The idempotency keys the process sent (QUESTIONS.md Q3). The same file is in each mailer |
| `src/env.ts` | `SES_REGION`, `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_FROM`, `SES_CONFIGURATION_SET` |
| `test/fake-ses.ts` | An HTTP-level fake of the SES v2 API, built from its API reference, that checks every request's signature |
| `test/ses.test.ts` | `mailerContract` against the fake, the automatic failover, and the mailer's own tests |
| `test/sandbox.ts` | The suite against the real API, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

- `send` is `SendEmail` with simple content: from `from` when given (a verified identity, such as an organization's mailbox on the deployment's domain) or else `SES_FROM`, every address in `to` and `cc` (at most 50 together), the subject, the text part, the HTML part when there is one, `replyTo`, and `tag` in an `X-DR-Tag` header and as the SES message tag `dr-tag` (QUESTIONS.md Q4), and `inReplyTo` and `references` as the In-Reply-To and References headers, so the recipient's mail client threads a reply. SES writes the Message-ID itself (`messageId` is not sent), and the receipt is its `MessageId`, which that Message-ID is made from, so the email module threads the answer to it. `SES_CONFIGURATION_SET` is named when set.
- SES has no idempotency keys: a repeated `idempotencyKey` is sent at most once per process, a failed send doesn't use it up, and the suite's `idempotency-keys` feature is skipped (QUESTIONS.md Q3).
- `check` reads the account and the sender's identity, and sends nothing (QUESTIONS.md Q6).
- Failures are `VendorError`s: a suspended account, paused sending or a spent daily quota is `quota`, throttling `rate_limited`, refused keys `auth`, 5xx and network errors `unavailable`, no answer within 10 seconds `timeout` (Q6, Q194; QUESTIONS.md Q5).

## Settings

In `src/env.ts`, for the edge and the runner, never the parser. All optional, so every role starts without them (`bun run smoke`); until they are set, every call fails as `auth`, naming the missing ones (QUESTIONS.md Q2). The IAM user needs `ses:SendEmail`, `ses:GetAccount` and `ses:GetEmailIdentity`.

## Wiring

The integrator registers it in `apps/server` (packages/jobs README, "The adapter lookup"). One instance per process, so it keeps the process's sent keys:

```ts
import { createSesMailer } from '@devresponse/voice-adapter-email-ses';

const ses = createSesMailer(); // reads the SES_* settings once
const adapters = { email: { ses: () => ses /* , postmark */ } };
```

## Testing

`bun test packages/adapters/email-ses` and `node toolchain/testing/src/run-node.ts packages/adapters/email-ses`. No key or network is needed: the mailer sends every request to `test/fake-ses.ts` through its `fetch` option, and the fake checks each request's AWS signature with its own implementation. The suite runs `sent-mail` and `failures`; `idempotency-keys` is skipped (QUESTIONS.md Q3), and the mailer's own tests cover its per-process keys. The failover tests register the mailer and the contracts' `FakeMailer` (as `postmark`) in a `FakeAdapterLookup` and send mail through `FakeFailover`.

## Running the suite on a sandbox

Until the protected GitHub environment exists (AGENTS.md, "Where keys live"), the operator runs the suite against SES from a shell that holds a test IAM user's keys and a verified sender. Every mail goes to SES's mailbox simulator (`success@simulator.amazonses.com`), whatever the suite addresses it to, so nobody receives it:

```sh
SES_REGION=ca-central-1 SES_ACCESS_KEY_ID=... SES_SECRET_ACCESS_KEY=... SES_FROM=alerts@... \
  bun test ./packages/adapters/email-ses/test/sandbox.ts
```

A live account can't fail on demand or show what it sent, so `failures`, `sent-mail` and `idempotency-keys` are skipped there. It sends about five mails.
