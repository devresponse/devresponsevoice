// The operator's default credentials and the credentials package's settings (design 7.5 "Default
// credential"; AGENTS.md rule 4). The edge and the runner read them at boot; the parser holds no
// secrets (7.7). Values are secrets: they are never printed, and `Secret` keeps them out of logs.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';
import { PROJECT_ID_PATTERN } from './codec.ts';

/** A secret's raw value: no surrounding blanks, so a pasted newline can't break a request. */
function secretVar(min: number, max: number) {
  return z.string().min(min).max(max).regex(/^\S+$/, 'no spaces or line breaks');
}

/** A Twilio SID: two letters and 32 hexadecimal digits. */
function sidVar(prefix: 'AC' | 'SK') {
  return z.string().regex(new RegExp(`^${prefix}[0-9a-fA-F]{32}$`), `${prefix} followed by 32 hexadecimal digits`);
}

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    // The operator's defaults (7.5): the seven names the design gives.
    OPENAI_API_KEY: secretVar(20, 512),
    /** Part of the trunk's SIP address (7.5 "Trunks"), such as `proj_…`. Not a secret. */
    OPENAI_PROJECT_ID: z.string().regex(PROJECT_ID_PATTERN, 'proj_ followed by letters and digits'),
    /** The `whsec_` secret of the operator project's webhook (7.5 "Webhooks"). */
    OPENAI_WEBHOOK_SECRET: z.string().regex(/^whsec_\S{16,}$/, 'whsec_ followed by the secret'),
    TWILIO_ACCOUNT_SID: sidVar('AC'),
    TWILIO_API_KEY_SID: sidVar('SK'),
    TWILIO_API_KEY_SECRET: secretVar(16, 256),
    /** Verifies Twilio's webhook signatures (7.5 "Twilio signatures"). */
    TWILIO_AUTH_TOKEN: secretVar(16, 256),

    // The fallback vendors' defaults (7.5: "Ultravox, ElevenLabs and Telnyx follow the same pattern
    // once they are coded"). Optional until their adapters are Ready (QUESTIONS.md Q4).
    ULTRAVOX_API_KEY: secretVar(16, 512).optional(),
    ULTRAVOX_WEBHOOK_SECRET: secretVar(16, 512).optional(),
    ELEVENLABS_API_KEY: secretVar(16, 512).optional(),
    ELEVENLABS_WEBHOOK_SECRET: secretVar(16, 512).optional(),
    TELNYX_API_KEY: secretVar(16, 512).optional(),
    TELNYX_WEBHOOK_SECRET: secretVar(16, 512).optional(),

    /**
     * Which key wrapper protects organization credentials (7.5): `kms`, AWS KMS, everywhere the image
     * runs; `local`, a key from CREDENTIALS_LOCAL_KEY, for development and tests only. The local
     * wrapper refuses to start where NODE_ENV is `production`, which the image sets in every
     * deployment, staging included (QUESTIONS.md Q3).
     */
    CREDENTIALS_KEY_WRAPPER: z.enum(['kms', 'local']).default('kms'),
    /** The local wrapper's 256-bit key, in base64. Development and tests only. */
    CREDENTIALS_LOCAL_KEY: z
      .string()
      .regex(/^[A-Za-z0-9+/]{43}=$/, '32 bytes in base64')
      .optional(),
    /** Set to `production` by the image (Dockerfile); read only to refuse the local wrapper there. */
    NODE_ENV: z.string().max(32).optional(),
  },
});
export type CredentialsEnvValues = ReturnType<typeof env.read>;
