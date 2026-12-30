// The BillingProvider contract (docs/design/billing-design.md, section 6: "Every adapter must pass the
// same tests before it can be switched on"). The Stripe and Authorize.net adapters pass it against
// their fakes, and so does FakeBillingProvider. Each test states one rule.
//
// The suite uses only the interface and a driver: the provider's side, which does what the interface
// can't. It pays on the provider's page as the customer, says what the bank answers when a card is
// charged, renews a subscription at the end of its period, opens a dispute, and hands over the webhooks
// the provider sent, signed as the provider signs them. What a provider can't do by itself isn't asked
// of it: a subject with no `renewals` skips the tests about them, and one without `salesTax` is given
// the tax.

import { describe, expect } from '@devresponse/voice-testing';
import type { Money, OrgId } from '../common.ts';
import { INBOUND_WEBHOOKS } from '../constants.ts';
import {
  type BillingInterval,
  type BillingProvider,
  type ChargeRecord,
  type ChargeRequest,
  type CheckoutPage,
  type CheckoutRecord,
  type CheckoutRequest,
  PROVIDER_RECORD_KINDS,
  type ProviderRecord,
  type ProviderRecordKind,
  type ProviderRenewals,
  type SaleDiscount,
  type SoldItem,
  type SubscriptionRecord,
} from '../vendors/billing-provider.ts';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The suite's optional features (SkipOption). Each needs something an implementation may be unable to
 * give, such as a sandbox run.
 * - `renewals`: the driver's `renew`, `tryCharge` and `stopTrying`. A provider with no `renewals` lists it.
 * - `disputes`: the driver's `dispute` and `decide`.
 * - `failures`: the driver's `failNext`.
 * - `signed-time`: the provider signs the time of a webhook, so an old one is refused.
 */
export type BillingProviderFeature = 'renewals' | 'disputes' | 'failures' | 'signed-time';

/** What the bank answers when a card is charged (ChargeRecord.failure). */
export type CardAnswer = 'paid' | 'card' | 'confirm';

/** An item as the provider's own catalog has it. */
export interface ProviderCatalogEntry {
  itemId: string;
  name: string;
  interval: BillingInterval | null;
  amount: Money;
  onSale: boolean;
}

/** The provider's side, bound to the subject. Optional methods belong to a BillingProviderFeature. */
export interface BillingProviderDriver {
  /** What the bank answers from now on when a card is charged. At first `paid`. */
  cards(answer: CardAnswer): Awaitable<void>;
  /** The customer enters a card on the page and pays. A refused card leaves the page open. */
  pay(checkoutId: string): Awaitable<void>;
  /** The page's time runs out. */
  expire(checkoutId: string): Awaitable<void>;
  /** The customer pays a refused charge by hand, at its `payUrl`. */
  payCharge(chargeId: string): Awaitable<void>;
  /** The bank gets the day's payments, before which a provider may pay back only a whole one. */
  settle?(): Awaitable<void>;
  /** The provider's own catalog; empty for a provider that has none. */
  sells(): Awaitable<readonly ProviderCatalogEntry[]>;
  customer(customerId: string): Awaitable<{ name: string; email: string } | null>;
  /**
   * The webhooks the provider sent since the last call, oldest first, signed with the subject's own
   * secret or with `secret`, at the time the subject reads them or `offsetMs` from it.
   */
  takeWebhooks(options?: { secret?: string; offsetMs?: number }): Awaitable<readonly Request[]>;
  /**
   * Feature `renewals`: ends the subscription's paid period. It ends too, or the next period starts and
   * its charge waits. Answers that charge's ID; null when there is none.
   */
  renew?(subscriptionId: string): Awaitable<string | null>;
  /** Feature `renewals`: the provider tries a charge by itself. */
  tryCharge?(chargeId: string): Awaitable<void>;
  /** Feature `renewals`: the provider stops trying a charge and ends its subscription. */
  stopTrying?(chargeId: string): Awaitable<void>;
  /** Feature `disputes`: the cardholder disputes a payment. Answers the dispute's ID. */
  dispute?(paymentId: string): Awaitable<string>;
  /** Feature `disputes`: the bank decides it. */
  decide?(disputeId: string, outcome: 'won' | 'lost'): Awaitable<void>;
  /**
   * Feature `failures`: makes the provider fail the subject's next call in the way `kind` names: 503 for
   * `unavailable`; no answer in time for `timeout`; our account suspended, in the provider's own form,
   * for `quota`; a plain 429 for `rate_limited`; 401 for `auth`. A declined card is none of these.
   */
  failNext?(kind: VendorFailureKind): unknown;
}

