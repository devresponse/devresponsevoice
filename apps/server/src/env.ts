// The server's own settings (AGENTS.md rule 4), declared with core's `defineEnv`. Only the edge
// checks the operator keys on kit tokens, so only the edge is asked for them. The kit's origin,
// `KIT_URL`, is the API kit's (packages/api-kit `env.ts`), because the runner needs it too.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge'],
  vars: {
    /**
     * The kit ID of the operator's own organization, DevResponse's (contracts Q204; design 10.4
     * "Scopes"). The operator keys count only on a token for this organization. Unset, every token that
     * carries an operator key is refused (brief F4, request 4; QUESTIONS.md Q2).
     */
    VOICE_OPERATOR_ORG_ID: z.string().min(1).max(128).optional(),
  },
});
export type ServerEnvValues = ReturnType<typeof env.read>;
