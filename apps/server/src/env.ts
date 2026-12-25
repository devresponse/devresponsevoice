// The server's own settings (AGENTS.md rule 4), declared with core's `defineEnv`. The edge reads the
// operator's organization, to check the operator keys on kit tokens; the runner reads the name of the
// operator's trunk, which its job keeps. Both are optional and hold no secret, so both roles are asked
// for both. The kit's origin, `KIT_URL`, is the API kit's (packages/api-kit `env.ts`), because the
// runner needs it too.

import { boolVar, defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /**
     * Whether the edge also serves the public text chat (design 21.2). On by default, for a computer,
     * the prototype and the pilot; off where a service with ROLE=chat serves it. Only the edge uses it.
     */
    CHAT_ON_EDGE: boolVar({ default: true }),
    /**
     * The kit ID of the operator's own organization, DevResponse's (contracts Q204; design 10.4
     * "Scopes"). The operator keys count only on a token for this organization. Unset, every token that
     * carries an operator key is refused (brief F4, request 4; QUESTIONS.md Q2).
     */
    VOICE_OPERATOR_ORG_ID: z.string().min(1).max(128).optional(),
    /**
     * The name of the operator's own trunk in this environment's carrier accounts, such as
     * `voice-staging` (QUESTIONS.md Q12). The runner makes that trunk and keeps its origination;
     * unset, it makes none, and numbers can't be bought (the checks, a developer's computer). Each
     * environment gets its own name, so two that share a carrier account never take over each other's
     * trunk.
     */
    VOICE_PLATFORM_TRUNK_NAME: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{2,62}$/, '3 to 63 lowercase letters, digits and hyphens')
      .optional(),
  },
});
export type ServerEnvValues = ReturnType<typeof env.read>;
