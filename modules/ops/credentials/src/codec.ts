// How an organization credential is stored (design 7.5, 8): the clear fields in `public_fields`, the
// secrets sealed together in `secret_ciphertext`, and the webhook secret sealed on its own in
// `webhook_secret_ciphertext`, so a later save can keep it while the owner changes the key.

import { type Credential, Secret, type Vendor } from '@devresponse/voice-contracts';

/** An OpenAI project ID: part of the trunk's SIP address (7.5 "Trunks"), so letters and digits only. */
export const PROJECT_ID_PATTERN = /^proj_[A-Za-z0-9]+$/;

/** A key or token as the vendor gives it: no spaces. */
export const NO_SPACE_PATTERN = /^\S+$/;

/**
 * A project's webhook signing secret as OpenAI shows it (7.5 "Webhooks"): `whsec_` and the secret,
 * with no spaces. The same form as the operator's OPENAI_WEBHOOK_SECRET (env.ts).
 */
export const WEBHOOK_SECRET_PATTERN = /^whsec_\S{16,}$/;

/**
 * A credential as its owner saves it (7.5; `PUT /v1/credentials/{vendor}`): the plain values, which
 * the service stores encrypted. `webhookSecret` undefined keeps the current version's.
 */
export type CredentialInput =
  | { orgId: string; vendor: 'openai'; projectId: string; apiKey: string; webhookSecret?: string | null }
  | {
      orgId: string;
      vendor: 'twilio';
      accountSid: string;
      apiKeySid: string;
      apiKeySecret: string;
      authToken: string;
    }
  | { orgId: string; vendor: 'ultravox' | 'elevenlabs' | 'telnyx'; apiKey: string; webhookSecret?: string | null };

/** What goes in a row, before encryption. */
export interface RowValues {
  publicFields: Record<string, string>;
  /** JSON of the secrets, sealed as one value. */
  secrets: Record<string, string>;
  /** Undefined: keep the current version's. */
  webhookSecret: string | null | undefined;
}

export function rowValues(input: CredentialInput): RowValues {
  switch (input.vendor) {
    case 'openai':
      return {
        publicFields: { project_id: input.projectId },
        secrets: { api_key: input.apiKey },
        webhookSecret: input.webhookSecret,
      };
    case 'twilio':
      return {
        publicFields: { account_sid: input.accountSid, api_key_sid: input.apiKeySid },
        secrets: { api_key_secret: input.apiKeySecret, auth_token: input.authToken },
        // Twilio signs its webhooks with the auth token (7.5 "Twilio signatures").
        webhookSecret: null,
      };
    default:
      return { publicFields: {}, secrets: { api_key: input.apiKey }, webhookSecret: input.webhookSecret };
  }
}

/** The stored row's identity, for `credentialFrom`. */
export interface RowIdentity {
  id: string;
  version: number;
  orgId: string;
  vendor: Vendor;
  routeToken: string;
}

function required(record: Record<string, string>, key: string): string {
  const value = record[key];
  if (value === undefined) throw new Error(`stored credential is missing ${key}`);
  return value;
}

/** The credential the contracts describe, from a row's decrypted parts. */
export function credentialFrom(
  row: RowIdentity,
  publicFields: Record<string, string>,
  secrets: Record<string, string>,
  webhookSecret: string | null,
): Credential {
  const base = {
    id: row.id,
    source: 'org' as const,
    orgId: row.orgId,
    routeToken: row.routeToken,
    version: row.version,
  };
  const hook = webhookSecret === null ? null : new Secret(webhookSecret);
  switch (row.vendor) {
    case 'openai':
      return {
        ...base,
        vendor: 'openai',
        projectId: required(publicFields, 'project_id'),
        apiKey: new Secret(required(secrets, 'api_key')),
        webhookSecret: hook,
      };
    case 'twilio':
      return {
        ...base,
        vendor: 'twilio',
        accountSid: required(publicFields, 'account_sid'),
        apiKeySid: required(publicFields, 'api_key_sid'),
        apiKeySecret: new Secret(required(secrets, 'api_key_secret')),
        authToken: new Secret(required(secrets, 'auth_token')),
      };
    case 'ultravox':
      return { ...base, vendor: 'ultravox', apiKey: new Secret(required(secrets, 'api_key')), webhookSecret: hook };
    case 'elevenlabs':
      return { ...base, vendor: 'elevenlabs', apiKey: new Secret(required(secrets, 'api_key')), webhookSecret: hook };
    case 'telnyx':
      return { ...base, vendor: 'telnyx', apiKey: new Secret(required(secrets, 'api_key')), webhookSecret: hook };
  }
}

/** The secret whose last 4 characters the API shows (7.5 "Access"): the key, or Twilio's auth token. */
export function shownSecret(credential: Credential): Secret {
  return credential.vendor === 'twilio' ? credential.authToken : credential.apiKey;
}

/**
 * An OpenAI credential without its webhook secret stays `unverified` (7.5 "Webhooks"; contracts Q5):
 * nothing can verify its project's webhooks, so no trunk or bridge may point at it.
 */
export function awaitsWebhookSecret(credential: Credential): boolean {
  return credential.vendor === 'openai' && credential.webhookSecret === null;
}

/** A vendor's name as people read it, for emails. */
export const VENDOR_NAMES: Readonly<Record<Vendor, string>> = {
  openai: 'OpenAI',
  twilio: 'Twilio',
  ultravox: 'Ultravox',
  elevenlabs: 'ElevenLabs',
  telnyx: 'Telnyx',
};
