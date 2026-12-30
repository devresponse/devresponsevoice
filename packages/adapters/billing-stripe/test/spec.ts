// Checks every request the adapter sends against Stripe's own published specification: the adapter's
// tests run once more, and each request also goes to stripe-mock, Stripe's server that answers a request
// it would accept and refuses an unknown or missing parameter. Nothing leaves this computer.
//
//   docker run -d --name stripe-mock --network host stripe/stripe-mock:v0.208.0
//   STRIPE_MOCK_URL=http://localhost:12111 bun test ./packages/adapters/billing-stripe/test/spec.ts

import { Secret } from '@devresponse/voice-contracts';
import { billingProviderContract } from '@devresponse/voice-contracts/suites';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { createStripeBilling } from '../src/index.ts';
import { FakeStripe } from './fake-stripe.ts';

const url = process.env.STRIPE_MOCK_URL;
if (url === undefined || !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(url)) {
  throw new Error('set STRIPE_MOCK_URL to a stripe-mock on this computer');
}
const secretKey = ['sk', 'test', 'specification'].join('_');
const webhookSecret = 'made-up';
const seen = new Set<string>();
const refused = new Set<string>();

/** Asks stripe-mock the same thing. It knows no object, so only what it says about the request counts. */
async function ask(request: Request): Promise<void> {
  const { pathname, search } = new URL(request.url);
  const body = request.method === 'GET' ? undefined : await request.text();
  const answer = await fetch(`${url}${pathname}${search}`, {
    method: request.method,
    headers: { authorization: `Bearer ${secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    ...(body === undefined ? {} : { body }),
  });
  const what = `${request.method} ${pathname.replace(/\/\w+_(\d{14}|nothing_has_this_id)/g, '/…')}`;
  seen.add(what);
  if (!answer.ok) refused.add(`${what}: ${await answer.text()}`);
  else await answer.arrayBuffer();
}

billingProviderContract('stripe (requests checked by stripe-mock)', {
  skip: ['failures'],
  create: () => {
    const vendor = new FakeStripe({ secretKey, webhookSecret });
    const subject = createStripeBilling({
      secretKey: new Secret(secretKey),
      webhookSecret: new Secret(webhookSecret),
      tax: true,
      fetch: async (request) => {
        await ask(request.clone());
        return vendor.fetch(request);
      },
    });
    return { subject, driver: vendor };
  },
});

describe('Stripe’s specification', () => {
  it('has every request the adapter sends', () => {
    expect([...refused]).toEqual([]);
    expect(seen.size).toBeGreaterThan(25);
  });
});

afterAll(() => {
  console.log([...seen].sort().join('\n'));
});
