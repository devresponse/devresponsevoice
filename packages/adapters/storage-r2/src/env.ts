// Cloudflare R2's settings (AGENTS.md rule 4), for the roles that read and write objects: the edge
// (signed URLs, uploads) and the runner (jobs, deletion). Never the parser, which holds no storage
// keys (7.7). Every one is optional, so a role starts without them (`bun run smoke` starts every role
// with none). Until they are set, every call fails as `auth`, naming the missing ones (QUESTIONS.md Q2).

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

const optional = z.string().optional();

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The Cloudflare account ID, part of the S3 endpoint `https://{account}.r2.cloudflarestorage.com`. */
    R2_ACCOUNT_ID: z
      .string()
      .regex(/^[0-9a-f]{32}$/, 'a Cloudflare account ID: 32 hexadecimal characters')
      .optional(),
    /**
     * The origin of another S3-compatible store that stands in for R2, such as SeaweedFS on a developer's
     * computer: `https://files.example.test`. The buckets are then `{origin}/{bucket}/` and the account ID
     * isn't needed. Browsers upload to it and play from it, so they must reach it too. Unset: R2.
     */
    R2_ENDPOINT: z
      .string()
      .refine(
        (value) => URL.canParse(value) && /^https?:$/.test(new URL(value).protocol) && new URL(value).origin === value,
        {
          message: 'an origin without a path, such as https://files.example.test',
        },
      )
      .optional(),
    /** The bucket's name. */
    R2_BUCKET: optional,
    /** An R2 API token's access key ID, limited to the bucket (Object Read & Write). */
    R2_ACCESS_KEY_ID: optional,
    /** Its secret access key. */
    R2_SECRET_ACCESS_KEY: optional,
    /**
     * The deletion log's bucket, `voice-deletion-log-{environment}`, in the same account (7.7
     * "Restores"; infra QUESTIONS.md Q1). apps/server writes the deletion log there (contracts
     * QUESTIONS.md Q254); nothing else does.
     */
    R2_DELETION_LOG_BUCKET: optional,
    /** A second R2 API token's access key ID, with Object Read & Write on the deletion log's bucket only. */
    R2_DELETION_LOG_ACCESS_KEY_ID: optional,
    /** Its secret access key. */
    R2_DELETION_LOG_SECRET_ACCESS_KEY: optional,
  },
});
