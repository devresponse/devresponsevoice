// A read-only smoke check of the adapter against a real Twilio account (README "Running against
// Twilio"; contracts Q81). Never run in CI: no vendor key is in GitHub (AGENTS.md, "Where keys live").
// The operator runs it with a test account's keys in the shell:
//   TWILIO_ACCOUNT_SID=... TWILIO_API_KEY_SID=... TWILIO_API_KEY_SECRET=... TWILIO_AUTH_TOKEN=... \
//     bun packages/adapters/carrier-twilio/test/live.ts
// It validates the credential (7.5 "Validation") and searches numbers; it buys, creates and dials
// nothing. The full contract suite needs a vendor side that can offer numbers, sign as any account and
// fail on demand, which a live account can't: it runs against the HTTP fake until phase 0's recordings.

import { Secret, type TwilioCredential } from '@devresponse/voice-contracts';
import { createTwilioCarrier } from '../src/index.ts';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Set ${name} in the shell to run the check against Twilio.`);
  return value;
}

const credential: TwilioCredential = {
  id: 'env:twilio',
  source: 'default',
  orgId: null,
  routeToken: 'rt_live_check',
  version: 1,
  vendor: 'twilio',
  accountSid: required('TWILIO_ACCOUNT_SID'),
  apiKeySid: required('TWILIO_API_KEY_SID'),
  apiKeySecret: new Secret(required('TWILIO_API_KEY_SECRET')),
  authToken: new Secret(required('TWILIO_AUTH_TOKEN')),
};

const carrier = createTwilioCarrier({
  credentials: {
    credentialFor: async () => credential as never,
    byId: async (id) => (id === credential.id ? credential : null),
    byRouteToken: async (_vendor, token) => (token === credential.routeToken ? credential : null),
  },
});

await carrier.check(credential);
console.log('check: the account takes the key');
const numbers = await carrier.searchNumbers({ country: 'CA', areaCode: '514' });
console.log(`searchNumbers: ${numbers.length} numbers offered in 514`);
