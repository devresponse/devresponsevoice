// W2-CONS's settings (AGENTS.md rule 4; briefs QUESTIONS.md Q39), declared with core's `defineEnv`
// and checked by the server at start on the edge and the runner: the edge records consent and
// do-not-call entries (tools, /v1), and the runner's dialer and nightly purge read them.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';
import { parseDoNotCallKeys } from './keys.ts';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /**
     * The do-not-call HMAC keys (8 `do_not_call`; contracts Q162): `kid:secret` pairs separated by
     * commas, newest first, as many as needed. The first makes every new HMAC; every one is tried on a
     * lookup. A secret is at least 43 base64 characters (`openssl rand -base64 32`). Rotation:
     * runbook.md, "Rotating the do-not-call key". A secret: only in the hosting platform's secret store.
     */
    DO_NOT_CALL_HMAC_KEYS: z.string().superRefine((value, ctx) => {
      try {
        parseDoNotCallKeys(value);
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: (error as Error).message });
      }
    }),
  },
});
export type ConsentEnvValues = ReturnType<typeof env.read>;
