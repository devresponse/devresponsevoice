// The AWS KMS key wrapper's settings (AGENTS.md rule 4; design 7.5). The edge saves and reads
// organization credentials, and the runner reads them and re-checks them daily, so both need KMS.

import { defineEnv, intVar } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /**
     * The KMS key that wraps new data keys: a key ARN or an alias ARN, such as
     * `arn:aws:kms:ca-central-1:<account>:alias/voice-credentials` (7.5: our own imported key
     * material, escrowed offline). Not a secret.
     */
    KMS_KEY_ID: z.string().min(1).max(2048),
    /** Default ca-central-1 (7.5). */
    KMS_REGION: z
      .string()
      .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'an AWS region, such as ca-central-1')
      .default('ca-central-1'),
    /**
     * The access key of the IAM user that may only Encrypt and Decrypt with that key. Unset: the AWS
     * SDK's default chain (a role, a profile). Set both or neither.
     */
    KMS_AWS_ACCESS_KEY_ID: z.string().min(16).max(128).optional(),
    KMS_AWS_SECRET_ACCESS_KEY: z.string().min(16).max(256).optional(),
    /** One request's time limit, in milliseconds. */
    KMS_TIMEOUT_MS: intVar({ min: 100, max: 60_000, default: 5_000 }),
  },
});
export type KmsEnvValues = ReturnType<typeof env.read>;
