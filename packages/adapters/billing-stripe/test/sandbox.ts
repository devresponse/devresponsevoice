// A first purchase in Stripe's test mode, step by step, for the operator (README, "In Stripe's test
// mode"). Somebody pays on the two pages it prints; it says what Stripe answered at every step, and ends
// the subscription. It refuses a live key.

import type { ProviderRecord, ProviderRecordKind, SoldItem } from '@devresponse/voice-contracts';
import { createStripeBilling } from '../src/index.ts';

const stripe = createStripeBilling();
if (stripe.mode !== 'test') throw new Error('STRIPE_SECRET_KEY must be a test key: sk_test_… or rk_test_…');

const run = `try${Date.now().toString(36)}`;
const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const item = (key: string, name: string, interval: SoldItem['interval'], amount: number): SoldItem => ({
  id: `sandbox-${key}@1`,
  name: `Sandbox ${name}`,
  interval,
  amount: cad(amount),
});
const MONTH = item('month', 'Starter', 'month', 3_700);
const YEAR = item('year', 'Pro, a year', 'year', 87_000);
const PACK = item('pack', 'credits', null, 2_000);

function say(step: string, answer: unknown): void {
  console.log(`\n${step}\n${JSON.stringify(answer, null, 2)}`);
}

async function read<K extends ProviderRecordKind>(kind: K, id: string | null) {
  const record = id === null ? null : await stripe.read({ kind, id });
  if (record === null) throw new Error(`Stripe has no ${kind} ${id}`);
  return record as Extract<ProviderRecord, { kind: K }>;
}

async function sell(orderId: string, sold: SoldItem, customerId: string) {
  const { checkoutId, url } = await stripe.checkout({
    orderId,
    orgId: 'org_sandbox',
    customerId,
    lines: [{ item: sold, quantity: 1 }],
    discount: { id: 'promo_sandbox', name: 'SANDBOX', off: { percent: 10 }, payments: 1 },
    tax: null,
    keepCard: true,
    returnUrl: 'https://example.com/paid',
    cancelUrl: 'https://example.com/canceled',
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  console.log(`\nPay here with the card 4242 4242 4242 4242, any later date and any code:\n${url}`);
  for (let tries = 0; tries < 200; tries += 1) {
    const checkout = await read('checkout', checkoutId);
    if (checkout.status === 'paid') return checkout;
    if (checkout.status === 'expired') throw new Error('the page expired');
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  throw new Error('nobody paid within ten minutes');
}

await stripe.check();
const customerId = await stripe.saveCustomer({
  customerId: null,
  orgId: 'org_sandbox',
  name: 'Sandbox Bakery',
  email: 'billing@example.com',
});

const pack = await sell(`${run}-pack`, PACK, customerId);
say('The pack', await read('charge', pack.chargeId));
const ask = {
  refundId: `${run}-refund`,
  chargeId: pack.chargeId ?? '',
  amount: cad(900),
  tax: null,
  reason: 'Sandbox',
};
say('Half of it back', await stripe.refund(ask));

const started = await sell(`${run}-plan`, MONTH, customerId);
say('The first month', await read('charge', started.chargeId));
const id = started.subscriptionId ?? '';
try {
  const same = { lines: [{ item: MONTH, quantity: 1 }], cancel: false, paused: false, discount: null };
  const less = { id: `${run}-less`, name: 'SANDBOX', off: { percent: 10 }, payments: 2 };
  say('The card moved to the customer', await stripe.renewals.set(id, same));
  say('Yearly from the renewal', await stripe.renewals.set(id, { ...same, lines: [{ item: YEAR, quantity: 1 }] }));
  say('With a discount', await stripe.renewals.set(id, { ...same, discount: less }));
  say('And back', await stripe.renewals.set(id, { ...same, cancel: true }));
  const charge = { orderId: `${run}-upgrade`, orgId: 'org_sandbox', customerId, description: 'Sandbox upgrade' };
  say('The saved card', await stripe.charge({ ...charge, amount: cad(5_000), tax: null, startedBy: 'customer' }));
  say('The customer’s page', await stripe.customerPage({ customerId, returnUrl: 'https://example.com' }));
} finally {
  await stripe.renewals.end(id);
}
say('Ended', await read('subscription', id));
say(
  'Everything of the last hour',
  await stripe.charges(new Date(Date.now() - 3_600_000), new Date(Date.now() + 60_000)),
);
