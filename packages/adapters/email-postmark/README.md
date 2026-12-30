# packages/adapters/email-postmark

`@devresponse/voice-adapter-email-postmark` (W1-SUPA; design 7.1): Postmark, the second fallback mailer, as the contracts' `Mailer`, over Postmark's Email API, registered under the ID `postmark`. It sends from the operator's server; no organization holds Postmark credentials.

| Path | What |
| --- | --- |
| `src/index.ts` | The mailer and `createPostmarkMailer` |
| `src/http.ts` | JSON requests with a time limit, and failures. The same file is in each W1-SUPA adapter (QUESTIONS.md Q1) |
| `src/sent-keys.ts` | The idempotency keys the process sent (QUESTIONS.md Q3). The same file is in each mailer |
| `src/env.ts` | `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM`, `POSTMARK_MESSAGE_STREAM` |
| `test/fake-postmark.ts` | An HTTP-level fake of the Email API, built from its API reference |
| `test/postmark.test.ts` | `mailerContract` against the fake, the automatic failover, and the mailer's own tests |
| `test/sandbox.ts` | The suite against the real API, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

- `send` is `POST /email`: `From` from `from` when given (a confirmed sender signature) or else `POSTMARK_FROM`, every address in `to` as one list and `cc` as `Cc` (at most 50 together), the subject, `TextBody`, `HtmlBody` when there is one, `ReplyTo`, `Tag`, `messageId`, `inReplyTo` and `references` as the Message-ID, In-Reply-To and References headers, and the message stream (`outbound` by default). The receipt is Postmark's `MessageID`.
- Postmark has no idempotency keys: a repeated `idempotencyKey` is sent at most once per process, a failed send doesn't use it up, and the suite's `idempotency-keys` feature is skipped (QUESTIONS.md Q3).
- `check` is `GET /server`: it checks the token and sends nothing (QUESTIONS.md Q6).
- Failures are `VendorError`s read from Postmark's `ErrorCode`: an account out of credits or not approved is `quota`, a bad token `auth`, a 429 `rate_limited`, maintenance and 5xx `unavailable`, no answer within 10 seconds `timeout` (Q6, Q194; QUESTIONS.md Q5).

## Settings

In `src/env.ts`, for the edge and the runner, never the parser. All optional, so every role starts without them (`bun run smoke`); until they are set, every call fails as `auth`, naming the missing ones (QUESTIONS.md Q2).

## Wiring

The integrator registers it in `apps/server` (packages/jobs README, "The adapter lookup"). One instance per process, so it keeps the process's sent keys:

```ts
import { createPostmarkMailer } from '@devresponse/voice-adapter-email-postmark';

const postmark = createPostmarkMailer(); // reads the POSTMARK_* settings once
const adapters = { email: { postmark: () => postmark /* , ses */ } };
```

## Testing

`bun test packages/adapters/email-postmark` and `node toolchain/testing/src/run-node.ts packages/adapters/email-postmark`. No key or network is needed: the mailer sends every request to `test/fake-postmark.ts` through its `fetch` option; the fake checks the server token on every request. The suite runs `sent-mail` and `failures`; `idempotency-keys` is skipped (QUESTIONS.md Q3). The failover tests register the mailer and the contracts' `FakeMailer` (as `ses`) in a `FakeAdapterLookup` and send mail through `FakeFailover`.

## Running the suite on a sandbox

Until the protected GitHub environment exists (AGENTS.md, "Where keys live"), the operator runs the suite against Postmark from a shell. Postmark's test server token, `POSTMARK_API_TEST`, accepts mail and sends none; a real server token sends to the suite's `example.com` addresses, which bounce, so use the test token:

```sh
POSTMARK_SERVER_TOKEN=POSTMARK_API_TEST POSTMARK_FROM=alerts@... \
  bun test ./packages/adapters/email-postmark/test/sandbox.ts
```

A live account can't fail on demand or show what it sent, so `failures`, `sent-mail` and `idempotency-keys` are skipped there.
