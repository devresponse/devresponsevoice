// Amazon SES's settings (AGENTS.md rule 4), for the roles that send email: the runner (jobs such as
// credential alerts) and the edge. Never the parser (7.7). Each is named for SES, so no other package
// declares it, and the keys are SES's own, never the AWS SDK's `AWS_*` variables, which W1-CRED's KMS
// adapter may use with other keys. Every one is optional, so a role starts without them (`bun run
// smoke`): until they are set, every call fails as `auth`, naming the missing ones (QUESTIONS.md Q2).

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

const optional = z.string().optional();

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The SES region that sends. Default `ca-central-1`. */
    SES_REGION: z
      .string()
      .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'an AWS region, such as ca-central-1')
      .optional()
      .transform((region) => region ?? 'ca-central-1'),
    /** An access key of an IAM user allowed `ses:SendEmail`, `ses:GetAccount` and `ses:GetEmailIdentity`. */
    SES_ACCESS_KEY_ID: optional,
    /** Its secret. */
    SES_SECRET_ACCESS_KEY: optional,
    /** The sender, such as `DevResponse <alerts@voice.devresponse.com>`: a verified SES identity. */
    SES_FROM: optional,
    /** A configuration set for SES's event publishing, if any. */
    SES_CONFIGURATION_SET: optional,
  },
});
