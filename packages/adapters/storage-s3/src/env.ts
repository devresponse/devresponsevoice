// Amazon S3's settings (AGENTS.md rule 4), for the roles that read and write objects: the edge
// (signed URLs, uploads) and the runner (jobs, deletion). Never the parser, which holds no storage
// keys (7.7). Every one is optional, so a role starts without them: S3 is the fallback and has no keys
// until it is made Ready (7.4). Until they are set, every call fails as `auth`, naming the missing
// ones (QUESTIONS.md Q2).

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

const optional = z.string().optional();

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The bucket's name. */
    S3_BUCKET: optional,
    /** The bucket's region. Default `ca-central-1`, where the AWS fallback runs (7.1). */
    S3_REGION: z
      .string()
      .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'an AWS region, such as ca-central-1')
      .optional()
      .transform((region) => region ?? 'ca-central-1'),
    /** An access key of an IAM user limited to the bucket. */
    S3_ACCESS_KEY_ID: optional,
    /** Its secret. */
    S3_SECRET_ACCESS_KEY: optional,
  },
});
