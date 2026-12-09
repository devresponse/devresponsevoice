// Voyage AI's settings (AGENTS.md rule 4), for the roles that embed: the edge (search queries during a
// call) and the runner (documents). Never the parser (7.7). Optional, so a role starts without it:
// Voyage AI is a fallback and has no key until it is made Ready (7.4). Until it is set, every call fails
// as `auth`, naming it (QUESTIONS.md Q2).

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The platform's Voyage AI API key. Voyage holds no organization keys (Q17). */
    VOYAGE_API_KEY: z.string().optional(),
  },
});
