// mailerContract against Postmark (README "Running the suite on a sandbox"; Q81). Never run in CI: no
// vendor key is in GitHub (AGENTS.md, "Where keys live"). The operator runs it in the shell with
// Postmark's test token, which accepts mail and sends none:
//   POSTMARK_SERVER_TOKEN=POSTMARK_API_TEST POSTMARK_FROM=... bun test ./packages/adapters/email-postmark/test/sandbox.ts
// A live account can't show what it sent or fail on demand, so those features are skipped.

import { mailerContract } from '@devresponse/voice-contracts/suites';
import { createPostmarkMailer, postmarkSettingsFromEnv } from '../src/index.ts';

const settings = postmarkSettingsFromEnv();
if (settings.serverToken === undefined || settings.from === undefined) {
  throw new Error('Set POSTMARK_SERVER_TOKEN and POSTMARK_FROM in the shell to run the suite against Postmark.');
}

mailerContract('postmark (sandbox)', {
  skip: ['sent-mail', 'failures', 'idempotency-keys'],
  testTimeoutMs: 60_000,
  create: () => ({ subject: createPostmarkMailer(settings), driver: {} }),
});
