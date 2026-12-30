// The adapter and the fake it talks to, on one clock that a test can move on.

import { Secret } from '@devresponse/voice-contracts';
import { type AuthorizeNetSettings, createAuthorizeNetBilling } from '../src/index.ts';
import { FakeAuthorizeNet } from './fake-authorizenet.ts';

export const LOGIN_ID = 'made-up-login';
export const TRANSACTION_KEY = 'made-up-key';
export const SIGNATURE_KEY = 'made-up-signature-key';

export function setup(overrides: Partial<AuthorizeNetSettings> = {}) {
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const advance = (ms: number) => {
    offset += ms;
  };
  const vendor = new FakeAuthorizeNet({
    loginId: LOGIN_ID,
    transactionKey: TRANSACTION_KEY,
    signatureKey: SIGNATURE_KEY,
    now,
    advanceTo: (at) => advance(at.getTime() - now().getTime()),
  });
  const subject = createAuthorizeNetBilling({
    loginId: LOGIN_ID,
    transactionKey: new Secret(TRANSACTION_KEY),
    signatureKey: new Secret(SIGNATURE_KEY),
    mode: 'test',
    currency: 'CAD',
    apiUrl: 'https://api.authorizenet.test/xml/v1/request.api',
    fetch: vendor.fetch,
    timeoutMs: 100,
    now,
    ...overrides,
  });
  return { vendor, subject, now, advance };
}
