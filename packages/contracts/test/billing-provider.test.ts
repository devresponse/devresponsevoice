// FakeBillingProvider against billingProviderContract as each provider, then what only the fake has.

import { createHmac } from 'node:crypto';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  FAKE_BILLING_SIGNATURE_HEADER,
  FAKE_BILLING_WEBHOOK_SECRET,
  FakeBillingProvider,
} from '../src/fakes/billing-provider.ts';
import { billingProviderContract } from '../src/suites/billing-provider.ts';
import type { CheckoutRequest, SoldItem } from '../src/vendors/billing-provider.ts';

billingProviderContract('FakeBillingProvider (stripe)', {
  create: () => {
    const provider = new FakeBillingProvider({ now: () => new Date() });
    return { subject: provider, driver: provider };
  },
});

billingProviderContract('FakeBillingProvider (authorizenet)', {
  skip: ['renewals'],
  create: () => {
    const provider = new FakeBillingProvider({ id: 'authorizenet', now: () => new Date() });
    return { subject: provider, driver: provider };
  },
});

const PACK: SoldItem = {
  id: 'pack-500-cad@1',
  name: '500 AI credits',
  interval: null,
  amount: { amountMinor: 1_200, currency: 'CAD' },
};
const CUSTOMER = { customerId: null, orgId: 'org_1', name: 'Example', email: 'billing@example.com' };

const sale = (customerId: string): CheckoutRequest => ({
  orderId: 'order_1',
  orgId: 'org_1',
  customerId,
  lines: [{ item: PACK, quantity: 1 }],
  discount: null,
  tax: null,
  keepCard: false,
  returnUrl: 'https://voice.example.com/billing',
  cancelUrl: 'https://voice.example.com/billing',
  expiresAt: new Date('2026-01-01T12:00:00Z'),
});

describe('FakeBillingProvider', () => {
  it('stands for a provider whose keys are not set: nothing can be bought', async () => {
    const provider = new FakeBillingProvider({ mode: null });
    expect(provider.mode).toBeNull();
    await expect(provider.saveCustomer(CUSTOMER)).rejects.toMatchObject({ name: 'VendorError', kind: 'auth' });
    await expect(provider.check()).rejects.toMatchObject({ kind: 'auth' });
  });

  it('takes no webhook when no secret is set, also one signed with an empty key', async () => {
    const provider = new FakeBillingProvider({ webhookSecret: null });
    const at = String(Date.parse('2026-01-01T00:00:00Z') / 1_000);
    const body = '{"messages":[]}';
    const mac = createHmac('sha256', '').update(`${at}.${body}`).digest('hex');
    const request = new Request('https://voice.example.com/hooks/billing/stripe', {
      method: 'POST',
      headers: { [FAKE_BILLING_SIGNATURE_HEADER]: `t=${at},v1=${mac}` },
      body,
    });
    await expect(provider.webhook(request)).rejects.toThrow('no webhook secret');
  });

  it('signs as its header says, and skips a message about a record nobody reads', async () => {
    const provider = new FakeBillingProvider();
    const at = String(Date.parse('2026-01-01T00:00:00Z') / 1_000);
    const message = { id: 'msg_1', type: 'x', occurredAt: '2026-01-01T00:00:00Z' };
    const body = JSON.stringify({
      messages: [
        { ...message, about: { kind: 'balance', id: 'b_1' } },
        { ...message, about: { kind: 'charge', id: 'ch_1' } },
      ],
    });
    const mac = createHmac('sha256', FAKE_BILLING_WEBHOOK_SECRET).update(`${at}.${body}`).digest('hex');
    const request = new Request('https://voice.example.com/hooks/billing/stripe', {
      method: 'POST',
      headers: { [FAKE_BILLING_SIGNATURE_HEADER]: `t=${at},v1=${mac}` },
      body,
    });
    const messages = await provider.webhook(request);
    expect(messages.map(({ about }) => about)).toEqual([{ kind: 'charge', id: 'ch_1' }]);
  });

  it('closes a page by its clock, with nobody saying so', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const provider = new FakeBillingProvider({ now: () => now });
    const page = await provider.checkout(sale(await provider.saveCustomer(CUSTOMER)));
    now = new Date('2026-01-01T12:00:00Z');
    expect(await provider.read({ kind: 'checkout', id: page.checkoutId })).toMatchObject({ status: 'expired' });
    expect(() => provider.pay(page.checkoutId)).toThrow('closed');
  });

  it('opens a page by posting a form where the provider works that way', async () => {
    const provider = new FakeBillingProvider({ id: 'authorizenet' });
    const customerId = await provider.saveCustomer(CUSTOMER);
    const page = await provider.checkout({ ...sale(customerId), tax: { amountMinor: 156, currency: 'CAD' } });
    expect(page.fields).not.toBeNull();
    await expect(provider.checkout({ ...sale(customerId), orderId: 'order_2' })).rejects.toMatchObject({
      kind: 'invalid_request',
    });
  });

  it('answers copies: a caller changes nothing in it', async () => {
    const provider = new FakeBillingProvider();
    const page = await provider.checkout(sale(await provider.saveCustomer(CUSTOMER)));
    const read = await provider.read({ kind: 'checkout', id: page.checkoutId });
    if (read?.kind === 'checkout') read.status = 'paid';
    expect(await provider.read({ kind: 'checkout', id: page.checkoutId })).toMatchObject({ status: 'open' });
  });
});
