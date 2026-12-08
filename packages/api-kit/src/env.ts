// The API's settings (AGENTS.md rule 4), declared with core's `defineEnv`: the server discovers this
// file and checks it at start on the edge, the only role that serves the API. The design gives no
// number for any of them (contracts QUESTIONS.md Q65); the defaults are in QUESTIONS.md Q1, Q2 and
// Q7 of this package and are conservative.

import { defineEnv, intVar, urlVar } from '@devresponse/voice-core';
import { DEFAULT_BODY_LIMIT_BYTES, DEFAULT_IDEMPOTENCY_WINDOW_MS, DEFAULT_RATE_LIMIT } from './app.ts';

export const env = defineEnv({
  roles: ['edge'],
  vars: {
    /** Requests one token source may make per minute, per edge copy (QUESTIONS.md Q1). */
    API_RATE_LIMIT_PER_MINUTE: intVar({ min: 1, default: DEFAULT_RATE_LIMIT.limit }),
    /** How long a POST's first answer is kept for its Idempotency-Key (QUESTIONS.md Q2). */
    API_IDEMPOTENCY_WINDOW_SECONDS: intVar({ min: 1, default: DEFAULT_IDEMPOTENCY_WINDOW_MS / 1000 }),
    /** The largest request body /v1 accepts (QUESTIONS.md Q7). */
    API_BODY_LIMIT_BYTES: intVar({ min: 1, default: DEFAULT_BODY_LIMIT_BYTES }),
    /** The Voice UI's origin, the only one CORS allows (10.8). Unset: no browser origin is allowed. */
    VOICE_UI_ORIGIN: urlVar(['https:', 'http:']).optional(),
  },
});
export type ApiEnvValues = ReturnType<typeof env.read>;
