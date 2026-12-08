// The server's own settings (AGENTS.md rule 4), declared with core's `defineEnv`. Only the edge
// verifies kit tokens, so only the edge is asked for them.

import { defineEnv, urlVar } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge'],
  vars: {
    /**
     * DevResponse Kit's public origin: the `iss` of every kit token, and where its JWKS is
     * (contracts QUESTIONS.md Q61). Such as https://kit.devresponse.com.
     */
    KIT_URL: urlVar(['https:', 'http:']),
    /**
     * The kit ID of the operator's own organization, DevResponse's (contracts Q204; design 10.4
     * "Scopes"). The operator keys count only on a token for this organization. Unset, every token that
     * carries an operator key is refused (brief F4, request 4; QUESTIONS.md Q2).
     */
    VOICE_OPERATOR_ORG_ID: z.string().min(1).max(128).optional(),
  },
});
export type ServerEnvValues = ReturnType<typeof env.read>;
