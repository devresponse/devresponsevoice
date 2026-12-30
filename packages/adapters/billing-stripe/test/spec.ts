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

function setup() {
  const vendor = new FakeStripe({ secretKey, webhookSecret });
  const using = (tax: boolean) =>
    createStripeBilling({
      secretKey: new Secret(secretKey),
      webhookSecret: new Secret(webhookSecret),
      tax,
      fetch: async (request) => {
        await ask(request.clone());
        return vendor.fetch(request);
      },
    });
  return { vendor, using };
}

billingProviderContract('stripe (requests checked by stripe-mock)', {
  skip: ['failures'],
  create: () => {
    const { vendor, using } = setup();
    return { subject: using(true), driver: vendor };
  },
});

describe('Stripe’s specification', () => {
  it('has the requests that follow a failure or a change of settings', async () => {
    const { vendor, using } = setup();
    const stripe = using(false);
    const customerId = await stripe.saveCustomer({
      customerId: null,
      orgId: 'org_1',
      name: 'Example',
      email: 'billing@example.com',
    });
    const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
    const month = { id: 'starter-month@1', name: 'Starter', interval: 'month' as const, amount: cad(3_700) };
    // The page is looked for, and opened again.
    vendor.failOn({ method: 'POST', path: /\/checkout\/sessions$/, status: 500 });
    const { checkoutId } = await stripe.checkout({
      orderId: 'order_1',
      orgId: 'org_1',
      customerId,
      lines: [{ item: month, quantity: 1 }],
      discount: null,
      tax: null,
      keepCard: true,
      returnUrl: 'https://example.com/back',
      cancelUrl: 'https://example.com/cancel',
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    vendor.pay(checkoutId);
    const page = await stripe.read({ kind: 'checkout', id: checkoutId });
    const subscriptionId = page?.kind === 'checkout' ? page.subscriptionId : null;
    // The sales tax was switched on since.
    const terms = { lines: [{ item: month, quantity: 1 }], cancel: false, paused: false, discount: null };
    await using(true).renewals.set(subscriptionId ?? '', terms);
    // A draft is deleted.
    vendor.failOn({ method: 'POST', path: /\/finalize$/, status: 429 });
    const broken = await stripe
      .charge({
        orderId: 'order_2',
        orgId: 'org_1',
        customerId,
        description: 'Upgrade',
        amount: cad(5_000),
        tax: null,
        startedBy: 'customer',
      })
      .catch(() => null);
    expect(broken).toBeNull();
    const all = await stripe.charges(new Date(0), new Date('2100-01-01T00:00:00Z'));
    await stripe.giveUp(all.find((charge) => charge.orderId === 'order_2')?.id ?? '');
    expect([...seen]).toContain('DELETE /v1/invoices/…');
    expect([...seen]).toContain('GET /v1/checkout/sessions');
  });

  it('has every request the adapter sends', () => {
    expect([...refused]).toEqual([]);
    expect(seen.size).toBeGreaterThan(25);
  });
});

afterAll(() => {
  console.log([...seen].sort().join('\n'));
});
