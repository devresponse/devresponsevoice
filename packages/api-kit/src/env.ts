// The API's settings (AGENTS.md rule 4: `env.ts` exports a Zod schema, which the server discovers).
// The design gives no number for any of them (contracts QUESTIONS.md Q65); the defaults are in
// QUESTIONS.md Q1, Q2 and Q7 of this package and are conservative.

import { z } from 'zod';
import { DEFAULT_BODY_LIMIT_BYTES, DEFAULT_IDEMPOTENCY_WINDOW_MS, DEFAULT_RATE_LIMIT } from './app.ts';

const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);

export const EnvSchema = z.object({
  /** Requests one token source may make per minute, per edge copy (QUESTIONS.md Q1). */
  API_RATE_LIMIT_PER_MINUTE: positiveInt(DEFAULT_RATE_LIMIT.limit),
  /** How long a POST's first answer is kept for its Idempotency-Key (QUESTIONS.md Q2). */
  API_IDEMPOTENCY_WINDOW_SECONDS: positiveInt(DEFAULT_IDEMPOTENCY_WINDOW_MS / 1000),
  /** The largest request body /v1 accepts (QUESTIONS.md Q7). */
  API_BODY_LIMIT_BYTES: positiveInt(DEFAULT_BODY_LIMIT_BYTES),
  /** The Voice UI's origin, the only one CORS allows (10.8). Unset: no browser origin is allowed. */
  VOICE_UI_ORIGIN: z.url().optional(),
});
export type Env = z.infer<typeof EnvSchema>;
