// The API's settings (AGENTS.md rule 4), declared with core's `defineEnv`: the server discovers this
// file and checks it at start on the edge and the runner. The design gives no number for the API's
// limits (contracts QUESTIONS.md Q65); the defaults are in QUESTIONS.md Q1, Q2 and Q7 of this package
// and are conservative. `KIT_URL` and `VOICE_PUBLIC_ORIGIN` are the platform's two addresses, which
// both roles need (QUESTIONS.md Q14): the edge checks kit tokens and hands vendors webhook URLs, and the
// runner's jobs read the kit (6.4) and hand vendors webhook URLs too. `CALL_TOKEN_KEYS` too: the edge
// signs inbound calls' tokens and checks every tool request's, and the runner's dialer signs outbound
// calls' (6.3; QUESTIONS.md Q16).

import { defineEnv, intVar, urlVar } from '@devresponse/voice-core';
import { z } from 'zod';
import { DEFAULT_BODY_LIMIT_BYTES, DEFAULT_IDEMPOTENCY_WINDOW_MS, DEFAULT_RATE_LIMIT } from './app.ts';
import { parseCallTokenKeys } from './call-token.ts';

/** Hosts on this computer, where a service run locally may answer over plain HTTP (apps/server QUESTIONS.md Q4). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https, or http on this computer only: what travels to and from these addresses must not travel in the clear. */
function secureOrLocal(value: string): boolean {
  const url = new URL(value);
  return url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname);
}

/** An origin: a scheme, a host and a port, with no path, query or fragment. */
function isOrigin(value: string): boolean {
  const url = new URL(value);
  return (url.pathname === '/' || url.pathname === '') && url.search === '' && url.hash === '' && !value.endsWith('/');
}

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /**
     * DevResponse Kit's public origin: the `iss` of every kit token and where its JWKS is (contracts
     * QUESTIONS.md Q61), and where the runner's jobs read organizations and people (6.4). Such as
     * https://auth.devresponse.com.
     */
    KIT_URL: urlVar(['https:', 'http:']).refine(
      secureOrLocal,
      "an https URL, or http on this computer only (localhost): the kit's keys must not travel in the clear",
    ),
    /**
     * The edge's public origin, where vendors send webhooks (`/hooks/...`, 10.1) and engines reach the
     * tools, such as https://api.voice.devresponse.com: no path and no trailing slash. Unset, work that
     * must give a vendor a URL, such as buying a number, refuses with `unavailable` and names it.
     */
    VOICE_PUBLIC_ORIGIN: urlVar(['https:', 'http:'])
      .refine(secureOrLocal, 'an https URL, or http on this computer only (localhost): vendors send webhooks to it')
      .refine(isOrigin, 'an origin only, such as https://voice.example.com, with no path or trailing slash')
      .optional(),
    /** Requests one token source may make per minute, over every copy (QUESTIONS.md Q1). */
    API_RATE_LIMIT_PER_MINUTE: intVar({ min: 1, default: DEFAULT_RATE_LIMIT.limit }),
    /** How long a POST's first answer is kept for its Idempotency-Key (QUESTIONS.md Q2); at least IDEMPOTENCY_CLAIM_MS. */
    API_IDEMPOTENCY_WINDOW_SECONDS: intVar({ min: 300, default: DEFAULT_IDEMPOTENCY_WINDOW_MS / 1000 }),
    /** The largest request body /v1 accepts (QUESTIONS.md Q7). */
    API_BODY_LIMIT_BYTES: intVar({ min: 1, default: DEFAULT_BODY_LIMIT_BYTES }),
    /** The Voice UI's origin, the only one CORS allows (10.8). Unset: no browser origin is allowed. */
    VOICE_UI_ORIGIN: urlVar(['https:', 'http:']).optional(),
    /**
     * More browser origins CORS allows on /v1, separated by commas: the sites of other products that
     * call the API from their own pages, such as https://www.allopages.com (QUESTIONS.md Q19). A site
     * here still needs a kit token for every request.
     */
    API_BROWSER_ORIGINS: z
      .string()
      .optional()
      .transform((text) => (text ?? '').split(',').flatMap((part) => (part.trim() === '' ? [] : [part.trim()])))
      .refine(
        (origins) => origins.every((one) => URL.canParse(one) && new URL(one).origin === one && secureOrLocal(one)),
        'https origins separated by commas, such as https://www.example.com, in lower case with no path or trailing slash',
      ),
    /**
     * The call token's keys (6.3): `kid:secret`, newest first, one or two of them separated by a comma.
     * The first signs and both verify. A secret is at least 43 base64 characters, such as
     * `openssl rand -base64 32` prints. Rotation: runbook.md "Rotating the call token keys".
     */
    CALL_TOKEN_KEYS: z.string().superRefine((value, ctx) => {
      try {
        parseCallTokenKeys(value);
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: (error as Error).message });
      }
    }),
  },
});
export type ApiEnvValues = ReturnType<typeof env.read>;
