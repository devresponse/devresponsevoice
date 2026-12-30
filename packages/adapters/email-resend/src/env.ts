// Resend's settings (AGENTS.md rule 4), for the roles that send email: the runner (jobs such as
// credential alerts) and the edge. Never the parser (7.7). Both are optional, so a role starts without
// them; until they are set, every call fails as `auth`, naming the missing one (QUESTIONS.md Q2).

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The Resend API key. One with "Sending access" is enough (QUESTIONS.md Q6). */
    RESEND_API_KEY: z.string().optional(),
    /** The sender, such as `DevResponse <alerts@voice.devresponse.com>`, on a domain verified in Resend. */
    RESEND_FROM: z.string().optional(),
  },
});