export interface BillingProviderContractOptions extends SkipOption<BillingProviderFeature> {
  /** A fresh provider with its keys set and nothing in it, and its driver, for every test. */
  create: CreateInstance<BillingProvider, BillingProviderDriver>;
  /** Milliseconds allowed per test, for a sandbox run. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<BillingProvider, BillingProviderDriver>;

/** The failures a provider causes; the other two come from our own requests. */
const PROVIDER_FAILURES = VENDOR_FAILURE_KINDS.filter((kind) => kind !== 'invalid_request' && kind !== 'not_found');

const ORG: OrgId = 'org_billing_contract_a';
const OTHER_ORG: OrgId = 'org_billing_contract_b';
const HOUR_MS = 3_600_000;

const cad = (amountMinor: number): Money => ({ amountMinor, currency: 'CAD' });
const item = (id: string, name: string, interval: BillingInterval | null, amountMinor: number): SoldItem => ({
  id,
  name,
  interval,
  amount: cad(amountMinor),
});
const STARTER = item('starter-month-cad@1', 'Starter', 'month', 3_700);
const PRO = item('pro-month-cad@1', 'Pro', 'month', 8_700);
const PRO_YEAR = item('pro-year-cad@1', 'Pro', 'year', 87_000);
const NUMBER = item('extra-number-month-cad@1', 'Extra phone number', 'month', 300);
const PACK = item('pack-1000-cad@1', '1,000 AI credits', null, 2_000);

const once = (sold: SoldItem) => ({ item: sold, quantity: 1 });
/** Terms that go on as they were. */
const KEEP = { cancel: false, paused: false, discount: null };

/** Registers the contract's tests under `name`. */
export function billingProviderContract(name: string, options: BillingProviderContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };

  function test(
    title: string,
    run: (instance: Instance) => Promise<void>,
    feature: BillingProviderFeature | null = null,
  ) {
    testOrSkip(
      options.skip,
      feature,
      title,
      async () => {
        const instance = await options.create();
        try {
          await run(instance);
        } finally {
          await instance.dispose?.();
        }
      },
      timeout,
    );
  }

