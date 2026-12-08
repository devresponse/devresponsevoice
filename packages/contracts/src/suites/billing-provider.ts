// The BillingProvider contract (14.2; 14.3 to 14.9). The Polar, Stripe and Paddle adapters pass it
// against their fakes from recorded traffic and, monthly, against the providers' sandboxes (W4-POLAR,
// W4-STRIPE, W4-PADDLE; 16 "Billing provider"), and so does FakeBillingProvider. Each test states one
// rule, with its design section.
//
// The suite uses only the interface and a driver: the provider's side, which does what the interface
// can't express. It completes a checkout as the customer paying on the provider's page, hands over the
// webhooks the provider sent, signed as the provider signs them, renews a subscription at the end of
// its period, makes the next call fail, and reads back the subscriptions and the usage it holds.

import { describe, expect } from '@devresponse/voice-testing';
import type { Money, OrgId } from '../common.ts';
import { INBOUND_WEBHOOKS } from '../constants.ts';
import {
  type BillingAccount,
  type BillingEvent,
  BillingEventSchema,
  type BillingProvider,
  BillingProviderIdSchema,
  type Catalog,
  type CatalogDiff,
  CatalogSchema,
  type RatedLine,
  type RatedLineKind,
} from '../vendors/billing-provider.ts';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs something an
 * implementation may be unable to give, such as a sandbox run (16 "Billing provider"); one that can't
 * lists the feature in `skip`, and the feature's tests are reported as skipped.
 * - `renewal`: the driver's `renew`, to end a subscription's period on demand, so what was scheduled
 *   for the period's end takes effect (14.5).
 * - `failures`: the driver's `failNext`, to make the provider fail the next call (7.3).
 * - `clock`: the driver's `now`, the time the subject checks webhooks against, standing still during
 *   the test, for the replay window's exact edges (12). Without it, the suite checks the window with
 *   a margin of a minute.
 */
export type BillingProviderFeature = 'renewal' | 'failures' | 'clock';

/** A subscription as the provider holds it (14.2, 14.5). */
export interface BillingProviderSubscriptionView {
  providerSubscriptionId: string;
  providerCustomerId: string;
  /** The price it bills now. */
  priceId: string;
  /**
   * The provider's current billing period (14.2), as the subscription events give it: a month or a
   * year, as the price's interval says, whatever the account's monthly allowance cycle (BL-6).
   */
  periodStart: Date;
  periodEnd: Date;
  /** A price waiting for the end of the period (a downgrade at cycle end, 14.5); null when none. */
  scheduledPriceId: string | null;
  /** When the scheduled price takes effect: the period's end (14.5; Q15); null when none. */
  scheduledAt: Date | null;
  /** `canceled` once it has ended; a subscription set to end at the period's end is still `active`. */
  status: 'active' | 'past_due' | 'canceled';
  /** It ends at `periodEnd` (14.5: canceled accounts keep the paid plan until the cycle ends; Q15). */
  cancelAtPeriodEnd: boolean;
}

/**
 * Usage the provider holds for a subscription (14.2, 14.4): a meter event per line for a provider
 * that takes usage as it happens, or a charge per kind for one that takes it at the cycle's close.
 */
export interface BillingProviderUsageView {
  kind: RatedLineKind;
  quantity: number;
  amount: Money;
  /** The ledger lines it holds (`RatedLine.key`): each line is held once (14.4). */
  lineKeys: readonly string[];
  /** The provider's meter event or charge ID, as `reportUsage` returned it (BL-9); null when there is none. */
  providerRef: string | null;
}

/**
 * The provider's side, bound to the subject (14.2, 14.5, 14.6). Required methods are what every
 * implementation can give; optional ones belong to a BillingProviderFeature. Commands may return a
 * promise, which the suite awaits.
 */
export interface BillingProviderDriver {
  /**
   * Completes the checkout behind a URL `checkout` returned, as the customer paying on the provider's
   * page (14.2): the subscription starts, and the provider sends its webhooks. Resolves to the
   * provider's customer and subscription IDs.
   */
  completeCheckout(url: string): Awaitable<{ providerCustomerId: string; providerSubscriptionId: string }>;
  /**
   * The webhooks the provider sent since the last call, oldest first, signed with `secret` as the
   * provider signs them (14.6), at the time it delivers them: now, by the clock the subject checks
   * webhooks against, or `offsetMs` after now (before it when negative), to test the replay window (12).
   * An empty `secret` signs with an empty key, as a forger could (QUESTIONS.md Q2).
   */
  takeWebhooks(secret: string, offsetMs?: number): Awaitable<readonly Request[]>;
  /** The subscription as the provider holds it, or null. */
  subscription(providerSubscriptionId: string): Awaitable<BillingProviderSubscriptionView | null>;
  /** The usage the provider holds for the subscription, oldest first. */
  usage(providerSubscriptionId: string): Awaitable<readonly BillingProviderUsageView[]>;
  /** Feature `renewal`: ends the subscription's period, as its renewal does: what was scheduled takes effect (14.5). */
  renew?(providerSubscriptionId: string): unknown;
  /**
   * Feature `failures`: makes the provider fail the subject's next call in the way `kind` names: 503
   * for `unavailable`; no answer in time for `timeout`; for `quota`, our account with the provider
   * unpaid or suspended, in the form the provider sends it (Q6, Q194; a declined card is not one); a
   * plain 429 for `rate_limited`; 401 for `auth` (7.3).
   */
  failNext?(kind: VendorFailureKind): unknown;
  /** Feature `clock`: the time the subject checks webhooks against now, which stands still during a test. */
  now?(): Awaitable<Date>;
}

