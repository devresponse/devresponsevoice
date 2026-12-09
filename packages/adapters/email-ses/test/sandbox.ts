// mailerContract against Amazon SES (README "Running the suite on a sandbox"; Q81). Never run in CI:
// no vendor key is in GitHub (AGENTS.md, "Where keys live"). The operator runs it with a test IAM
// user's keys and a verified sender in the shell:
//   SES_REGION=... SES_ACCESS_KEY_ID=... SES_SECRET_ACCESS_KEY=... SES_FROM=... \
//     bun test ./packages/adapters/email-ses/test/sandbox.ts
// Every mail goes to SES's mailbox simulator, whatever the suite addresses it to, so nobody receives
// it and the account's reputation is untouched. A live account can't show what it sent or fail on
// demand, so those features are skipped.

import type { Mail, Mailer } from '@devresponse/voice-contracts';
import { mailerContract } from '@devresponse/voice-contracts/suites';
import { createSesMailer, sesSettingsFromEnv } from '../src/index.ts';

const SIMULATOR = 'success@simulator.amazonses.com';
const settings = sesSettingsFromEnv();
if (settings.accessKeyId === undefined || settings.secretAccessKey === undefined || settings.from === undefined) {
  throw new Error(
    'Set SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY and SES_FROM in the shell to run the suite against SES.',
  );
}

/** The mailer, with every recipient replaced by the simulator. */
function toSimulator(mailer: Mailer): Mailer {
  return {
    id: mailer.id,
    send: (mail: Mail) => mailer.send({ ...mail, to: mail.to.map(() => SIMULATOR) }),
    check: () => mailer.check(),
  };
}

mailerContract('ses (sandbox)', {
  skip: ['sent-mail', 'failures', 'idempotency-keys'],
  testTimeoutMs: 60_000,
  create: () => ({ subject: toSimulator(createSesMailer(settings)), driver: {} }),
});
