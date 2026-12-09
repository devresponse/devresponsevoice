// Postmark's settings (AGENTS.md rule 4), for the roles that send email: the runner (jobs such as
// credential alerts) and the edge. Never the parser (7.7). Every one is optional, so a role starts
// without them: Postmark is a fallback and has no token until it is made Ready (7.4). Until they are
// set, every call fails as `auth`, naming the missing ones (QUESTIONS.md Q2).

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The Server API token of the Postmark server that sends. */
    POSTMARK_SERVER_TOKEN: z.string().optional(),
    /** The sender, such as `DevResponse <alerts@voice.devresponse.com>`: a confirmed sender signature or domain. */
    POSTMARK_FROM: z.string().optional(),
    /** The transactional message stream. Default `outbound`. */
    POSTMARK_MESSAGE_STREAM: z
      .string()
      .regex(/^[a-z0-9-]{1,64}$/, 'a message stream ID, such as outbound')
      .optional()
      .transform((stream) => stream ?? 'outbound'),
  },
});