/** How billingProviderContract reaches the provider under test (14.2; 16 "Billing provider"). */
export interface BillingProviderContractOptions extends SkipOption<BillingProviderFeature> {
  /** A fresh provider with no catalog, customers or subscriptions, and its driver, for every test. */
  create: CreateInstance<BillingProvider, BillingProviderDriver>;
  /** Milliseconds allowed per test, for the monthly sandbox run (16). Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<BillingProvider, BillingProviderDriver>;

/**
 * The failures a provider causes: every VendorFailureKind except `invalid_request` and `not_found`,
 * which come from our own requests. `quota` is one: an account the provider suspended (Q6).
 */
const PROVIDER_FAILURES: readonly VendorFailureKind[] = VENDOR_FAILURE_KINDS.filter(
  (kind) => kind !== 'invalid_request' && kind !== 'not_found',
);

const ORG_A = 'org_billing_contract_a';
const ORG_B = 'org_billing_contract_b';
const SECRET = 'billing-contract-webhook-secret';
const RETURN_URL = 'https://voice.example.com/billing/return';
const CYCLE: { start: Date; end: Date; date: string } = {
  start: new Date('2026-01-01T00:00:00Z'),
  end: new Date('2026-02-01T00:00:00Z'),
  date: '2026-01-01',
};
const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const REPLAY_WINDOW_MS = INBOUND_WEBHOOKS.REPLAY_WINDOW_MS;
/** How far past, or short of, the replay window's edges the tests without a clock sign. */
const REPLAY_MARGIN_MS = MINUTE_MS;

/** Registers the BillingProvider contract's tests (14.2 to 14.9; BL-5, BL-9) for the provider `create` makes. */
export function billingProviderContract(subject: string, options: BillingProviderContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /** One test on a fresh instance, disposed of after it; skipped when its feature is in `options.skip`. */
  const test = (
    title: string,
    body: (instance: Instance) => Promise<void>,
    feature: BillingProviderFeature | null = null,
  ): void => {
    testOrSkip(
      options.skip,
      feature,
      title,
      async () => {
        const instance = await options.create();
        try {
          await body(instance);
        } finally {
          await instance.dispose?.();
        }
      },
      timeout,
    );
  };

  describe(`BillingProvider contract: ${subject}`, () => {
    test('names itself and says when it takes usage (14.2)', async ({ subject }) => {
      expect(BillingProviderIdSchema.safeParse(subject.id).success).toBe(true);
      expect(['as_it_happens', 'cycle_close']).toContain(subject.usageTiming);
    });

    // The catalog (14.3, 14.7) -----------------------------------------------------------------------

    test('changes nothing on a dry run (14.3 plan)', async ({ subject }) => {
      const first = await subject.syncCatalog(catalog(), { dryRun: true });
      expect(first).toMatchObject({ provider: subject.id, dryRun: true });
      for (const change of first.changes) {
        expect(change.action).toBe('create');
        expect(change.providerId).toBeNull();
      }
      const second = await subject.syncCatalog(catalog(), { dryRun: true });
      expect(summary(second)).toEqual(summary(first));
    });

    test("lists every plan and price version with the provider's ID once applied (14.3 apply, 14.7)", async ({
      subject,
    }) => {
      const diff = await subject.syncCatalog(catalog(), { dryRun: false });
      expect(diff).toMatchObject({ provider: subject.id, dryRun: false });
      for (const change of diff.changes) expect(typeof change.providerId).toBe('string');
      for (const plan of catalog().plans) {
        expect(diff.changes.some((c) => c.kind === 'product' && c.key === plan.key && c.version === null)).toBe(true);
      }
      for (const { key, version } of priceVersions(catalog())) {
        expect(diff.changes.filter((c) => c.kind === 'price' && c.key === key && c.version === version)).toHaveLength(
          1,
        );
      }
      const ids = diff.changes.filter((c) => c.kind === 'price').map((c) => c.providerId);
      expect(new Set(ids).size).toBe(ids.length);
    });

    test('lists unchanged items with action none and the same provider IDs (14.3, 14.7)', async ({ subject }) => {
      const applied = await subject.syncCatalog(catalog(), { dryRun: false });
      const again = await subject.syncCatalog(catalog(), { dryRun: false });
      for (const change of again.changes) expect(change.action).toBe('none');
      expect(providerIds(again)).toEqual(providerIds(applied));
      const planned = await subject.syncCatalog(catalog(), { dryRun: true });
      for (const change of planned.changes) expect(change.action).toBe('none');
      expect(providerIds(planned)).toEqual(providerIds(applied));
    });

    test('adds a version for an edited price and leaves the sold one as it was (BL-5, 14.3)', async ({ subject }) => {
      const applied = await subject.syncCatalog(catalog(), { dryRun: false });
      const sold = priceIdOf(applied, 'starter-month-cad', 1);
      const edited = catalog();
      edited.version = 2;
      edited.plans[0]?.prices.push({ ...starterMonth(), version: 2, amount_minor: 4200 });
      const diff = await subject.syncCatalog(edited, { dryRun: false });
      const v1 = diff.changes.find((c) => c.kind === 'price' && c.key === 'starter-month-cad' && c.version === 1);
      const v2 = diff.changes.find((c) => c.kind === 'price' && c.key === 'starter-month-cad' && c.version === 2);
      expect(v1).toMatchObject({ action: 'none', providerId: sold });
      expect(v2?.action).toBe('create');
      expect(typeof v2?.providerId).toBe('string');
      expect(v2?.providerId).not.toBe(sold);
    });

    test('refuses to change a sold price in place (BL-5)', async ({ subject }) => {
      await subject.syncCatalog(catalog(), { dryRun: false });
      const edited = catalog();
      const price = edited.plans[0]?.prices[0];
      if (price !== undefined) price.amount_minor += 500;
      expect(await rejection(subject.syncCatalog(edited, { dryRun: false }))).not.toBeNull();
      const after = await subject.syncCatalog(catalog(), { dryRun: true });
      for (const change of after.changes) expect(change.action).toBe('none');
    });

    test('adds a version for a price that sells new extras, and leaves the sold one with its own (BL-5, 14.3; Q15)', async ({
      subject,
    }) => {
      const applied = await subject.syncCatalog(catalog(), { dryRun: false });
      const edited = withExtraNumberV2(catalog());
      edited.plans[0]?.prices.push({ ...starterMonth(), version: 2, extras: [EXTRA_NUMBER_V2, OWN_KEY_V1] });
      const diff = await subject.syncCatalog(edited, { dryRun: false });
      expect(changeOf(diff, 'starter-month-cad', 1)).toMatchObject({
        action: 'none',
        providerId: priceIdOf(applied, 'starter-month-cad', 1),
      });
      expect(changeOf(diff, 'starter-month-cad', 2)?.action).toBe('create');
      expect(changeOf(diff, 'extra-number-month-cad', 2)?.action).toBe('create');
      expect(changeOf(diff, 'extra-number-month-cad', 1)).toMatchObject({
        action: 'none',
        providerId: priceIdOf(applied, 'extra-number-month-cad', 1),
      });
    });

    test('refuses to change the extras a sold price sells in place, changing nothing (BL-5; Q15)', async ({
      subject,
    }) => {
      await subject.syncCatalog(catalog(), { dryRun: false });
      const edited = withExtraNumberV2(catalog());
      const sold = edited.plans[0]?.prices[0];
      if (sold !== undefined) sold.extras = [EXTRA_NUMBER_V2, OWN_KEY_V1];
      expect(await rejection(subject.syncCatalog(edited, { dryRun: false }))).not.toBeNull();
      const planned = await subject.syncCatalog(withExtraNumberV2(catalog()), { dryRun: true });
      expect(changeOf(planned, 'extra-number-month-cad', 2)).toMatchObject({ action: 'create', providerId: null });
      for (const change of planned.changes.filter((c) => c.key !== 'extra-number-month-cad' || c.version !== 2)) {
        expect(change.action).toBe('none');
      }
    });

    test('refuses a catalog whose price sells a missing extra, one in another currency, or two of one kind, changing nothing (14.3; Q15)', async ({
      subject,
    }) => {
      const missing = catalog();
      const otherCurrency = catalog();
      otherCurrency.extras.push({
        key: 'extra-number-month-usd',
        kind: 'extra_phone_number_monthly',
        version: 1,
        currency: 'USD',
        amount_minor: 200,
        retired: false,
      });
      const twoOfAKind = withExtraNumberV2(catalog());
      const broken: Array<[Catalog, Array<{ key: string; version: number }>]> = [
        [missing, [{ key: 'extra-number-month-cad', version: 9 }, OWN_KEY_V1]],
        [otherCurrency, [{ key: 'extra-number-month-usd', version: 1 }, OWN_KEY_V1]],
        [twoOfAKind, [EXTRA_NUMBER_V1, EXTRA_NUMBER_V2, OWN_KEY_V1]],
      ];
      for (const [refused, extras] of broken) {
        const price = refused.plans[0]?.prices[0];
        if (price !== undefined) price.extras = extras;
        expect(CatalogSchema.safeParse(refused).success).toBe(false);
        for (const dryRun of [true, false]) {
          expect(await rejection(subject.syncCatalog(refused, { dryRun }))).not.toBeNull();
        }
      }
      const planned = await subject.syncCatalog(catalog(), { dryRun: true });
      for (const change of planned.changes) expect(change.action).toBe('create');
    });

    test('retires a price without deleting it (14.3, 14.7)', async ({ subject }) => {
      const applied = await subject.syncCatalog(catalog(), { dryRun: false });
      const retired = catalog();
      const year = retired.plans[0]?.prices.find((p) => p.key === 'starter-year-cad');
      if (year !== undefined) year.retired = true;
      const diff = await subject.syncCatalog(retired, { dryRun: false });
      expect(diff.changes.find((c) => c.kind === 'price' && c.key === 'starter-year-cad')).toMatchObject({
        action: 'retire',
        providerId: priceIdOf(applied, 'starter-year-cad', 1),
      });
      const again = await subject.syncCatalog(retired, { dryRun: false });
      expect(again.changes.find((c) => c.kind === 'price' && c.key === 'starter-year-cad')).toMatchObject({
        action: 'none',
        providerId: priceIdOf(applied, 'starter-year-cad', 1),
      });
    });

    // Customers, checkout and plan changes (14.2, 14.5, 14.6) ------------------------------------------

    test('creates the customer once (14.2)', async ({ subject }) => {
      const account = accountOf(subject, ORG_A);
      const first = await subject.ensureCustomer(account, contactOf(ORG_A));
      expect(typeof first).toBe('string');
      expect(await subject.ensureCustomer(account, contactOf(ORG_A))).toBe(first);
      expect(await subject.ensureCustomer({ ...account, providerCustomerId: first }, contactOf(ORG_A))).toBe(first);
    });

    test("keeps each organization's customer apart (14.2)", async ({ subject }) => {
      const a = await subject.ensureCustomer(accountOf(subject, ORG_A), contactOf(ORG_A));
      const b = await subject.ensureCustomer(accountOf(subject, ORG_B), contactOf(ORG_B));
      expect(a).not.toBe(b);
    });

    test("returns the provider's checkout page for a new subscription (14.2, 14.6)", async ({ subject }) => {
      const applied = await subject.syncCatalog(catalog(), { dryRun: false });
      const fresh = accountOf(subject, ORG_A);
      const customerId = await subject.ensureCustomer(fresh, contactOf(ORG_A));
      const started = await subject.checkout({
        account: { ...fresh, providerCustomerId: customerId },
        priceId: priceIdOf(applied, 'starter-month-cad', 1),
        returnUrl: RETURN_URL,
      });
      expect('url' in started ? isHttpsUrl(started.url) : false).toBe(true);
    });

    test('moves an existing subscription to the price at checkout and answers changed (14.2, 14.6)', async (instance) => {
      const { subject, driver } = instance;
      const { account, diff } = await subscribed(instance, ORG_A);
      const pro = priceIdOf(diff, 'pro-month-cad', 1);
      expect(await subject.checkout({ account, priceId: pro, returnUrl: RETURN_URL })).toEqual({ changed: true });
      expect((await subscriptionOf(driver, account)).priceId).toBe(pro);
    });

    test('sends webhooks for a completed checkout that name the subscription, its price, its period and only its organization (14.6)', async (instance) => {
      const { subject, driver } = instance;
      const { account } = await subscribed(instance, ORG_A);
      const held = await subscriptionOf(driver, account);
      const events = await eventsOf(instance);
      expect(
        events.some(
          (event) =>
            event.type === 'subscription.active' &&
            event.providerSubscriptionId === account.providerSubscriptionId &&
            event.priceId === account.priceId &&
            event.periodStart.getTime() === held.periodStart.getTime() &&
            event.periodEnd.getTime() === held.periodEnd.getTime(),
        ),
      ).toBe(true);
      for (const event of events) {
        expect(event.provider).toBe(subject.id);
        expect([null, ORG_A]).toContain(event.orgId);
        expect([null, account.providerCustomerId]).toContain(event.providerCustomerId);
      }
      expect(await driver.takeWebhooks(SECRET)).toHaveLength(0);
    });

    test('changes the plan now, and says so in a webhook (14.5, 14.6)', async (instance) => {
      const { subject, driver } = instance;
      const { account, diff } = await subscribed(instance, ORG_A);
      await eventsOf(instance);
      const pro = priceIdOf(diff, 'pro-month-cad', 1);
      await subject.changePlan(account, pro, 'now');
      expect(await subscriptionOf(driver, account)).toMatchObject({
        priceId: pro,
        scheduledPriceId: null,
        scheduledAt: null,
      });
      const events = await eventsOf(instance);
      expect(events.some((e) => e.type === 'subscription.updated' && e.priceId === pro)).toBe(true);
    });

    test("changes the plan at the cycle end: the provider's period end, keeping the current price until then (14.5; Q15)", async (instance) => {
      const { subject, driver } = instance;
      const { account, diff } = await subscribed(instance, ORG_A, 'pro-month-cad');
      const starter = priceIdOf(diff, 'starter-month-cad', 1);
      await subject.changePlan(account, starter, 'cycle_end');
      const held = await subscriptionOf(driver, account);
      expect(held).toMatchObject({ priceId: account.priceId, scheduledPriceId: starter, status: 'active' });
      expect(held.scheduledAt).toEqual(held.periodEnd);
    });

    test('drops a plan change scheduled for the cycle end when the plan changes now: the latest choice holds (14.5)', async (instance) => {
      const { subject, driver } = instance;
      const { account, diff } = await subscribed(instance, ORG_A, 'pro-month-cad');
      await subject.changePlan(account, priceIdOf(diff, 'starter-month-cad', 1), 'cycle_end');
      const proYear = priceIdOf(diff, 'pro-year-cad', 1);
      await subject.changePlan(account, proYear, 'now');
      expect(await subscriptionOf(driver, account)).toMatchObject({
        priceId: proYear,
        scheduledPriceId: null,
        scheduledAt: null,
      });
    });

    test(
      'applies a plan change scheduled for the cycle end when the period renews (14.5)',
      async (instance) => {
        const { subject, driver } = instance;
        const renew = driverMethod(driver, 'renew');
        const { account, diff } = await subscribed(instance, ORG_A, 'pro-month-cad');
        const starter = priceIdOf(diff, 'starter-month-cad', 1);
        await subject.changePlan(account, starter, 'cycle_end');
        const before = await subscriptionOf(driver, account);
        await renew(account.providerSubscriptionId ?? '');
        const after = await subscriptionOf(driver, account);
        expect(after).toMatchObject({ priceId: starter, scheduledPriceId: null, scheduledAt: null });
        expect(after.periodStart).toEqual(before.periodEnd);
      },
      'renewal',
    );

    test("downgrades a yearly plan at the end of the provider's year, never at the account's monthly cycle end (14.5, BL-6; Q15)", async (instance) => {
      const { subject, driver } = instance;
      const { account, diff } = await subscribed(instance, ORG_A, 'pro-year-cad');
      const { periodStart, periodEnd } = await activePeriod(instance);
      expect(periodEnd.getTime() - periodStart.getTime()).toBeGreaterThanOrEqual(365 * DAY_MS);
      const yearly = withCycleFrom(account, periodStart);
      expect(yearly.cycleEnd.getTime()).toBeLessThan(periodEnd.getTime());
      const starter = priceIdOf(diff, 'starter-year-cad', 1);
      await subject.changePlan(yearly, starter, 'cycle_end');
      const held = await subscriptionOf(driver, yearly);
      expect(held).toMatchObject({ priceId: account.priceId, scheduledPriceId: starter, status: 'active' });
      expect(held.periodEnd).toEqual(periodEnd);
      expect(held.scheduledAt).toEqual(periodEnd);
    });

    test(
      "starts the downgraded yearly plan's next year at the end of the provider's year (14.5, BL-6; Q15)",
      async (instance) => {
        const { subject, driver } = instance;
        const renew = driverMethod(driver, 'renew');
        const { account, diff } = await subscribed(instance, ORG_A, 'pro-year-cad');
        const { periodStart, periodEnd } = await activePeriod(instance);
        const starter = priceIdOf(diff, 'starter-year-cad', 1);
        await subject.changePlan(withCycleFrom(account, periodStart), starter, 'cycle_end');
        await renew(account.providerSubscriptionId ?? '');
        const renewed = (await eventsOf(instance)).flatMap((e) => (e.type === 'subscription.updated' ? [e] : []));
        expect(renewed.map((e) => [e.priceId, e.periodStart.getTime()])).toEqual([[starter, periodEnd.getTime()]]);
        const held = await subscriptionOf(driver, account);
        expect(held).toMatchObject({ priceId: starter, scheduledPriceId: null, periodStart: periodEnd });
        expect(held.periodEnd.getTime() - periodEnd.getTime()).toBeGreaterThanOrEqual(365 * DAY_MS);
      },
      'renewal',
    );

    test("cancels at the cycle end: the provider's period end, keeping the subscription until then, and says so in a webhook (14.5, 14.6; Q15)", async (instance) => {
      const { subject, driver } = instance;
      const { account } = await subscribed(instance, ORG_A);
      await eventsOf(instance);
      await subject.cancel(account, 'cycle_end');
      const held = await subscriptionOf(driver, account);
      expect(held).toMatchObject({ status: 'active', cancelAtPeriodEnd: true });
      const canceled = canceledEvents(await eventsOf(instance), account);
      expect(canceled.length).toBeGreaterThan(0);
      for (const event of canceled) expect(event.endsAt).toEqual(held.periodEnd);
    });

    for (const how of ['changePlan now', 'checkout'] as const) {
      test(`withdraws a cancellation set for the cycle end when the customer picks a plan again with ${how}, and says so with subscription.updated after the subscription.canceled (14.2, 14.5, 14.6; Q203)`, async (instance) => {
        const { subject, driver } = instance;
        const { account, diff } = await subscribed(instance, ORG_A);
        const pro = priceIdOf(diff, 'pro-month-cad', 1);
        await subject.cancel(account, 'cycle_end');
        expect(await subscriptionOf(driver, account)).toMatchObject({ status: 'active', cancelAtPeriodEnd: true });
        await eventsOf(instance);
        if (how === 'checkout') {
          expect(await subject.checkout({ account, priceId: pro, returnUrl: RETURN_URL })).toEqual({ changed: true });
        } else {
          await subject.changePlan(account, pro, 'now');
        }
        expect(await subscriptionOf(driver, account)).toMatchObject({
          status: 'active',
          priceId: pro,
          cancelAtPeriodEnd: false,
        });
        // The only event that tells Voice the account stays: W4-BAPI reads it as the cancellation withdrawn.
        const events = await eventsOf(instance);
        expect(
          events.some(
            (event) =>
              event.type === 'subscription.updated' &&
              event.providerSubscriptionId === account.providerSubscriptionId &&
              event.priceId === pro,
          ),
        ).toBe(true);
        expect(canceledEvents(events, account)).toEqual([]);
      });
    }

    test(
      'renews, and does not end, a subscription whose cancellation was withdrawn by a plan picked now (14.5; Q203)',
      async (instance) => {
        const { subject, driver } = instance;
        const renew = driverMethod(driver, 'renew');
        const { account, diff } = await subscribed(instance, ORG_A);
        await subject.cancel(account, 'cycle_end');
        const before = await subscriptionOf(driver, account);
        await subject.changePlan(account, priceIdOf(diff, 'pro-month-cad', 1), 'now');
        await renew(account.providerSubscriptionId ?? '');
        const after = await subscriptionOf(driver, account);
        expect(after).toMatchObject({ status: 'active', cancelAtPeriodEnd: false });
        expect(after.periodEnd.getTime()).toBeGreaterThan(before.periodEnd.getTime());
      },
      'renewal',
    );

    test(
      'ends a subscription canceled at the cycle end when its period ends (14.5)',
      async (instance) => {
        const { subject, driver } = instance;
        const renew = driverMethod(driver, 'renew');
        const { account } = await subscribed(instance, ORG_A);
        await subject.cancel(account, 'cycle_end');
        await renew(account.providerSubscriptionId ?? '');
        expect((await subscriptionOf(driver, account)).status).toBe('canceled');
      },
      'renewal',
    );

    test("cancels a yearly plan at the end of the provider's year, never at the account's monthly cycle end (14.5, BL-6; Q15)", async (instance) => {
      const { subject, driver } = instance;
      const { account } = await subscribed(instance, ORG_A, 'starter-year-cad');
      const { periodStart, periodEnd } = await activePeriod(instance);
      expect(periodEnd.getTime() - periodStart.getTime()).toBeGreaterThanOrEqual(365 * DAY_MS);
      const yearly = withCycleFrom(account, periodStart);
      await subject.cancel(yearly, 'cycle_end');
      expect(await subscriptionOf(driver, yearly)).toMatchObject({
        status: 'active',
        cancelAtPeriodEnd: true,
        periodEnd,
      });
      const canceled = canceledEvents(await eventsOf(instance), yearly);
      expect(canceled.length).toBeGreaterThan(0);
      for (const event of canceled) {
        expect(event.endsAt).toEqual(periodEnd);
        expect(event.endsAt.getTime()).toBeGreaterThan(yearly.cycleEnd.getTime());
      }
    });

    test("takes the account as stored after the cancellation, canceled with paidUntil from the event's endsAt, and still withdraws the cancellation when a plan is picked now (14.5, 14.7; Q203, Q235)", async (instance) => {
      const { subject, driver } = instance;
      const { account, diff } = await subscribed(instance, ORG_A, 'starter-year-cad');
      const { periodStart, periodEnd } = await activePeriod(instance);
      const yearly = withCycleFrom(account, periodStart);
      await subject.cancel(yearly, 'cycle_end');
      const [event] = canceledEvents(await eventsOf(instance), yearly);
      if (event === undefined) throw new Error('expected the subscription.canceled event');
      // What billing.reconcile stores from the event: the end of the paid year, not of the monthly cycle.
      const stored: BillingAccount = { ...yearly, state: 'canceled', paidUntil: event.endsAt };
      expect(stored.paidUntil).toEqual(periodEnd);
      expect(event.endsAt.getTime()).toBeGreaterThan(stored.cycleEnd.getTime());
      // The provider reads its own period end, never the stored date: a repeated cancel changes nothing.
      await subject.cancel(stored, 'cycle_end');
      expect(await subscriptionOf(driver, stored)).toMatchObject({
        status: 'active',
        cancelAtPeriodEnd: true,
        periodEnd,
      });
      const pro = priceIdOf(diff, 'pro-year-cad', 1);
      await subject.changePlan(stored, pro, 'now');
      expect(await subscriptionOf(driver, stored)).toMatchObject({
        status: 'active',
        priceId: pro,
        cancelAtPeriodEnd: false,
      });
      const events = await eventsOf(instance);
      expect(canceledEvents(events, stored)).toEqual([]);
      expect(events.some((e) => e.type === 'subscription.updated' && e.priceId === pro)).toBe(true);
    });

    test('cancels now (14.5, 6.4)', async (instance) => {
      const { subject, driver } = instance;
      const { account } = await subscribed(instance, ORG_A);
      await subject.cancel(account, 'now');
      expect((await subscriptionOf(driver, account)).status).toBe('canceled');
    });

    test('cancels again without failing, so a retried cancellation succeeds (14.5, 6.4)', async (instance) => {
      const { subject, driver } = instance;
      const { account } = await subscribed(instance, ORG_A);
      await subject.cancel(account, 'now');
      expect(await rejection(subject.cancel(account, 'now'))).toBeNull();
      expect((await subscriptionOf(driver, account)).status).toBe('canceled');
    });

    test('refuses to change a subscription it does not hold, with a VendorError (14.2, 7.3)', async ({ subject }) => {
      const applied = await subject.syncCatalog(catalog(), { dryRun: false });
      const customerId = await subject.ensureCustomer(accountOf(subject, ORG_A), contactOf(ORG_A));
      const stranger = accountOf(subject, ORG_A, {
        providerCustomerId: customerId,
        providerSubscriptionId: 'sub_billing_contract_unknown',
        priceId: priceIdOf(applied, 'starter-month-cad', 1),
      });
      const pro = priceIdOf(applied, 'pro-month-cad', 1);
      expect(await rejection(subject.changePlan(stranger, pro, 'now'))).toMatchObject({ name: 'VendorError' });
      expect(await rejection(subject.cancel(stranger, 'now'))).toMatchObject({ name: 'VendorError' });
      const lines = [lineOf(ORG_A, 'transfers', 'call_1', 1, 2)];
      expect(await rejection(subject.reportUsage(stranger, lines))).toMatchObject({ name: 'VendorError' });
    });

    test("returns the provider's portal for the customer (14.6)", async (instance) => {
      const { account } = await subscribed(instance, ORG_A);
      expect(isHttpsUrl(await instance.subject.portalUrl(account))).toBe(true);
    });

    // Usage (14.2, 14.4) -----------------------------------------------------------------------------

    test("returns each line's provider reference (14.4, BL-9)", async (instance) => {
      const { account } = await subscribed(instance, ORG_A);
      const lines = usageLines(ORG_A);
      const reported = await instance.subject.reportUsage(account, lines);
      expect(reported.map((r) => r.key).sort()).toEqual(lines.map((l) => l.key).sort());
      for (const line of reported) expect(line.providerRef === null || typeof line.providerRef === 'string').toBe(true);
    });

    test('takes each line once, however often it is reported (14.4)', async (instance) => {
      const { subject, driver } = instance;
      const { account } = await subscribed(instance, ORG_A);
      const lines = usageLines(ORG_A);
      const first = await subject.reportUsage(account, lines);
      const again = await subject.reportUsage(account, lines);
      expect(byKey(again)).toEqual(byKey(first));
      const held = await driver.usage(account.providerSubscriptionId ?? '');
      expect(totals(held)).toEqual(expectedTotals(lines));
      const keys = held.flatMap((entry) => entry.lineKeys);
      expect(new Set(keys).size).toBe(keys.length);
    });

    test('takes the new lines of a retried batch without counting the old ones again (14.4, 14.8 sweep)', async (instance) => {
      const { subject, driver } = instance;
      const { account } = await subscribed(instance, ORG_A);
      const lines = usageLines(ORG_A);
      await subject.reportUsage(account, lines.slice(0, 2));
      await subject.reportUsage(account, lines);
      expect(totals(await driver.usage(account.providerSubscriptionId ?? ''))).toEqual(expectedTotals(lines));
    });

    test('takes usage as its usageTiming says: a meter event per line, or a charge per kind at the close (14.2, 14.4)', async (instance) => {
      const { subject, driver } = instance;
      const { account } = await subscribed(instance, ORG_A);
      const lines = usageLines(ORG_A);
      const reported = await subject.reportUsage(account, lines);
      const held = await driver.usage(account.providerSubscriptionId ?? '');
      if (subject.usageTiming === 'as_it_happens') {
        expect(held).toHaveLength(lines.length);
        for (const entry of held) expect(entry.lineKeys).toHaveLength(1);
      } else {
        const kinds = held.map((entry) => entry.kind);
        expect(new Set(kinds).size).toBe(kinds.length);
        expect([...kinds].sort()).toEqual([...new Set(lines.map((l) => l.kind))].sort());
      }
      const refs = byKey(reported);
      for (const entry of held) for (const key of entry.lineKeys) expect(refs[key]).toBe(entry.providerRef);
    });

    // Webhooks (12, 14.6, 14.7, 14.9) ---------------------------------------------------------------------

    test('normalizes its webhooks into events BillingEventSchema reads back, from this provider (14.6, 14.7)', async (instance) => {
      await subscribed(instance, ORG_A);
      const events = await eventsOf(instance);
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        expect(event.provider).toBe(instance.subject.id);
        expect(BillingEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
      }
    });

    test('gives a duplicated delivery the same event IDs, so it is stored once (14.6, 14.7)', async (instance) => {
      await subscribed(instance, ORG_A);
      const requests = await instance.driver.takeWebhooks(SECRET);
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) {
        const first = await instance.subject.parseWebhook(request.clone(), SECRET);
        const second = await instance.subject.parseWebhook(request.clone(), SECRET);
        expect(second.map((e) => e.providerEventId)).toEqual(first.map((e) => e.providerEventId));
      }
    });

    test('refuses a webhook whose body was altered after signing (14.6, 14.9)', async (instance) => {
      await subscribed(instance, ORG_A);
      const [request] = await instance.driver.takeWebhooks(SECRET);
      if (request === undefined) throw new Error('the provider sent no webhook for a completed checkout');
      expect(await rejection(instance.subject.parseWebhook(await altered(request), SECRET))).not.toBeNull();
    });

    test('refuses a webhook signed with another secret (14.9)', async (instance) => {
      await subscribed(instance, ORG_A);
      const [request] = await instance.driver.takeWebhooks(SECRET);
      if (request === undefined) throw new Error('the provider sent no webhook for a completed checkout');
      expect(await rejection(instance.subject.parseWebhook(request, `${SECRET}-other`))).not.toBeNull();
    });

    test('refuses every webhook when the secret is empty, even one signed with an empty key, as a forger could sign it: it never checks with one (14.9; Q2)', async (instance) => {
      await subscribed(instance, ORG_A);
      const forged = await instance.driver.takeWebhooks('');
      expect(forged.length).toBeGreaterThan(0);
      for (const request of forged) {
        expect(await rejection(instance.subject.parseWebhook(request, ''))).not.toBeNull();
      }
    });

    test('takes a webhook signed within 5 minutes before or after now (12 "5-minute replay window")', async (instance) => {
      for (const [n, offset] of [
        -(REPLAY_WINDOW_MS - REPLAY_MARGIN_MS),
        REPLAY_WINDOW_MS - REPLAY_MARGIN_MS,
      ].entries()) {
        const requests = await webhooksSigned(instance, offset, n);
        expect(requests.length).toBeGreaterThan(0);
        for (const request of requests)
          expect(await rejection(instance.subject.parseWebhook(request, SECRET))).toBeNull();
      }
    });

    test("refuses a webhook signed more than 5 minutes before or after now, so a captured one can't be replayed (12)", async (instance) => {
      for (const [n, offset] of [
        -(REPLAY_WINDOW_MS + REPLAY_MARGIN_MS),
        REPLAY_WINDOW_MS + REPLAY_MARGIN_MS,
      ].entries()) {
        const requests = await webhooksSigned(instance, offset, n);
        expect(requests.length).toBeGreaterThan(0);
        for (const request of requests) {
          expect(await rejection(instance.subject.parseWebhook(request, SECRET))).not.toBeNull();
        }
      }
    });

    test(
      'the replay window includes its edges: a webhook signed exactly 5 minutes before or after now is taken, a second more is not (12)',
      async (instance) => {
        const now = (await driverMethod(instance.driver, 'now')()).getTime();
        // The whole seconds nearest the edges, inside the window: what a provider that signs seconds can sign.
        const earliest = Math.ceil((now - REPLAY_WINDOW_MS) / SECOND_MS) * SECOND_MS;
        const latest = Math.floor((now + REPLAY_WINDOW_MS) / SECOND_MS) * SECOND_MS;
        const cases: Array<[number, boolean]> = [
          [earliest, true],
          [latest, true],
          [earliest - SECOND_MS, false],
          [latest + SECOND_MS, false],
        ];
        for (const [n, [at, taken]] of cases.entries()) {
          const requests = await webhooksSigned(instance, at - now, n);
          expect(requests.length).toBeGreaterThan(0);
          for (const request of requests) {
            const refused = await rejection(instance.subject.parseWebhook(request, SECRET));
            if (taken) expect(refused).toBeNull();
            else expect(refused).not.toBeNull();
          }
        }
      },
      'clock',
    );

    // Checks and failures (13.4, 7.3) ------------------------------------------------------------------

    test('passes its read-only API check on a working provider (13.4)', async ({ subject }) => {
      expect(await rejection(subject.check())).toBeNull();
    });

    for (const kind of PROVIDER_FAILURES) {
      test(
        `reports a provider ${kind} failure as a VendorError of that kind, naming the adapter (7.3)`,
        async ({ subject, driver }) => {
          await driverMethod(driver, 'failNext')(kind);
          expect(await rejection(subject.check())).toEqual({ name: 'VendorError', kind, adapter: subject.id });
          expect(await rejection(subject.check())).toBeNull();
        },
        'failures',
      );
    }
  });
}

