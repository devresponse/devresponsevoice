// FakeBillingProvider against billingProviderContract (14.2 to 14.9) as Polar, Stripe and Paddle,
// with no feature skipped, then its own test controls and the fake webhook signature its header
// documents.

import { createHmac } from 'node:crypto';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import type { OrgId } from '../src/common.ts';
import { INBOUND_WEBHOOKS } from '../src/constants.ts';
import { FAKE_BILLING_SIGNATURE_HEADER, FakeBillingProvider } from '../src/fakes/billing-provider.ts';
import { type BillingProviderDriver, billingProviderContract } from '../src/suites/billing-provider.ts';
import type { SuiteInstance } from '../src/suites/instance.ts';
import {
  type BillingAccount,
  type BillingEvent,
  type BillingProvider,
  type BillingProviderId,
  type Catalog,
  CatalogSchema,
} from '../src/vendors/billing-provider.ts';
import { VendorError } from '../src/vendors/errors.ts';

/** A clock a test moves by hand. */
class ManualClock {
  #ms: number;
  readonly now = (): Date => new Date(this.#ms);

  constructor(start = '2026-12-04T09:00:00Z') {
    this.#ms = Date.parse(start);
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** Instances the suite created and hasn't disposed of: it disposes of each one after its test. */
const undisposed = new Set<object>();

/** A suite instance whose disposal is seen. */
function tracked(
  subject: BillingProvider,
  driver: BillingProviderDriver,
): SuiteInstance<BillingProvider, BillingProviderDriver> {
  const token = {};
  undisposed.add(token);
  return {
    subject,
    driver,
    dispose: () => {
      undisposed.delete(token);
    },
  };
}

afterAll(() => {
  expect(undisposed.size).toBe(0);
});

// The fake passes its suite, as each provider ----------------------------------------------------------------

for (const id of ['polar', 'stripe', 'paddle'] as const) {
  billingProviderContract(`FakeBillingProvider (${id})`, {
    create: () => {
      const clock = new ManualClock();
      const provider = new FakeBillingProvider({ id, now: clock.now });
      return tracked(provider, provider);
    },
  });
}

billingProviderContract('FakeBillingProvider (polar, usage at the cycle close)', {
  create: () => {
    const provider = new FakeBillingProvider({ id: 'polar', usageTiming: 'cycle_close' });
    return tracked(provider, provider);
  },
});

// The fake's test controls --------------------------------------------------------------------------------

const SECRET = 'fake-billing-test-secret';
const CONTACT = { email: 'billing@example.com', name: 'Example organization' };
const RETURN_URL = 'https://voice.example.com/billing/return';

function cad(amountMinor: number): { amount_minor: number; currency: string } {
  return { amount_minor: amountMinor, currency: 'CAD' };
}

/** A one-plan catalog (14.3): Starter monthly in CAD, and the own-key minute rate. */
function catalog(options: { retired?: boolean } = {}): Catalog {
  return CatalogSchema.parse({
    version: 1,
    plans: [
      {
        key: 'starter',
        name: 'Starter',
        managed: false,
        allowances: { voice_minutes: 150, text_segments: 50, transfers: 20, phone_numbers: 1 },
        outbound: 'callbacks_and_reminders',
        call_limit_seconds: 1_800,
        prices: [
          {
            key: 'starter-month-cad',
            version: 1,
            interval: 'month',
            currency: 'CAD',
            amount_minor: 3700,
            overage: { per_minute: cad(20), per_text_segment: cad(2), per_transfer: cad(2) },
            extras: [{ key: 'own-key-minute-cad', version: 1 }],
            retired: options.retired ?? false,
          },
        ],
      },
    ],
    extras: [
      {
        key: 'own-key-minute-cad',
        kind: 'own_key_minute',
        version: 1,
        currency: 'CAD',
        amount_minor: 3,
        retired: false,
      },
    ],
  });
}

function accountOf(
  provider: BillingProviderId,
  orgId: OrgId,
  ids: { customer?: string; subscription?: string; price?: string } = {},
): BillingAccount {
  return {
    orgId,
    state: ids.subscription === undefined ? 'free' : 'active',
    provider,
    providerCustomerId: ids.customer ?? null,
    providerSubscriptionId: ids.subscription ?? null,
    priceId: ids.price ?? null,
    currency: 'CAD',
    cycleStart: new Date('2026-12-01T00:00:00Z'),
    cycleEnd: new Date('2027-01-01T00:00:00Z'),
    paidUntil: null,
    cap: null,
  };
}

/** Syncs the catalog and subscribes the organization to Starter monthly; the webhooks so far are taken. */
async function subscribed(provider: FakeBillingProvider, orgId: OrgId): Promise<BillingAccount> {
  await provider.syncCatalog(catalog(), { dryRun: false });
  const price = provider.price('starter-month-cad', 1)?.providerId ?? 'missing';
  const customer = await provider.ensureCustomer(accountOf(provider.id, orgId), CONTACT);
  const page = await provider.checkout({
    account: accountOf(provider.id, orgId, { customer }),
    priceId: price,
    returnUrl: RETURN_URL,
  });
  if (!('url' in page)) throw new Error('expected a checkout page');
  const done = provider.completeCheckout(page.url);
  await provider.takeWebhooks(SECRET);
  return accountOf(provider.id, orgId, { customer, subscription: done.providerSubscriptionId, price });
}

async function eventsOf(provider: FakeBillingProvider): Promise<BillingEvent[]> {
  const requests = await provider.takeWebhooks(SECRET);
  return (await Promise.all(requests.map((request) => provider.parseWebhook(request, SECRET)))).flat();
}

/** The default clock's now, 2026-01-01T00:00:00Z, in whole seconds since the epoch. */
const DEFAULT_T = Date.UTC(2026, 0, 1) / 1_000;
const HOOK_URL = 'https://voice.invalid/hooks/billing/polar';
const REPLAY_WINDOW_MS = INBOUND_WEBHOOKS.REPLAY_WINDOW_MS;

/**
 * The documented fake signature, computed apart from the fake: `t=<t>,v1=<mac>`, the MAC the
 * lowercase hex HMAC-SHA256 of `<t>.` and the body.
 */
async function documentedSignature(secret: string, body: string, t: number): Promise<string> {
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(`${t}.${body}`)));
  return `t=${t},v1=${Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The documented fake signature with the empty key, as a forger signs it, computed apart from the
 * fake: node:crypto takes the empty key, which WebCrypto refuses.
 */
function emptyKeySignature(body: string, t: number): string {
  return `t=${t},v1=${createHmac('sha256', '').update(`${t}.${body}`).digest('hex')}`;
}

function hook(body: string, signature: string): Request {
  return new Request(HOOK_URL, { method: 'POST', headers: { [FAKE_BILLING_SIGNATURE_HEADER]: signature }, body });
}

const PAST_DUE: BillingEvent = {
  type: 'subscription.past_due',
  provider: 'polar',
  providerEventId: 'polar_evt_test',
  occurredAt: new Date('2026-12-04T09:00:00Z'),
  orgId: 'org_a',
  providerCustomerId: 'polar_cus_test',
  providerSubscriptionId: 'polar_sub_test',
};

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

describe('FakeBillingProvider test controls', () => {
  it('signs webhooks as its header documents: the time in seconds, and hex HMAC-SHA256 of it and the raw JSON body (12, 14.6, 14.9)', async () => {
    const provider = new FakeBillingProvider();
    const request = await provider.signWebhook([PAST_DUE], SECRET);
    const body = await request.clone().text();
    expect(body).toBe(JSON.stringify({ events: [PAST_DUE] }));
    expect(request.headers.get(FAKE_BILLING_SIGNATURE_HEADER)).toBe(await documentedSignature(SECRET, body, DEFAULT_T));
    expect(await provider.parseWebhook(request, SECRET)).toEqual([PAST_DUE]);
    const later = await provider.signWebhook([PAST_DUE], SECRET, new Date((DEFAULT_T + 60) * 1_000 + 999));
    expect(later.headers.get(FAKE_BILLING_SIGNATURE_HEADER)).toBe(
      await documentedSignature(SECRET, body, DEFAULT_T + 60),
    );
  });

  it('skips event types it does not know, as providers send many (14.6)', async () => {
    const provider = new FakeBillingProvider();
    const body = JSON.stringify({ events: [{ type: 'customer.created', id: 'cus_other' }, PAST_DUE] });
    const request = hook(body, await documentedSignature(SECRET, body, DEFAULT_T));
    expect(await provider.parseWebhook(request, SECRET)).toEqual([PAST_DUE]);
  });

  it('refuses a malformed signature, or a signing time changed after signing (12, 14.9)', async () => {
    const provider = new FakeBillingProvider();
    const body = JSON.stringify({ events: [PAST_DUE] });
    const signed = await documentedSignature(SECRET, body, DEFAULT_T);
    const mac = signed.slice(signed.indexOf('v1=') + 'v1='.length);
    expect(await caught(provider.parseWebhook(hook(body, signed), SECRET))).toBeNull();
    const refused = [
      mac,
      `t=${DEFAULT_T}`,
      `v1=${mac},t=${DEFAULT_T}`,
      `t=${DEFAULT_T},v1=${mac.toUpperCase()}`,
      `t=${DEFAULT_T}.5,v1=${mac}`,
      `t=${DEFAULT_T - 1},v1=${mac}`,
    ];
    for (const signature of refused) {
      expect(await caught(provider.parseWebhook(hook(body, signature), SECRET))).toBeInstanceOf(Error);
    }
  });

  it('checks the signing time against its clock when it parses: up to the replay window before or after now, edges included (12)', async () => {
    const clock = new ManualClock();
    const provider = new FakeBillingProvider({ now: clock.now });
    const signedNow = await provider.signWebhook([PAST_DUE], SECRET);
    const ahead = await provider.signWebhook([PAST_DUE], SECRET, new Date(clock.now().getTime() + REPLAY_WINDOW_MS));
    const tooFarAhead = await provider.signWebhook(
      [PAST_DUE],
      SECRET,
      new Date(clock.now().getTime() + REPLAY_WINDOW_MS + 1_000),
    );
    expect(await caught(provider.parseWebhook(ahead.clone(), SECRET))).toBeNull();
    expect(await caught(provider.parseWebhook(tooFarAhead.clone(), SECRET))).toBeInstanceOf(Error);
    clock.advance(REPLAY_WINDOW_MS);
    expect(await caught(provider.parseWebhook(signedNow.clone(), SECRET))).toBeNull();
    clock.advance(1);
    expect(await caught(provider.parseWebhook(signedNow.clone(), SECRET))).toBeInstanceOf(Error);
    expect(await caught(provider.parseWebhook(tooFarAhead.clone(), SECRET))).toBeNull();
  });

  it('signs the webhooks it hands over at its now, or the offset asked, and tells its now (12)', async () => {
    const clock = new ManualClock();
    const provider = new FakeBillingProvider({ now: clock.now });
    expect(provider.now()).toEqual(new Date('2026-12-04T09:00:00Z'));
    await provider.cancel(await subscribed(provider, 'org_a'), 'now');
    const [request] = await provider.takeWebhooks(SECRET, -REPLAY_WINDOW_MS);
    const t = Date.parse('2026-12-04T09:00:00Z') / 1_000 - REPLAY_WINDOW_MS / 1_000;
    expect(request?.headers.get(FAKE_BILLING_SIGNATURE_HEADER)).toBe(
      await documentedSignature(SECRET, (await request?.clone().text()) ?? '', t),
    );
    expect(await provider.takeWebhooks(SECRET)).toEqual([]);
  });

  it("refuses a webhook with no signature, with no secret to check it, or from another provider's account (14.9)", async () => {
    const polar = new FakeBillingProvider();
    const unsigned = new Request('https://voice.invalid/hooks/billing/polar', {
      method: 'POST',
      body: JSON.stringify({ events: [PAST_DUE] }),
    });
    expect(await caught(polar.parseWebhook(unsigned, SECRET))).toBeInstanceOf(Error);
    expect(await caught(polar.parseWebhook(await polar.signWebhook([PAST_DUE], SECRET), ''))).toBeInstanceOf(Error);
    const stripe = new FakeBillingProvider({ id: 'stripe' });
    expect(await caught(stripe.parseWebhook(await polar.signWebhook([PAST_DUE], SECRET), SECRET))).toBeInstanceOf(
      Error,
    );
  });

  it('signs with the empty key for an empty secret, as a forger could, and refuses that webhook too: it never checks with an empty key (14.9; Q2)', async () => {
    const provider = new FakeBillingProvider();
    await provider.cancel(await subscribed(provider, 'org_a'), 'now');
    const [forged] = await provider.takeWebhooks('');
    if (forged === undefined) throw new Error('expected the cancellation webhook');
    const body = await forged.clone().text();
    expect(forged.headers.get(FAKE_BILLING_SIGNATURE_HEADER)).toBe(emptyKeySignature(body, DEFAULT_T));
    expect(await caught(provider.parseWebhook(forged.clone(), ''))).toBeInstanceOf(Error);
    const signed = await provider.signWebhook([PAST_DUE], '');
    expect(signed.headers.get(FAKE_BILLING_SIGNATURE_HEADER)).toBe(
      emptyKeySignature(JSON.stringify({ events: [PAST_DUE] }), DEFAULT_T),
    );
    expect(await caught(provider.parseWebhook(signed, ''))).toBeInstanceOf(Error);
  });

  it('takes usage as it happens, except as Paddle, unless told otherwise (14.2)', () => {
    expect(new FakeBillingProvider().usageTiming).toBe('as_it_happens');
    expect(new FakeBillingProvider({ id: 'stripe' }).usageTiming).toBe('as_it_happens');
    expect(new FakeBillingProvider({ id: 'paddle' }).usageTiming).toBe('cycle_close');
    expect(new FakeBillingProvider({ id: 'paddle', usageTiming: 'as_it_happens' }).usageTiming).toBe('as_it_happens');
  });

  it('lists a meter per ledger kind only when it takes usage as it happens (14.4)', async () => {
    const polar = await new FakeBillingProvider().syncCatalog(catalog(), { dryRun: false });
    expect(
      polar.changes
        .filter((item) => item.kind === 'meter')
        .map((item) => item.key)
        .sort(),
    ).toEqual(['extra_numbers', 'overage_minutes', 'own_key_minutes', 'text_segments', 'transfers']);
    const paddle = await new FakeBillingProvider({ id: 'paddle' }).syncCatalog(catalog(), { dryRun: false });
    expect(paddle.changes.filter((item) => item.kind === 'meter')).toEqual([]);
  });

  it('shows each price version as the provider holds it, and its retirement (14.3, BL-5)', async () => {
    const provider = new FakeBillingProvider();
    await provider.syncCatalog(catalog(), { dryRun: false });
    expect(provider.price('starter-month-cad', 1)).toEqual({
      providerId: 'polar_price_1',
      key: 'starter-month-cad',
      version: 1,
      kind: 'plan',
      productId: 'polar_prod_1',
      interval: 'month',
      currency: 'CAD',
      amountMinor: 3700,
      retired: false,
    });
    expect(provider.price('own-key-minute-cad', 1)).toMatchObject({ kind: 'extra', productId: null, interval: null });
    expect(provider.price('starter-month-cad', 2)).toBeNull();
    await provider.syncCatalog(catalog({ retired: true }), { dryRun: false });
    expect(provider.price('starter-month-cad', 1)?.retired).toBe(true);
  });

  it('refuses a catalog CatalogSchema refuses with invalid_request, dry run or not, changing nothing (14.3; Q15)', async () => {
    const provider = new FakeBillingProvider();
    const broken = catalog();
    const price = broken.plans[0]?.prices[0];
    if (price !== undefined) price.extras = [{ key: 'own-key-minute-cad', version: 2 }];
    for (const dryRun of [true, false]) {
      const error = await caught(provider.syncCatalog(broken, { dryRun }));
      expect(error).toBeInstanceOf(VendorError);
      expect(error).toMatchObject({ kind: 'invalid_request', adapter: 'polar' });
    }
    expect(provider.price('starter-month-cad', 1)).toBeNull();
    expect(provider.price('own-key-minute-cad', 1)).toBeNull();
  });

  it('holds the extras a price sells as a set: listing them in another order changes nothing (BL-5; Q15)', async () => {
    const provider = new FakeBillingProvider();
    const withNumber = (order: 'number first' | 'key first'): Catalog => {
      const source = catalog();
      source.extras.push({
        key: 'extra-number-month-cad',
        kind: 'extra_phone_number_monthly',
        version: 1,
        currency: 'CAD',
        amount_minor: 300,
        retired: false,
      });
      const price = source.plans[0]?.prices[0];
      const number = { key: 'extra-number-month-cad', version: 1 };
      const key = { key: 'own-key-minute-cad', version: 1 };
      if (price !== undefined) price.extras = order === 'number first' ? [number, key] : [key, number];
      return source;
    };
    await provider.syncCatalog(withNumber('number first'), { dryRun: false });
    const again = await provider.syncCatalog(withNumber('key first'), { dryRun: false });
    expect(again.changes.filter((item) => item.action !== 'none')).toEqual([]);
  });

  it('gives the same IDs to the same calls: IDs come from counters (deterministic)', async () => {
    const [first, second] = [new FakeBillingProvider(), new FakeBillingProvider()];
    expect(await subscribed(first, 'org_a')).toEqual(await subscribed(second, 'org_a'));
  });

  it('starts a period on the clock for the price interval, kept within a shorter month (14.5)', async () => {
    const clock = new ManualClock('2027-01-31T10:00:00Z');
    const provider = new FakeBillingProvider({ now: clock.now });
    await provider.syncCatalog(catalog(), { dryRun: false });
    const price = provider.price('starter-month-cad', 1)?.providerId ?? 'missing';
    const customer = await provider.ensureCustomer(accountOf('polar', 'org_a'), CONTACT);
    const page = await provider.checkout({
      account: accountOf('polar', 'org_a'),
      priceId: price,
      returnUrl: RETURN_URL,
    });
    if (!('url' in page)) throw new Error('expected a checkout page');
    provider.completeCheckout(page.url);
    const active = (await eventsOf(provider)).find((event) => event.type === 'subscription.active');
    expect(active).toMatchObject({
      providerCustomerId: customer,
      periodStart: new Date('2027-01-31T10:00:00Z'),
      periodEnd: new Date('2027-02-28T10:00:00Z'),
    });
    expect(() => provider.completeCheckout(page.url)).toThrow();
    expect(() => provider.completeCheckout('https://fake-billing.invalid/polar/checkout/unknown')).toThrow();
  });

  it('puts the subscription past due when a renewal is not paid, with invoice.failed and subscription.past_due (14.5, 14.6)', async () => {
    const provider = new FakeBillingProvider();
    const account = await subscribed(provider, 'org_a');
    const subscription = account.providerSubscriptionId ?? 'missing';
    provider.renew(subscription, { paid: false });
    expect(provider.subscription(subscription)?.status).toBe('past_due');
    expect((await eventsOf(provider)).map((event) => event.type)).toEqual(['invoice.failed', 'subscription.past_due']);
    provider.renew(subscription);
    expect(provider.subscription(subscription)?.status).toBe('active');
    expect((await eventsOf(provider)).map((event) => event.type)).toEqual(['subscription.updated', 'invoice.paid']);
  });

  it('keeps a pending cancellation when a change is only scheduled for the cycle end, and withdraws it when a plan is picked now (14.5; Q203)', async () => {
    const provider = new FakeBillingProvider();
    const account = await subscribed(provider, 'org_a');
    const subscription = account.providerSubscriptionId ?? 'missing';
    // A second price of the plan, to move to: the yearly one.
    const base = catalog();
    const monthly = base.plans[0]?.prices[0];
    if (monthly === undefined) throw new Error('the catalog has a monthly price');
    const yearly = { ...monthly, key: 'starter-year-cad', interval: 'year' as const, amount_minor: 37000 };
    await provider.syncCatalog(
      CatalogSchema.parse({ ...base, plans: base.plans.map((plan) => ({ ...plan, prices: [monthly, yearly] })) }),
      { dryRun: false },
    );
    const other = provider.price('starter-year-cad', 1)?.providerId ?? 'missing';
    await provider.cancel(account, 'cycle_end');
    await eventsOf(provider);
    await provider.changePlan(account, other, 'cycle_end');
    expect(provider.subscription(subscription)).toMatchObject({ cancelAtPeriodEnd: true, scheduledPriceId: other });
    expect(await eventsOf(provider)).toEqual([]);
    await provider.changePlan(account, other, 'now');
    expect(provider.subscription(subscription)).toMatchObject({
      status: 'active',
      priceId: other,
      cancelAtPeriodEnd: false,
      scheduledPriceId: null,
    });
    expect((await eventsOf(provider)).map((event) => event.type)).toEqual(['subscription.updated']);
    provider.renew(subscription);
    expect(provider.subscription(subscription)?.status).toBe('active');
  });

  it('fails only the method named, as many times as asked, and counts checks (7.3, 13.4)', async () => {
    const provider = new FakeBillingProvider();
    const account = accountOf('polar', 'org_a');
    provider.failNext('timeout', { method: 'portalUrl', times: 2 });
    await provider.check();
    await provider.ensureCustomer(account, CONTACT);
    for (let i = 0; i < 2; i += 1) {
      const error = await caught(provider.portalUrl(account));
      expect(error).toBeInstanceOf(VendorError);
      expect(error).toMatchObject({ kind: 'timeout', adapter: 'polar' });
    }
    expect(await provider.portalUrl(account)).toMatch(/^https:\/\//);
    provider.failNext();
    expect(await caught(provider.check())).toMatchObject({ kind: 'unavailable' });
    await provider.check();
    expect(provider.checkCount).toBe(3);
  });

  it("refuses another organization's customer or subscription, and an unknown one (14.2)", async () => {
    const provider = new FakeBillingProvider();
    const a = await subscribed(provider, 'org_a');
    const b = accountOf('polar', 'org_b', { customer: a.providerCustomerId ?? '' });
    expect(await caught(provider.portalUrl(b))).toMatchObject({ kind: 'invalid_request' });
    const stolen = accountOf('polar', 'org_b', { subscription: a.providerSubscriptionId ?? '' });
    expect(await caught(provider.cancel(stolen, 'now'))).toMatchObject({ kind: 'invalid_request' });
    expect(
      await caught(provider.cancel(accountOf('polar', 'org_b', { subscription: 'polar_sub_99' }), 'now')),
    ).toMatchObject({
      kind: 'not_found',
    });
    expect(provider.subscription(a.providerSubscriptionId ?? '')?.status).toBe('active');
  });
});