  describe(`${name} meets the BillingProvider contract`, () => {
    describe('customers and the catalog', () => {
      test('a customer is created once and kept up to date', async ({ subject, driver }) => {
        const id = await customerOf(subject);
        expect(await driver.customer(id)).toEqual({ name: 'Example Bakery', email: 'billing@example.com' });
        const again = await subject.saveCustomer({
          customerId: id,
          orgId: ORG,
          name: 'Example Bakery Ltd',
          email: 'accounts@example.com',
        });
        expect(again).toBe(id);
        expect(await driver.customer(id)).toEqual({ name: 'Example Bakery Ltd', email: 'accounts@example.com' });
      });

      test('a provider with a catalog of its own follows ours, and a dry run only says how', async ({
        subject,
        driver,
      }) => {
        const items = [STARTER, PRO, PACK];
        const planned = await subject.syncCatalog(items, { dryRun: true });
        expect(await driver.sells()).toEqual([]);
        const done = await subject.syncCatalog(items, { dryRun: false });
        expect(done.map(({ itemId, action }) => ({ itemId, action }))).toEqual(
          planned.map(({ itemId, action }) => ({ itemId, action })),
        );
        if (done.length === 0) return;
        expect(done.map((change) => [change.itemId, change.action])).toEqual(items.map(({ id }) => [id, 'create']));
        expect(sorted(await driver.sells())).toEqual(sorted(items.map(entryOf)));
        expect(await subject.syncCatalog(items, { dryRun: false })).toEqual([]);
        const fewer = await subject.syncCatalog([STARTER, PACK], { dryRun: false });
        expect(fewer.map((change) => [change.itemId, change.action])).toEqual([[PRO.id, 'retire']]);
        expect((await driver.sells()).find((entry) => entry.itemId === PRO.id)?.onSale).toBe(false);
      });

      test('an item the provider has with another amount is reported, and never sold', async ({ subject, driver }) => {
        await subject.syncCatalog([STARTER], { dryRun: false });
        if ((await driver.sells()).length === 0) return;
        const dearer = { ...STARTER, amount: cad(4_900) };
        const changes = await subject.syncCatalog([dearer], { dryRun: false });
        expect(changes.map((change) => [change.itemId, change.action])).toEqual([[STARTER.id, 'differs']]);
        const request = await checkoutOf(subject, { lines: [once(dearer)] });
        expect(await failureOf(subject.checkout(request))).toBe('invalid_request');
      });
    });

    describe('checkout', () => {
      test('a pack is paid on the provider’s page, and the payment names our order', async (instance) => {
        const { subject, driver } = instance;
        const { page, request } = await opened(instance, { lines: [once(PACK)] });
        expect(new URL(page.url).protocol).toBe('https:');
        expect(await checkoutRecord(subject, page.checkoutId)).toEqual({
          kind: 'checkout',
          id: page.checkoutId,
          orderId: request.orderId,
          orgId: ORG,
          status: 'open',
          customerId: request.customerId,
          chargeId: null,
          subscriptionId: null,
        });
        await driver.pay(page.checkoutId);
        const checkout = await checkoutRecord(subject, page.checkoutId);
        expect([checkout.status, checkout.subscriptionId]).toEqual(['paid', null]);
        const charge = await chargeRecord(subject, checkout.chargeId);
        expect(charge).toMatchObject({
          orderId: request.orderId,
          orgId: ORG,
          subscriptionId: null,
          customerId: request.customerId,
          status: 'paid',
          amount: PACK.amount,
          failure: null,
          retryAt: null,
          payUrl: null,
          period: null,
        });
        expect(charge.paymentId).not.toBeNull();
        expect(charge.paidAt).not.toBeNull();
        expectTax(subject, charge, request.tax);
      });

      test('the same order gets the same page, never a second one', async (instance) => {
        const { subject } = instance;
        const { page, request } = await opened(instance, { lines: [once(PACK)] });
        expect((await subject.checkout(request)).checkoutId).toBe(page.checkoutId);
      });

      test('several of an item cost that many times its amount', async (instance) => {
        const { charge } = await bought(instance, { lines: [{ item: PACK, quantity: 3 }] });
        expect(charge.amount).toEqual(cad(6_000));
      });

      test('a refused card leaves the page open: nothing was bought', async (instance) => {
        const { subject, driver } = instance;
        const { page } = await opened(instance, { lines: [once(PACK)] });
        await driver.cards('card');
        await driver.pay(page.checkoutId);
        expect((await checkoutRecord(subject, page.checkoutId)).status).toBe('open');
        await driver.cards('paid');
        await driver.pay(page.checkoutId);
        expect((await checkoutRecord(subject, page.checkoutId)).status).toBe('paid');
      });

      test('a page nobody paid on expires', async (instance) => {
        const { subject, driver } = instance;
        const { page } = await opened(instance, { lines: [once(PACK)] });
        await driver.expire(page.checkoutId);
        expect(await checkoutRecord(subject, page.checkoutId)).toMatchObject({ status: 'expired', chargeId: null });
      });

      test('a closed page takes no payment, and a paid one stays paid', async (instance) => {
        const { subject, driver } = instance;
        const { page } = await opened(instance, { lines: [once(PACK)] });
        await subject.closeCheckout(page.checkoutId);
        await subject.closeCheckout(page.checkoutId);
        const { checkout } = await bought(instance, { lines: [once(PACK)] });
        await subject.closeCheckout(checkout.id);
        expect((await checkoutRecord(subject, checkout.id)).status).toBe('paid');
        const after = await checkoutRecord(subject, page.checkoutId);
        // A provider that can't close one leaves it to expire.
        if (after.status === 'open') await driver.expire(page.checkoutId);
        expect(await checkoutRecord(subject, page.checkoutId)).toMatchObject({ status: 'expired', chargeId: null });
      });

      test('a discount comes off the amount, in percent or as money', async (instance) => {
        const percent = await bought(instance, {
          lines: [once(PACK)],
          discount: { id: 'promo_ten', name: 'TEN', off: { percent: 10 }, payments: 1 },
        });
        expect(percent.charge.amount).toEqual(cad(1_800));
        const money = await bought(instance, {
          lines: [once(PACK)],
          discount: { id: 'promo_five', name: 'FIVE', off: { amount: cad(500) }, payments: 1 },
        });
        expect(money.charge.amount).toEqual(cad(1_500));
      });

      test('two organizations’ purchases never mix', async (instance) => {
        const mine = await bought(instance, { lines: [once(PACK)] });
        const theirs = await bought(instance, { lines: [once(PACK)], orgId: OTHER_ORG });
        expect([mine.charge.orgId, theirs.charge.orgId]).toEqual([ORG, OTHER_ORG]);
        expect(mine.charge.id).not.toBe(theirs.charge.id);
        expect(mine.charge.customerId).not.toBe(theirs.charge.customerId);
      });
    });

    describe('a saved card', () => {
      test('is charged with nobody present, once per order', async (instance) => {
        const { subject } = instance;
        const { request } = await bought(instance, { lines: [once(PACK)], keepCard: true });
        const ask = chargeOf(subject, request.customerId, cad(5_000));
        const charge = await subject.charge(ask);
        expect(charge).toMatchObject({
          kind: 'charge',
          orderId: ask.orderId,
          orgId: ORG,
          subscriptionId: null,
          status: 'paid',
          amount: cad(5_000),
          period: null,
        });
        expectTax(subject, charge, ask.tax);
        expect((await subject.charge(ask)).id).toBe(charge.id);
        expect(await subject.read({ kind: 'charge', id: charge.id })).toEqual(charge);
      });

      for (const answer of ['card', 'confirm'] as const) {
        test(`a charge the bank answers with "${answer}" is refused, not an error, and can be paid by hand`, async (instance) => {
          const { subject, driver } = instance;
          const { request } = await bought(instance, { lines: [once(PACK)], keepCard: true });
          await driver.cards(answer);
          const charge = await subject.charge(chargeOf(subject, request.customerId, cad(5_000)));
          expect([charge.status, charge.failure, charge.paidAt]).toEqual(['failed', answer, null]);
          if (charge.payUrl === null) return;
          await driver.cards('paid');
          await driver.payCharge(charge.id);
          const after = await chargeRecord(subject, charge.id);
          expect([after.status, after.failure, after.payUrl]).toEqual(['paid', null, null]);
        });
      }

      test('a refused charge can be given up, and a paid one stays paid', async (instance) => {
        const { subject, driver } = instance;
        const { charge, request } = await bought(instance, { lines: [once(PACK)], keepCard: true });
        await driver.cards('card');
        const refused = await subject.charge(chargeOf(subject, request.customerId, cad(5_000)));
        const given = await subject.giveUp(refused.id);
        expect([given.id, given.status, given.payUrl, given.retryAt]).toEqual([refused.id, 'void', null, null]);
        expect((await subject.giveUp(refused.id)).status).toBe('void');
        expect((await subject.giveUp(charge.id)).status).toBe('paid');
      });

      test('can be entered without paying, and is the one of later charges', async (instance) => {
        const { subject, driver } = instance;
        const sale = await checkoutOf(subject, { lines: [once(PACK)] });
        const { lines: _lines, discount: _discount, tax: _tax, keepCard: _keepCard, ...request } = sale;
        const page = await subject.cardPage(request);
        expect(new URL(page.url).protocol).toBe('https:');
        expect((await subject.cardPage(request)).checkoutId).toBe(page.checkoutId);
        expect((await checkoutRecord(subject, page.checkoutId)).status).toBe('open');
        await driver.pay(page.checkoutId);
        expect(await checkoutRecord(subject, page.checkoutId)).toMatchObject({
          orderId: request.orderId,
          orgId: ORG,
          status: 'paid',
          chargeId: null,
          subscriptionId: null,
        });
        expect(await charges(subject)).toEqual([]);
        expect((await subject.charge(chargeOf(subject, request.customerId, cad(5_000)))).status).toBe('paid');
      });

      test('without one, a charge is refused as the card’s fault', async ({ subject }) => {
        const charge = await subject.charge(chargeOf(subject, await customerOf(subject), cad(5_000)));
        expect([charge.status, charge.failure]).toEqual(['failed', 'card']);
      });
    });

    describe('subscriptions the provider renews', () => {
      test(
        'a tier starts one: the first charge, and a period of a month',
        async (instance) => {
          const { subject } = instance;
          const { charge, checkout, request, subscription } = await subscribed(instance);
          expect(checkout.subscriptionId).toBe(subscription.id);
          expect(charge).toMatchObject({
            orderId: request.orderId,
            subscriptionId: subscription.id,
            amount: STARTER.amount,
          });
          expect(charge.period).toEqual(subscription.period);
          expect(subscription).toMatchObject({
            orgId: ORG,
            orderId: request.orderId,
            customerId: request.customerId,
            status: 'active',
            lines: [{ itemId: STARTER.id, quantity: 1 }],
            cancels: false,
            paused: false,
            endedAt: null,
            lastChargeId: charge.id,
          });
          expect(monthsIn(subscription.period)).toBe(1);
          expect(await subject.read({ kind: 'subscription', id: subscription.id })).toEqual(subscription);
        },
        'renewals',
      );

      test(
        'a renewal’s charge names the subscription and its new period, and no order',
        async (instance) => {
          const { subject, driver } = instance;
          const { subscription } = await subscribed(instance);
          const waiting = await chargeRecord(subject, await driverMethod(driver, 'renew')(subscription.id));
          expect(waiting).toMatchObject({
            status: 'waiting',
            orderId: null,
            orgId: ORG,
            subscriptionId: subscription.id,
          });
          const paid = await renewalsOf(subject).collect(waiting.id);
          expect(paid).toMatchObject({ id: waiting.id, status: 'paid', amount: STARTER.amount });
          expect(paid.period?.start).toEqual(subscription.period.end);
          expect(await subscriptionRecord(subject, subscription.id)).toMatchObject({
            status: 'active',
            period: paid.period,
            lastChargeId: paid.id,
          });
          expect((await renewalsOf(subject).collect(waiting.id)).id).toBe(waiting.id);
        },
        'renewals',
      );

      test(
        'new terms charge nothing now and hold from the renewal on',
        async (instance) => {
          const { subject, driver } = instance;
          const { subscription } = await subscribed(instance);
          const lines = [once(PRO), { item: NUMBER, quantity: 2 }];
          const set = await renewalsOf(subject).set(subscription.id, { ...KEEP, lines });
          expect(set.period).toEqual(subscription.period);
          expect(byItem(set)).toEqual({ [PRO.id]: 1, [NUMBER.id]: 2 });
          expect(await charges(subject)).toHaveLength(1);
          const again = await renewalsOf(subject).set(subscription.id, { ...KEEP, lines });
          expect(byItem(again)).toEqual(byItem(set));
          const renewed = await chargeRecord(subject, await driverMethod(driver, 'renew')(subscription.id));
          expect(renewed.amount).toEqual(cad(9_300));
        },
        'renewals',
      );

      test(
        'from monthly to yearly, the year starts at the renewal',
        async (instance) => {
          const { subject, driver } = instance;
          const { subscription } = await subscribed(instance);
          const terms = { ...KEEP, lines: [once(PRO_YEAR)] };
          const set = await renewalsOf(subject).set(subscription.id, terms);
          expect(set.period.end).toEqual(subscription.period.end);
          expect(set.status).toBe('active');
          expect(await charges(subject)).toHaveLength(1);
          const charge = await chargeRecord(subject, await driverMethod(driver, 'renew')(subscription.id));
          expect(charge.amount).toEqual(PRO_YEAR.amount);
          expect(charge.period?.start).toEqual(subscription.period.end);
          expect(monthsIn(charge.period)).toBe(12);
        },
        'renewals',
      );

      test(
        'a cancellation ends it at the end of the paid period, and can be taken back',
        async (instance) => {
          const { subject, driver } = instance;
          const { subscription } = await subscribed(instance);
          const lines = [once(STARTER)];
          const set = await renewalsOf(subject).set(subscription.id, { ...KEEP, lines, cancel: true });
          expect([set.status, set.cancels, set.endedAt]).toEqual(['active', true, null]);
          const back = await renewalsOf(subject).set(subscription.id, { ...KEEP, lines });
          expect(back.cancels).toBe(false);
          await renewalsOf(subject).set(subscription.id, { ...KEEP, lines, cancel: true });
          expect(await driverMethod(driver, 'renew')(subscription.id)).toBeNull();
          const ended = await subscriptionRecord(subject, subscription.id);
          expect(ended.status).toBe('ended');
          expect(ended.endedAt).toEqual(subscription.period.end);
        },
        'renewals',
      );

      test(
        'a paused one charges nothing until it goes on',
        async (instance) => {
          const { subject, driver } = instance;
          const { subscription } = await subscribed(instance);
          const lines = [once(STARTER)];
          const set = await renewalsOf(subject).set(subscription.id, { ...KEEP, lines, paused: true });
          expect(set.paused).toBe(true);
          const charge = await driverMethod(driver, 'renew')(subscription.id);
          if (charge !== null) expect((await chargeRecord(subject, charge)).status).toBe('void');
          const on = await renewalsOf(subject).set(subscription.id, { ...KEEP, lines });
          expect(on.paused).toBe(false);
        },
        'renewals',
      );

      test(
        'a refused renewal is late, is tried again, and is whole again once paid',
        async (instance) => {
          const { subject, driver } = instance;
          const { subscription } = await subscribed(instance);
          const chargeId = (await driverMethod(driver, 'renew')(subscription.id)) ?? '';
          await driver.cards('card');
          const refused = await renewalsOf(subject).collect(chargeId);
          expect([refused.status, refused.failure]).toEqual(['failed', 'card']);
          expect(refused.retryAt).not.toBeNull();
          expect((await subscriptionRecord(subject, subscription.id)).status).toBe('late');
          await driver.cards('paid');
          await driverMethod(driver, 'tryCharge')(chargeId);
          expect((await chargeRecord(subject, chargeId)).status).toBe('paid');
          expect((await subscriptionRecord(subject, subscription.id)).status).toBe('active');
        },
        'renewals',
      );

      test(
        'when the provider gives a charge up, the subscription ends',
        async (instance) => {
          const { subject, driver } = instance;
          const { subscription } = await subscribed(instance);
          const chargeId = (await driverMethod(driver, 'renew')(subscription.id)) ?? '';
          await driver.cards('card');
          await driverMethod(driver, 'tryCharge')(chargeId);
          await driverMethod(driver, 'stopTrying')(chargeId);
          expect((await chargeRecord(subject, chargeId)).status).toBe('void');
          expect((await subscriptionRecord(subject, subscription.id)).status).toBe('ended');
        },
        'renewals',
      );

      test(
        'it ends at once when told, and again changes nothing',
        async (instance) => {
          const { subject } = instance;
          const { subscription } = await subscribed(instance);
          await renewalsOf(subject).end(subscription.id);
          const ended = await subscriptionRecord(subject, subscription.id);
          expect(ended.status).toBe('ended');
          expect(ended.endedAt).not.toBeNull();
          await renewalsOf(subject).end(subscription.id);
          const terms = { ...KEEP, lines: [once(STARTER)] };
          expect(await failureOf(renewalsOf(subject).set(subscription.id, terms))).toBe('invalid_request');
        },
        'renewals',
      );

      test(
        'one that ends owes nothing any more',
        async (instance) => {
          const { subject, driver } = instance;
          const { charge, subscription } = await subscribed(instance);
          const chargeId = (await driverMethod(driver, 'renew')(subscription.id)) ?? '';
          await driver.cards('card');
          await renewalsOf(subject).collect(chargeId);
          await renewalsOf(subject).end(subscription.id);
          expect(await chargeRecord(subject, chargeId)).toMatchObject({ status: 'void', payUrl: null });
          expect((await chargeRecord(subject, charge.id)).status).toBe('paid');
        },
        'renewals',
      );

      test(
        'a discount for some payments comes off those, and no later one',
        async (instance) => {
          const { driver, subject } = instance;
          const discount = { id: 'promo_half', name: 'HALF', off: { percent: 50 }, payments: 2 };
          const { charge, subscription } = await subscribed(instance, { discount });
          expect(charge.amount).toEqual(cad(1_850));
          const amounts: Money[] = [];
          for (let month = 0; month < 2; month += 1) {
            const id = (await driverMethod(driver, 'renew')(subscription.id)) ?? '';
            amounts.push((await renewalsOf(subject).collect(id)).amount);
          }
          expect(amounts).toEqual([cad(1_850), STARTER.amount]);
        },
        'renewals',
      );

      test(
        'new terms keep the discount they name, take it off without one, and put it back for what is left of it',
        async (instance) => {
          const { driver, subject } = instance;
          const lines = [once(STARTER)];
          const half = { id: 'promo_kept', name: 'HALF', off: { percent: 50 } };
          const { subscription } = await subscribed(instance, { discount: { ...half, payments: 4 } });
          const renewed = async (): Promise<Money> => {
            const id = (await driverMethod(driver, 'renew')(subscription.id)) ?? '';
            return (await renewalsOf(subject).collect(id)).amount;
          };
          const set = (discount: SaleDiscount | null) =>
            renewalsOf(subject).set(subscription.id, { ...KEEP, lines, discount });
          await set({ ...half, payments: 3 });
          expect(await renewed()).toEqual(cad(1_850));
          await set(null);
          expect(await renewed()).toEqual(STARTER.amount);
          await set({ ...half, payments: 2 });
          await set({ ...half, payments: 2 });
          expect(await renewed()).toEqual(cad(1_850));
          await set({ ...half, payments: 1 });
          expect([await renewed(), await renewed()]).toEqual([cad(1_850), STARTER.amount]);
        },
        'renewals',
      );

      test(
        'a first payment of nothing starts the subscription all the same, with a card on file',
        async (instance) => {
          const { driver, subject } = instance;
          const { page, request } = await opened(instance, {
            lines: [once(STARTER)],
            discount: { id: 'promo_free', name: 'FREE', off: { percent: 100 }, payments: 1 },
          });
          await driver.pay(page.checkoutId);
          const checkout = await checkoutRecord(subject, page.checkoutId);
          expect(checkout.status).toBe('paid');
          if (checkout.chargeId !== null) {
            const nothing = await chargeRecord(subject, checkout.chargeId);
            expect([nothing.status, nothing.amount, nothing.paymentId]).toEqual(['paid', cad(0), null]);
          }
          const charge = await subject.charge(chargeOf(subject, request.customerId, cad(5_000)));
          expect(charge.status).toBe('paid');
        },
        'renewals',
      );
    });

    describe('money that goes back', () => {
      test('part of a charge is refunded with its tax, once per refund', async (instance) => {
        const { subject, driver } = instance;
        const { charge } = await bought(instance, { lines: [once(PACK)] });
        const tax = subject.salesTax ? null : cad(130);
        const ask = { refundId: 'refund_1', chargeId: charge.id, amount: cad(1_000), tax, reason: 'Unused credits' };
        let refund = await subject.refund(ask);
        if (refund === null) {
          // Not yet: nothing was asked, so the same request does it once the bank has the payment.
          await driverMethod(driver, 'settle')();
          refund = present(await subject.refund(ask));
        }
        expect(refund).toMatchObject({ kind: 'refund', refundId: 'refund_1', paymentId: charge.paymentId });
        expect(['waiting', 'paid']).toContain(refund.status);
        expect(refund.total).toEqual(cad(1_000 + (tax?.amountMinor ?? Math.round(charge.tax.amountMinor / 2))));
        expect((await subject.refund(ask))?.id).toBe(refund.id);
        expect(await subject.read({ kind: 'refund', id: refund.id })).toEqual(refund);
        expect((await chargeRecord(subject, charge.id)).status).toBe('paid');
      });

      test('all of a charge goes back at any time, once per refund', async (instance) => {
        const { subject } = instance;
        const { charge } = await bought(instance, { lines: [once(PACK)] });
        const tax = subject.salesTax ? null : charge.tax;
        const ask = { refundId: 'refund_4', chargeId: charge.id, amount: charge.amount, tax, reason: 'Paid twice' };
        const refund = present(await subject.refund(ask));
        expect(refund).toMatchObject({ refundId: 'refund_4', paymentId: charge.paymentId });
        expect(refund.total).toEqual(cad(charge.amount.amountMinor + charge.tax.amountMinor));
        expect((await subject.refund(ask))?.id).toBe(refund.id);
        const read = await subject.read({ kind: 'refund', id: refund.id });
        expect(read).toEqual({ ...refund, refundId: read?.kind === 'refund' ? read.refundId : null });
        expect((await chargeRecord(subject, charge.id)).status).toBe('paid');
      });

      test('never more than was paid', async (instance) => {
        const { subject } = instance;
        const { charge } = await bought(instance, { lines: [once(PACK)] });
        const tax = subject.salesTax ? null : cad(0);
        const ask = { refundId: 'refund_2', chargeId: charge.id, amount: cad(2_500), tax, reason: 'Too much' };
        expect(await failureOf(subject.refund(ask))).toBe('invalid_request');
      });

      test(
        'a dispute names the payment, and then who won',
        async (instance) => {
          const { subject, driver } = instance;
          const { charge } = await bought(instance, { lines: [once(PACK)] });
          const id = await driverMethod(driver, 'dispute')(charge.paymentId ?? '');
          const total = cad(charge.amount.amountMinor + charge.tax.amountMinor);
          expect(await subject.read({ kind: 'dispute', id })).toMatchObject({
            id,
            paymentId: charge.paymentId,
            status: 'open',
            total,
          });
          await driverMethod(driver, 'decide')(id, 'lost');
          expect(await subject.read({ kind: 'dispute', id })).toMatchObject({ status: 'lost' });
        },
        'disputes',
      );
    });

    describe('webhooks', () => {
      test('a payment on the page tells of its checkout, by the provider’s own ID', async (instance) => {
        const { subject, driver } = instance;
        const { page } = await opened(instance, { lines: [once(PACK)] });
        await driver.takeWebhooks();
        await driver.pay(page.checkoutId);
        const messages = await messagesOf(instance);
        expect(messages.length).toBeGreaterThan(0);
        for (const message of messages) {
          expect(message.id).not.toBe('');
          expect(message.type).not.toBe('');
          expect(message.occurredAt.getTime()).toBeGreaterThan(0);
        }
        // Whichever records it names, one of them leads to our order.
        const records: ProviderRecord[] = [];
        for (const { about } of messages) {
          const record = await subject.read(about);
          if (record !== null) records.push(record);
        }
        const orders = records.flatMap((record) => ('orderId' in record ? [record.orderId] : []));
        expect(orders).toContain('order_1');
      });

      test(
        'a renewal, a refusal, a refund and a dispute each tell of their record',
        async (instance) => {
          const { subject, driver } = instance;
          const { charge, subscription } = await subscribed(instance);
          await driver.takeWebhooks();
          const renewal = (await driverMethod(driver, 'renew')(subscription.id)) ?? '';
          await driver.cards('card');
          await renewalsOf(subject).collect(renewal);
          expect(await kindsTold(instance, renewal)).toContain('charge');
          const refund = await subject.refund({
            refundId: 'refund_3',
            chargeId: charge.id,
            amount: cad(100),
            tax: null,
            reason: 'Goodwill',
          });
          expect(await kindsTold(instance, present(refund).id)).toEqual(['refund']);
          if (options.skip?.includes('disputes')) return;
          const dispute = await driverMethod(driver, 'dispute')(charge.paymentId ?? '');
          expect(await kindsTold(instance, dispute)).toEqual(['dispute']);
        },
        'renewals',
      );

      test('one signed with another secret, or changed on the way, is refused', async (instance) => {
        const { subject, driver } = instance;
        await bought(instance, { lines: [once(PACK)] });
        const [forged] = await driver.takeWebhooks({ secret: 'not-the-secret' });
        expect(await threw(subject.webhook(present(forged)))).toBe(true);
        await bought(instance, { lines: [once(PACK)] });
        const [real] = await driver.takeWebhooks();
        const request = present(real);
        const body = `${await request.clone().text()} `;
        expect(
          await threw(subject.webhook(new Request(request.url, { method: 'POST', headers: request.headers, body }))),
        ).toBe(true);
        const bare = new Request(request.url, { method: 'POST', body: await request.clone().text() });
        expect(await threw(subject.webhook(bare))).toBe(true);
        expect((await subject.webhook(request)).length).toBeGreaterThan(0);
      });

      test(
        'one signed too long ago, or ahead of time, is refused',
        async (instance) => {
          const { subject, driver } = instance;
          const window = INBOUND_WEBHOOKS.REPLAY_WINDOW_MS;
          for (const offsetMs of [-(window + 60_000), window + 60_000]) {
            await bought(instance, { lines: [once(PACK)] });
            const [late] = await driver.takeWebhooks({ offsetMs });
            expect(await threw(subject.webhook(present(late)))).toBe(true);
          }
          await bought(instance, { lines: [once(PACK)] });
          const [soon] = await driver.takeWebhooks({ offsetMs: -(window - 60_000) });
          expect(await threw(subject.webhook(present(soon)))).toBe(false);
        },
        'signed-time',
      );
    });

    describe('looking after it', () => {
      test('lists every charge of a time, for the nightly check', async (instance) => {
        const { subject, driver } = instance;
        const { charge, request } = await bought(instance, { lines: [once(PACK)], keepCard: true });
        await driver.cards('card');
        const refused = await subject.charge(chargeOf(subject, request.customerId, cad(5_000)));
        const listed = await charges(subject);
        const ids = listed.map(({ id }) => id);
        expect(ids).toContain(charge.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(listed.find(({ id }) => id === charge.id)).toMatchObject({ status: 'paid', orderId: request.orderId });
        for (const other of listed) expect([charge.id, refused.id]).toContain(other.id);
        const before = new Date(charge.createdAt.getTime() - HOUR_MS);
        expect(await subject.charges(new Date(before.getTime() - HOUR_MS), before)).toEqual([]);
      });

      test('a record it doesn’t have is null', async ({ subject }) => {
        for (const kind of PROVIDER_RECORD_KINDS) {
          expect(await subject.read({ kind, id: unknownId(kind) })).toBeNull();
        }
      });

      test('the customer page is the provider’s', async ({ subject }) => {
        const customerId = await customerOf(subject);
        const page = await subject.customerPage({ customerId, returnUrl: 'https://voice.example.com/billing' });
        expect(new URL(page.url).protocol).toBe('https:');
      });

      test('the check passes while the provider answers', async ({ subject }) => {
        expect(await subject.check()).toBeUndefined();
      });

      for (const kind of PROVIDER_FAILURES) {
        test(
          `a provider that fails is reported as ${kind}`,
          async ({ subject, driver }) => {
            const customerId = await customerOf(subject);
            await driverMethod(driver, 'failNext')(kind);
            expect(await failureOf(subject.charge(chargeOf(subject, customerId, cad(5_000))))).toBe(kind);
            await driverMethod(driver, 'failNext')(kind);
            expect(await failureOf(subject.check())).toBe(kind);
          },
          'failures',
        );
      }
    });
  });
}

// Doing things --------------------------------------------------------------------------------------------

interface Sale {
  lines: CheckoutRequest['lines'];
  discount?: CheckoutRequest['discount'];
  keepCard?: boolean;
  orgId?: OrgId;
}

const orders = new WeakMap<BillingProvider, number>();

/** The next order of this subject: order_1, order_2, ... */
function nextOrder(subject: BillingProvider): string {
  const count = (orders.get(subject) ?? 0) + 1;
  orders.set(subject, count);
  return `order_${count}`;
}

const customerOf = (subject: BillingProvider, orgId: OrgId = ORG): Promise<string> =>
  subject.saveCustomer({ customerId: null, orgId, name: 'Example Bakery', email: 'billing@example.com' });

async function checkoutOf(subject: BillingProvider, sale: Sale): Promise<CheckoutRequest> {
  const orgId = sale.orgId ?? ORG;
  return {
    orderId: nextOrder(subject),
    orgId,
    customerId: await customerOf(subject, orgId),
    lines: sale.lines,
    discount: sale.discount ?? null,
    tax: subject.salesTax ? null : cad(260),
    keepCard: sale.keepCard ?? false,
    returnUrl: 'https://voice.example.com/billing?paid=1',
    cancelUrl: 'https://voice.example.com/billing',
    expiresAt: new Date(Date.now() + 12 * HOUR_MS),
  };
}

function chargeOf(subject: BillingProvider, customerId: string, amount: Money): ChargeRequest {
  return {
    orderId: nextOrder(subject),
    orgId: ORG,
    customerId,
    description: 'Pro instead of Starter',
    amount,
    tax: subject.salesTax ? null : cad(650),
    startedBy: 'customer',
  };
}

async function opened(instance: Instance, sale: Sale): Promise<{ page: CheckoutPage; request: CheckoutRequest }> {
  const request = await checkoutOf(instance.subject, sale);
  return { page: await instance.subject.checkout(request), request };
}

async function bought(instance: Instance, sale: Sale) {
  const { page, request } = await opened(instance, sale);
  await instance.driver.pay(page.checkoutId);
  const checkout = await checkoutRecord(instance.subject, page.checkoutId);
  return { checkout, request, charge: await chargeRecord(instance.subject, checkout.chargeId) };
}

async function subscribed(instance: Instance, sale: Partial<Sale> = {}) {
  const sold = await bought(instance, { lines: [once(STARTER)], ...sale });
  return { ...sold, subscription: await subscriptionRecord(instance.subject, sold.checkout.subscriptionId) };
}

const charges = (subject: BillingProvider): Promise<ChargeRecord[]> =>
  subject.charges(new Date(0), new Date('2100-01-01T00:00:00Z'));

async function messagesOf({ subject, driver }: Instance) {
  const found = [];
  for (const request of await driver.takeWebhooks()) found.push(...(await subject.webhook(request)));
  return found;
}

/** The kinds of the messages about this record, each once. */
async function kindsTold(instance: Instance, id: string): Promise<ProviderRecordKind[]> {
  const about = (await messagesOf(instance)).filter((message) => message.about.id === id);
  return [...new Set(about.map((message) => message.about.kind))];
}

// Reading --------------------------------------------------------------------------------------------------

async function recordOf<K extends ProviderRecordKind>(
  subject: BillingProvider,
  kind: K,
  id: string | null,
): Promise<Extract<ProviderRecord, { kind: K }>> {
  if (id === null) throw new Error(`no ${kind}`);
  const record = await subject.read({ kind, id });
  if (record === null || record.kind !== kind) throw new Error(`the provider has no ${kind} ${id}`);
  return record as Extract<ProviderRecord, { kind: K }>;
}

const checkoutRecord = (subject: BillingProvider, id: string | null): Promise<CheckoutRecord> =>
  recordOf(subject, 'checkout', id);
const chargeRecord = (subject: BillingProvider, id: string | null): Promise<ChargeRecord> =>
  recordOf(subject, 'charge', id);
const subscriptionRecord = (subject: BillingProvider, id: string | null): Promise<SubscriptionRecord> =>
  recordOf(subject, 'subscription', id);

function renewalsOf(subject: BillingProvider): ProviderRenewals {
  if (subject.renewals === null) throw new Error('the provider renews nothing: skip the feature `renewals`');
  return subject.renewals;
}

function expectTax(subject: BillingProvider, charge: ChargeRecord, given: Money | null): void {
  if (subject.salesTax) expect(charge.tax.amountMinor).toBeGreaterThanOrEqual(0);
  else expect(charge.tax).toEqual(given ?? cad(0));
}

const byItem = (subscription: SubscriptionRecord): Record<string, number> =>
  Object.fromEntries(subscription.lines.map(({ itemId, quantity }) => [itemId ?? '', quantity]));

function monthsIn(period: { start: Date; end: Date } | null): number {
  if (period === null) return 0;
  const { start, end } = period;
  return (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
}

const entryOf = (sold: SoldItem): ProviderCatalogEntry => ({
  itemId: sold.id,
  name: sold.name,
  interval: sold.interval,
  amount: sold.amount,
  onSale: true,
});

const sorted = (entries: readonly ProviderCatalogEntry[]): ProviderCatalogEntry[] =>
  [...entries].sort((a, b) => (a.itemId < b.itemId ? -1 : 1));

/** An ID in the shape providers use for this kind, of nothing. */
const unknownId = (kind: ProviderRecordKind): string => `${kind}_nothing_has_this_id`;

function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('the provider gave nothing');
  return value;
}

async function failureOf(promise: Promise<unknown>): Promise<VendorFailureKind | 'no error' | 'another error'> {
  try {
    await promise;
    return 'no error';
  } catch (error) {
    return error instanceof Error && error.name === 'VendorError' && 'kind' in error
      ? (error.kind as VendorFailureKind)
      : 'another error';
  }
}

async function threw(promise: Promise<unknown>): Promise<boolean> {
  return promise.then(
    () => false,
    () => true,
  );
}