// Fixtures --------------------------------------------------------------------------------------------

const EXTRA_NUMBER_V1 = { key: 'extra-number-month-cad', version: 1 };
const EXTRA_NUMBER_V2 = { key: 'extra-number-month-cad', version: 2 };
const OWN_KEY_V1 = { key: 'own-key-minute-cad', version: 1 };

function cad(amountMinor: number): { amount_minor: number; currency: string } {
  return { amount_minor: amountMinor, currency: 'CAD' };
}

/** The extras every launch price sells (14.3 "Other prices"), by key and version. */
function launchExtras(): Array<{ key: string; version: number }> {
  return [{ ...EXTRA_NUMBER_V1 }, { ...OWN_KEY_V1 }];
}

function starterMonth(): Catalog['plans'][number]['prices'][number] {
  return {
    key: 'starter-month-cad',
    version: 1,
    interval: 'month',
    currency: 'CAD',
    amount_minor: 3700,
    overage: { per_minute: cad(20), per_text_segment: cad(2), per_transfer: cad(2) },
    extras: launchExtras(),
    retired: false,
  };
}

/** A fresh copy of the draft launch catalog's paid plans and other prices (14.3), in CAD. */
function catalog(): Catalog {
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
          starterMonth(),
          {
            key: 'starter-year-cad',
            version: 1,
            interval: 'year',
            currency: 'CAD',
            amount_minor: 37000,
            overage: { per_minute: cad(20), per_text_segment: cad(2), per_transfer: cad(2) },
            extras: launchExtras(),
            retired: false,
          },
        ],
      },
      {
        key: 'pro',
        name: 'Pro',
        managed: false,
        allowances: { voice_minutes: 500, text_segments: 200, transfers: 100, phone_numbers: 1 },
        outbound: 'all',
        call_limit_seconds: 1_800,
        prices: [
          {
            key: 'pro-month-cad',
            version: 1,
            interval: 'month',
            currency: 'CAD',
            amount_minor: 8700,
            overage: { per_minute: cad(18), per_text_segment: cad(2), per_transfer: cad(2) },
            extras: launchExtras(),
            retired: false,
          },
          {
            key: 'pro-year-cad',
            version: 1,
            interval: 'year',
            currency: 'CAD',
            amount_minor: 87000,
            overage: { per_minute: cad(18), per_text_segment: cad(2), per_transfer: cad(2) },
            extras: launchExtras(),
            retired: false,
          },
        ],
      },
    ],
    extras: [
      {
        key: 'extra-number-month-cad',
        kind: 'extra_phone_number_monthly',
        version: 1,
        currency: 'CAD',
        amount_minor: 300,
        retired: false,
      },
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

/** The catalog with a second version of the extra number's price, which no plan price sells yet (BL-5). */
function withExtraNumberV2(source: Catalog): Catalog {
  source.version += 1;
  source.extras.push({
    key: 'extra-number-month-cad',
    kind: 'extra_phone_number_monthly',
    version: 2,
    currency: 'CAD',
    amount_minor: 400,
    retired: false,
  });
  return source;
}

function priceVersions(source: Catalog): Array<{ key: string; version: number }> {
  return [...source.plans.flatMap((plan) => plan.prices), ...source.extras].map(({ key, version }) => ({
    key,
    version,
  }));
}

function changeOf(diff: CatalogDiff, key: string, version: number): CatalogDiff['changes'][number] | undefined {
  return diff.changes.find((c) => c.kind === 'price' && c.key === key && c.version === version);
}

function priceIdOf(diff: CatalogDiff, key: string, version: number): string {
  const change = changeOf(diff, key, version);
  if (change?.providerId == null) throw new Error(`the catalog sync gave no provider ID for ${key}@${version}`);
  return change.providerId;
}

/** Each change's action, without the provider's free-text detail. */
function summary(diff: CatalogDiff): string[] {
  return diff.changes.map((c) => `${c.kind}:${c.key}@${c.version ?? '-'}:${c.action}`).sort();
}

function providerIds(diff: CatalogDiff): Record<string, string | null> {
  return Object.fromEntries(diff.changes.map((c) => [`${c.kind}:${c.key}@${c.version ?? '-'}`, c.providerId]));
}

function accountOf(
  provider: BillingProvider,
  orgId: OrgId,
  ids: { providerCustomerId?: string; providerSubscriptionId?: string; priceId?: string } = {},
): BillingAccount {
  return {
    orgId,
    state: ids.providerSubscriptionId === undefined ? 'free' : 'active',
    provider: provider.id,
    providerCustomerId: ids.providerCustomerId ?? null,
    providerSubscriptionId: ids.providerSubscriptionId ?? null,
    priceId: ids.priceId ?? null,
    currency: 'CAD',
    cycleStart: new Date(CYCLE.start),
    cycleEnd: new Date(CYCLE.end),
    paidUntil: null,
    cap: null,
  };
}

/** The account with its allowance cycle from the subscription date: monthly, also on a yearly plan (BL-6). */
function withCycleFrom(account: BillingAccount, subscribedAt: Date): BillingAccount {
  return { ...account, cycleStart: new Date(subscribedAt), cycleEnd: monthAfter(subscribedAt) };
}

/** A calendar month later, in UTC, kept within a shorter month (Jan 31 → Feb 28). */
function monthAfter(from: Date): Date {
  const target = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  target.setUTCHours(from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds());
  return target;
}

function contactOf(orgId: OrgId): { email: string; name: string } {
  return { email: `billing+${orgId}@example.com`, name: `Organization ${orgId}` };
}

/** A paying subscriber: the catalog applied, the customer made, a checkout of `priceKey` completed. */
async function subscribed(
  instance: Instance,
  orgId: OrgId,
  priceKey = 'starter-month-cad',
): Promise<{ account: BillingAccount; diff: CatalogDiff }> {
  const { subject, driver } = instance;
  const diff = await subject.syncCatalog(catalog(), { dryRun: false });
  const priceId = priceIdOf(diff, priceKey, 1);
  const fresh = accountOf(subject, orgId);
  const providerCustomerId = await subject.ensureCustomer(fresh, contactOf(orgId));
  const started = await subject.checkout({
    account: { ...fresh, providerCustomerId },
    priceId,
    returnUrl: RETURN_URL,
  });
  if (!('url' in started)) throw new Error('a new subscription starts with a checkout page (14.2)');
  const done = await driver.completeCheckout(started.url);
  return { account: accountOf(subject, orgId, { ...done, priceId }), diff };
}

/** A completed checkout's webhooks for a new organization, signed `offsetMs` after now (12). */
async function webhooksSigned(instance: Instance, offsetMs: number, n: number): Promise<readonly Request[]> {
  await subscribed(instance, `org_billing_contract_replay_${n}`);
  return instance.driver.takeWebhooks(SECRET, offsetMs);
}

async function subscriptionOf(
  driver: BillingProviderDriver,
  account: BillingAccount,
): Promise<BillingProviderSubscriptionView> {
  const view = await driver.subscription(account.providerSubscriptionId ?? '');
  if (view === null) throw new Error(`the provider holds no subscription ${account.providerSubscriptionId}`);
  return view;
}

/** Every event of the webhooks sent since the last call, parsed by the subject. */
async function eventsOf(instance: Instance): Promise<BillingEvent[]> {
  const events: BillingEvent[] = [];
  for (const request of await instance.driver.takeWebhooks(SECRET)) {
    events.push(...(await instance.subject.parseWebhook(request, SECRET)));
  }
  return events;
}

/** The provider's period, from the `subscription.active` event of the checkout just completed (14.6). */
async function activePeriod(instance: Instance): Promise<{ periodStart: Date; periodEnd: Date }> {
  for (const event of await eventsOf(instance)) {
    if (event.type === 'subscription.active') return { periodStart: event.periodStart, periodEnd: event.periodEnd };
  }
  throw new Error('the provider sent no subscription.active for a completed checkout (14.6)');
}

function canceledEvents(
  events: readonly BillingEvent[],
  account: BillingAccount,
): Array<Extract<BillingEvent, { type: 'subscription.canceled' }>> {
  return events.flatMap((event) =>
    event.type === 'subscription.canceled' && event.providerSubscriptionId === account.providerSubscriptionId
      ? [event]
      : [],
  );
}

function lineOf(orgId: OrgId, kind: RatedLineKind, source: string, quantity: number, unitMinor: number): RatedLine {
  return {
    key: `${orgId}:${CYCLE.date}:${kind}:${source}`,
    orgId,
    cycle: CYCLE.date,
    kind,
    quantity,
    unitPrice: { amountMinor: unitMinor, currency: 'CAD' },
    amount: { amountMinor: quantity * unitMinor, currency: 'CAD' },
    callId: source.startsWith('call_') ? source : null,
    at: new Date('2026-01-10T15:00:00Z'),
  };
}

/** One cycle's lines of several kinds (14.4 "What counts"), two of them of the same kind. */
function usageLines(orgId: OrgId): RatedLine[] {
  return [
    lineOf(orgId, 'overage_minutes', 'call_1', 3, 20),
    lineOf(orgId, 'text_segments', 'msg_1', 2, 2),
    lineOf(orgId, 'overage_minutes', 'call_2', 1, 20),
    lineOf(orgId, 'transfers', 'call_2', 1, 2),
  ];
}

function byKey(reported: ReadonlyArray<{ key: string; providerRef: string | null }>): Record<string, string | null> {
  return Object.fromEntries(reported.map((line) => [line.key, line.providerRef]));
}

function totals(held: readonly BillingProviderUsageView[]): Record<string, { quantity: number; amountMinor: number }> {
  const sums: Record<string, { quantity: number; amountMinor: number }> = {};
  for (const entry of held) {
    const sum = sums[entry.kind] ?? { quantity: 0, amountMinor: 0 };
    sum.quantity += entry.quantity;
    sum.amountMinor += entry.amount.amountMinor;
    sums[entry.kind] = sum;
  }
  return sums;
}

function expectedTotals(lines: readonly RatedLine[]): Record<string, { quantity: number; amountMinor: number }> {
  return totals(
    lines.map((line) => ({
      kind: line.kind,
      quantity: line.quantity,
      amount: line.amount,
      lineKeys: [line.key],
      providerRef: null,
    })),
  );
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The same request with one bit of its body changed, its signature kept. */
async function altered(request: Request): Promise<Request> {
  const body = new Uint8Array(await request.clone().arrayBuffer());
  const middle = Math.floor(body.length / 2);
  body[middle] = (body[middle] ?? 0) ^ 0x01;
  return new Request(request.url, { method: request.method, headers: request.headers, body });
}

/** What a call threw, as plain values both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, kind, adapter } = error as { name?: unknown; kind?: unknown; adapter?: unknown };
    return { name, kind, adapter };
  }
}
