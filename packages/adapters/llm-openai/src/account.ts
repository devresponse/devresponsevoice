// What both of OpenAI's models here share: whose key a request carries, its headers, and how OpenAI
// says an account can't be used.

import {
  type CredentialBinding,
  type CredentialResolver,
  type OpenAiCredential,
  VendorError,
} from '@devresponse/voice-contracts';
import { type Classify, field, wordsOf } from './http.ts';

/**
 * Error codes and types that mean the account can't be used, whatever the status: an exhausted quota,
 * a billing limit, an inactive or terminated account (Q6, Q194).
 */
export const QUOTA_CODES = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'billing_not_active',
  'access_terminated',
  'account_deactivated',
]);

/** Reads OpenAI's error body: a quota code is `quota`, whatever the status (Q6, Q194). */
export const classify: Classify = ({ status, body }) => {
  const error = field(body, 'error');
  const code = field(error, 'code');
  const type = field(error, 'type');
  if ((typeof code === 'string' && QUOTA_CODES.has(code)) || (typeof type === 'string' && QUOTA_CODES.has(type))) {
    return 'quota';
  }
  if (status === 429 && /exceeded your current quota|billing details/.test(wordsOf(body))) return 'quota';
  return null;
};

/** The credential a request carries (7.5; Q4, Q17), read again at every request. */
export async function credentialOf(
  {
    bind,
    credentials,
  }: {
    bind?: CredentialBinding | undefined;
    credentials: Pick<CredentialResolver, 'credentialFor' | 'byId'>;
  },
  adapter: string,
): Promise<OpenAiCredential> {
  if (bind !== undefined && 'credential' in bind) {
    const credential = bind.credential;
    if (credential.vendor !== 'openai') {
      throw new VendorError({
        kind: 'invalid_request',
        adapter,
        message: `${adapter}: a ${credential.vendor} credential can't be used at openai`,
      });
    }
    return credential;
  }
  if (bind !== undefined) return credentials.credentialFor(bind.orgId, 'openai');
  const fallback = await credentials.byId('env:openai');
  if (fallback === null || fallback.vendor !== 'openai') {
    throw new VendorError({
      kind: 'auth',
      adapter,
      message: `${adapter}: the operator's default OpenAI key (OPENAI_API_KEY) is not set`,
    });
  }
  return fallback;
}

export function headersOf(credential: OpenAiCredential): Record<string, string> {
  return {
    authorization: `Bearer ${credential.apiKey.reveal()}`,
    ...(credential.projectId === '' ? {} : { 'openai-project': credential.projectId }),
  };
}
