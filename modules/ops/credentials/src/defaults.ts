// The operator's default credentials (design 7.5 "Default credential"), read from the environment
// at boot: `env:<vendor>`, version 1 (contracts Q73), with route token `env_<vendor>`, which the
// operator's own webhooks use: `https://<edge>/hooks/openai/env_openai` (10.1; runbook.md).

import {
  type ApiKeyVendor,
  type Credential,
  type DefaultCredentialId,
  Secret,
  type Vendor,
} from '@devresponse/voice-contracts';
import type { CredentialsEnvValues } from './env.ts';

/** The defaults by vendor. A vendor without one throws when asked (QUESTIONS.md Q4). */
export type DefaultCredentials = Partial<Record<Vendor, Credential>>;

export const DEFAULT_VERSION = 1;

export function defaultId(vendor: Vendor): DefaultCredentialId {
  return `env:${vendor}`;
}

export function defaultRouteToken(vendor: Vendor): string {
  return `env_${vendor}`;
}

export function isDefaultId(id: string): id is DefaultCredentialId {
  return id.startsWith('env:');
}

function meta(vendor: Vendor) {
  return {
    id: defaultId(vendor),
    source: 'default' as const,
    orgId: null,
    routeToken: defaultRouteToken(vendor),
    version: DEFAULT_VERSION,
  };
}

/** The defaults from the variables in env.ts: OpenAI and Twilio always, the fallback vendors when set. */
export function defaultCredentialsFromEnv(
  values: Pick<
    CredentialsEnvValues,
    | 'OPENAI_API_KEY'
    | 'OPENAI_PROJECT_ID'
    | 'OPENAI_WEBHOOK_SECRET'
    | 'TWILIO_ACCOUNT_SID'
    | 'TWILIO_API_KEY_SID'
    | 'TWILIO_API_KEY_SECRET'
    | 'TWILIO_AUTH_TOKEN'
    | 'ULTRAVOX_API_KEY'
    | 'ULTRAVOX_WEBHOOK_SECRET'
    | 'ELEVENLABS_API_KEY'
    | 'ELEVENLABS_WEBHOOK_SECRET'
    | 'TELNYX_API_KEY'
    | 'TELNYX_WEBHOOK_SECRET'
  >,
): DefaultCredentials {
  const defaults: DefaultCredentials = {
    openai: {
      ...meta('openai'),
      vendor: 'openai',
      projectId: values.OPENAI_PROJECT_ID,
      apiKey: new Secret(values.OPENAI_API_KEY),
      webhookSecret: new Secret(values.OPENAI_WEBHOOK_SECRET),
    },
    twilio: {
      ...meta('twilio'),
      vendor: 'twilio',
      accountSid: values.TWILIO_ACCOUNT_SID,
      apiKeySid: values.TWILIO_API_KEY_SID,
      apiKeySecret: new Secret(values.TWILIO_API_KEY_SECRET),
      authToken: new Secret(values.TWILIO_AUTH_TOKEN),
    },
  };
  const apiKeyDefault = (vendor: ApiKeyVendor, key: string | undefined, webhook: string | undefined): void => {
    if (key === undefined) return;
    defaults[vendor] = {
      ...meta(vendor),
      vendor,
      apiKey: new Secret(key),
      webhookSecret: webhook === undefined ? null : new Secret(webhook),
    } as Credential;
  };
  apiKeyDefault('ultravox', values.ULTRAVOX_API_KEY, values.ULTRAVOX_WEBHOOK_SECRET);
  apiKeyDefault('elevenlabs', values.ELEVENLABS_API_KEY, values.ELEVENLABS_WEBHOOK_SECRET);
  apiKeyDefault('telnyx', values.TELNYX_API_KEY, values.TELNYX_WEBHOOK_SECRET);
  return defaults;
}
