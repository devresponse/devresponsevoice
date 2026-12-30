# packages/adapters/email-resend

`@devresponse/voice-adapter-email-resend` (W1-SUPA; design 7.1): Resend, the live mailer, as the contracts' `Mailer`, over Resend's Email API, registered under the ID `resend`. It sends from the operator's account; no organization holds Resend credentials.

| Path | What |
| --- | --- |
| `src/index.ts` | The mailer and `createResendMailer` |
| `src/http.ts` | JSON requests with a time limit, and failures. The same file is in each W1-SUPA adapter (QUESTIONS.md Q1) |
| `src/env.ts` | `RESEND_API_KEY`, `RESEND_FROM` |
| `test/fake-resend.ts` | An HTTP-level fake of the Email API, built from its API reference |
| `test/resend.test.ts` | `mailerContract` against the fake, the automatic failover, and the mailer's own tests |
| `test/sandbox.ts` | The suite against the real API, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

- `send` is `POST /emails`: from `from` when given (on a domain verified in Resend) or else `RESEND_FROM`, every address in `to` and `cc` (at most 50 together), the subject, the text, the HTML when there is one, `replyTo`, `inReplyTo` and `references` as the In-Reply-To and References headers, and `tag` as the Resend tag `dr-tag` (QUESTIONS.md Q4). The receipt is Resend's `id`. Resend writes the Message-ID itself, so `messageId` is not sent (QUESTIONS.md Q4).
- `idempotencyKey` is Resend's own `Idempotency-Key`: a repeated key is sent at most once in 24 hours, whichever process sends it (QUESTIONS.md Q3).
- `check` is `GET /domains`: it checks the key, and that the sender's domain is verified, and sends nothing. A key with Sending access can't read the domains; the check then passes on the key alone (QUESTIONS.md Q6).
- Failures are `VendorError`s read from Resend's error `name`: a used-up daily or monthly quota or a suspended key is `quota`, a refused key or an unverified `RESEND_FROM` `auth`, a 429 `rate_limited`, 5xx and network errors `unavailable`, no answer within 10 seconds `timeout` (Q6, Q194; QUESTIONS.md Q5).

## Settings

In `src/env.ts`, for the edge and the runner, never the parser. Both optional, so every role starts without them (`bun run smoke`); until they are set, every call fails as `auth`, naming the missing one (QUESTIONS.md Q2).

## Wiring

`apps/server/src/adapters.ts` registers it; `ops.vendor_bindings` makes it live (`db/migrations/20261230110000_ops_email_resend.sql`):

```ts
import { createResendMailer } from '@devresponse/voice-adapter-email-resend';

const resend = createResendMailer(); // reads the RESEND_* settings once
const adapters = { email: { resend: () => resend /* , ses, postmark */ } };
```

## Testing

`bun test packages/adapters/email-resend` and `node toolchain/testing/src/run-node.ts packages/adapters/email-resend`. No key or network is needed: the mailer sends every request to `test/fake-resend.ts` through its `fetch` option. The suite runs every feature, `idempotency-keys` included.

## Running the suite on a sandbox

The operator runs the suite against Resend from a shell (AGENTS.md, "Where keys live"). Every mail goes to Resend's own test address, `delivered@resend.dev`, whatever the suite addresses it to, so nobody receives it. It sends about five mails, which count toward the account's quota:

```sh
RESEND_API_KEY=... RESEND_FROM=alerts@... \
  bun test ./packages/adapters/email-resend/test/sandbox.ts
```

A live account can't fail on demand or show what it sent, so `failures`, `sent-mail` and `idempotency-keys` are skipped there.
