// Webhook signing secrets (design 10.5; brief W1-EVT "Signing secrets"; QUESTIONS.md Q3).
//
// A secret is Standard Webhooks' form, `whsec_` and 32 random bytes in base64, shown once when the
// endpoint is created. `webhooks.endpoints.secret_ciphertext` keeps it sealed for its row, by the API
// kit's envelope (`sealRowSecret`, whose layout is Q3's).

import { openRowSecret, type SecretRow, sealRowSecret } from '@devresponse/voice-api-kit';
import type { KeyWrapper } from '@devresponse/voice-contracts';

export const SECRET_PREFIX = 'whsec_';
const SECRET_BYTES = 32;

/** The KeyWrapper context of an endpoint's data key: it binds the key to that row. */
export function secretContext(endpointId: string): SecretRow {
  return { table: 'webhooks.endpoints', id: endpointId };
}

/** A new signing secret. */
export function newSigningSecret(): string {
  return SECRET_PREFIX + Buffer.from(crypto.getRandomValues(new Uint8Array(SECRET_BYTES))).toString('base64');
}

/** Encrypts a secret for one endpoint row. */
export function sealSecret(wrapper: KeyWrapper, endpointId: string, secret: string): Promise<Uint8Array> {
  return sealRowSecret(wrapper, secretContext(endpointId), secret);
}

/** Decrypts an endpoint's secret. Throws when the envelope was altered or belongs to another row. */
export function openSecret(wrapper: KeyWrapper, endpointId: string, envelope: Uint8Array): Promise<string> {
  return openRowSecret(wrapper, secretContext(endpointId), envelope);
}

/** The last four characters of a secret, which GET shows. */
export function lastFour(secret: string): string {
  return secret.slice(-4);
}
