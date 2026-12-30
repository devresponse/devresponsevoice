// mailerContract against Resend (README "Running the suite on a sandbox"; Q81). Never run in CI: no
// vendor key is in GitHub (AGENTS.md, "Where keys live"). The operator runs it in the shell:
//   RESEND_API_KEY=... RESEND_FROM=... bun test ./packages/adapters/email-resend/test/sandbox.ts
// Every mail goes to Resend's own test address, whatever the suite addresses it to, so nobody receives
// it. A live account can't show what it sent or fail on demand, so those features are skipped.

import type { Mail } from '@devresponse/voice-contracts';
import { mailerContract } from '@devresponse/voice-contracts/suites';
import { createResendMailer, resendSettingsFromEnv } from '../src/index.ts';

const settings = resendSettingsFromEnv();
if (settings.apiKey === undefined || settings.from === undefined) {
  throw new Error('Set RESEND_API_KEY and RESEND_FROM in the shell to run the suite against Resend.');
}

mailerContract('resend (sandbox)', {
  skip: ['sent-mail', 'failures', 'idempotency-keys'],
  testTimeoutMs: 60_000,
  create: () => {
    const mailer = createResendMailer(settings);
    return {
      subject: {
        id: mailer.id,
        send: ({ cc: _cc, ...mail }: Mail) => mailer.send({ ...mail, to: ['delivered@resend.dev'] }),
        check: () => mailer.check(),
      },
      driver: {},
    };
  },
});
