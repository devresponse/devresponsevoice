// A BillingProvider (14.2) in memory: catalog sync with versioned prices (14.3, BL-5), customers,
// checkout pages, plan changes, cancellation, usage taken as it happens or at the cycle's close
// (14.4), the portal, and signed webhooks (14.6). Like every vendor fake it is provisional: phase 0's
// recorded traffic replaces it (20.1 row 1). Deterministic: IDs come from counters and times from
// the clock option; nothing is sent anywhere.
//
// Its webhooks use a fake signature, documented here because adapters' tests replay them: the header
// FAKE_BILLING_SIGNATURE_HEADER holds `t=<t>,v1=<mac>`, where <t> is when the provider signed, in
// whole seconds since the Unix epoch, and <mac> the lowercase hex HMAC-SHA256 of `<t>.` followed by
// the raw body, keyed with the webhook secret's UTF-8 bytes; an empty secret signs with the empty
// key, as a forger could. parseWebhook refuses every webhook when the secret is empty, without
// checking it (QUESTIONS.md Q2), and one signed more than INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before
// or after its clock's now (12 "5-minute replay window"). The body is JSON `{ "events": [...] }`,
// each event a BillingEvent with ISO 8601 times. Events of types BillingEventSchema doesn't know
// are skipped, as providers send many.

import { z } from 'zod';
import type { Money, OrgId } from '../common.ts';
import { INBOUND_WEBHOOKS } from '../constants.ts';
import type {
  BillingProviderDriver,
  BillingProviderSubscriptionView,
  BillingProviderUsageView,
} from '../suites/billing-provider.ts';
import {
  type BillingAccount,
  type BillingEvent,
  BillingEventSchema,
  type BillingEventType,
  type BillingInterval,
  type BillingProvider,
  type BillingProviderId,
  type Catalog,
  type CatalogDiff,
  CatalogSchema,
  type RatedLine,
  type RatedLineKind,
  type ReportedLine,
} from '../vendors/billing-provider.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';

/**
 * The header of the fake webhook signature (12, 14.9): `t=<seconds since the epoch>,v1=<lowercase hex
 * HMAC-SHA256 of "<t>." and the raw body, keyed with the secret>`. Provisional, like the fake, until
 * phase 0 (20.1 row 1).
 */
export const FAKE_BILLING_SIGNATURE_HEADER = 'fake-billing-signature';

/** How a FakeBillingProvider is built (14.2). */
export interface FakeBillingProviderOptions {
  /** The provider it stands for (14.2). Default `polar`. */
  id?: BillingProviderId;
  /** When it takes usage (14.2). Default: `cycle_close` for `paddle`, `as_it_happens` for the others. */
  usageTiming?: 'as_it_happens' | 'cycle_close';
  /**
   * The clock of periods, events, invoices and webhook signatures, and the now parseWebhook checks
   * them against (12). Default: stopped at 2026-01-01T00:00:00Z.
   */
  now?: () => Date;
}

/** A price version as the fake provider holds it (14.3, 14.7, BL-5): a test control's answer. */
export interface FakeBillingPrice {
  providerId: string;
  key: string;
  version: number;
  /** A plan's price, or one of the other prices (14.3). */
  kind: 'plan' | 'extra';
  /** The plan's product ID; null for the other prices. */
  productId: string | null;
  /** Null for the other prices. */
  interval: BillingInterval | null;
  currency: string;
  amountMinor: number;
  /** Archived at the provider: no new checkout, while subscribers keep it (14.3, BL-5). */
  retired: boolean;
}

type BillingMethod =
  | 'syncCatalog'
  | 'ensureCustomer'
  | 'checkout'
  | 'changePlan'
  | 'cancel'
  | 'reportUsage'
  | 'portalUrl'
  | 'check';

interface PriceRecord extends FakeBillingPrice {
  /** What a version fixes, compared on every sync: a sold price never changes (BL-5). */
  terms: string;
}

interface CustomerRecord {
  id: string;
  orgId: OrgId;
  email: string;
  name: string;
}

interface CheckoutRecord {
  id: string;
  orgId: OrgId;
  customerId: string;
  priceId: string;
  discountCode: string | null;
  completed: boolean;
}

interface SubscriptionRecord {
  id: string;
  /** From the checkout's metadata, echoed in every event (14.6). */
  orgId: OrgId;
  customerId: string;
  priceId: string;
  /** A price waiting for `periodEnd` (14.5), and when it takes effect; both null when none. */
  scheduledPriceId: string | null;
  scheduledAt: Date | null;
  status: 'active' | 'past_due' | 'canceled';
  cancelAtPeriodEnd: boolean;
  /** The provider's own period: a month or a year, as the price's interval says (BL-6). */
  periodStart: Date;
  periodEnd: Date;
}

interface UsageRecord {
  kind: RatedLineKind;
  quantity: number;
  amount: Money;
  lineKeys: string[];
  providerRef: string;
}

/** Each ledger kind a provider that takes usage as it happens has a meter for (14.4 "What counts"). */
const METERED_KINDS: Record<RatedLineKind, true> = {
  overage_minutes: true,
  own_key_minutes: true,
  text_segments: true,
  transfers: true,
  extra_numbers: true,
};

/** The event types BillingEventSchema reads; a missing one fails to compile. */
const KNOWN_EVENT_TYPES: Record<BillingEventType, true> = {
  'checkout.completed': true,
  'subscription.active': true,
  'subscription.updated': true,
  'subscription.past_due': true,
  'subscription.canceled': true,
  'invoice.paid': true,
  'invoice.failed': true,
};

const WebhookBodySchema = z.strictObject({ events: z.array(z.looseObject({ type: z.string() })) });

const FAKE_BILLING_EPOCH_MS = Date.UTC(2026, 0, 1);
const FAKE_BILLING_ORIGIN = 'https://fake-billing.invalid';
const SECOND_MS = 1_000;
/** FAKE_BILLING_SIGNATURE_HEADER's value: the signing time in seconds, and the MAC. */
const SIGNATURE_PATTERN = /^t=(\d{1,15}),v1=([0-9a-f]{64})$/;
const utf8 = new TextEncoder();

/**
 * An in-memory payment provider (14.2), which also drives itself in the contract suite
 * (BillingProviderDriver):
 * - `syncCatalog`: a product per plan, a price per price version (plans' and the other prices), and,
 *   when it takes usage as it happens, a meter per ledger kind. Every item is listed with its ID,
 *   `none` when unchanged; a dry run changes nothing and gives new items a null ID. A catalog
 *   CatalogSchema refuses (such as a price selling an extra the catalog lacks, one in another
 *   currency, or two of one kind) is refused whole with `invalid_request`, dry run or not (14.3; Q15).
 *   A sold price never changes, nor the extras it sells: a catalog that changes one in place is
 *   refused whole with `invalid_request` (BL-5). `retired` archives a price (`retire`); renaming a
 *   plan updates its product.
 * - `ensureCustomer`: one customer per organization. `checkout`: a page for a plan price on the
 *   account's customer (call `ensureCustomer` first), or `changed` when the account holds a live
 *   subscription here, moved to the price at once. Retired or other prices are refused.
 * - `changePlan` and `cancel`: now, or at `cycle_end`: the end of the subscription's own period, a
 *   month or a year as its price's interval says, never the account's monthly allowance cycle (14.5,
 *   BL-6; Q15). Cancelling twice succeeds.
 * - `parseWebhook`: refuses every webhook for an empty secret, before checking anything (Q2); checks
 *   the signature, then refuses one signed more than INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before or
 *   after the clock's now (12).
 * - `reportUsage`: idempotent by line key. As it happens: a meter event per new line. At the cycle's
 *   close: one charge per kind for the new lines. Lines must be the account's, of one cycle, in its
 *   currency.
 * - An unknown subscription or customer is `not_found`; one of another organization is
 *   `invalid_request`. Events echo the organization of the checkout.
 *
 * Test controls: the driver's `completeCheckout`, `takeWebhooks`, `subscription`, `usage`, `renew`,
 * `failNext` and `now`; `signWebhook`, `price` and `checkCount`.
 */
export class FakeBillingProvider implements BillingProvider, BillingProviderDriver {
  readonly id: BillingProviderId;
  readonly usageTiming: 'as_it_happens' | 'cycle_close';
  readonly #now: () => Date;
  readonly #products = new Map<string, { providerId: string; name: string }>();
  readonly #prices = new Map<string, PriceRecord>();
  readonly #meters = new Map<RatedLineKind, string>();
  readonly #customers = new Map<string, CustomerRecord>();
  readonly #checkouts = new Map<string, CheckoutRecord>();
  readonly #subscriptions = new Map<string, SubscriptionRecord>();
  readonly #usage = new Map<string, UsageRecord[]>();
  readonly #outbox: BillingEvent[] = [];
  readonly #failures: Array<{ kind: VendorFailureKind; method: BillingMethod | undefined; left: number }> = [];
  readonly #counters = new Map<string, number>();
  #checks = 0;

  constructor(options: FakeBillingProviderOptions = {}) {
    this.id = options.id ?? 'polar';
    this.usageTiming = options.usageTiming ?? (this.id === 'paddle' ? 'cycle_close' : 'as_it_happens');
    this.#now = options.now ?? (() => new Date(FAKE_BILLING_EPOCH_MS));
  }

  // BillingProvider ----------------------------------------------------------------------------------

  async syncCatalog(input: Catalog, options: { dryRun: boolean }): Promise<CatalogDiff> {
    this.#throwIfFailing('syncCatalog');
    const parsed = CatalogSchema.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'catalog'}: ${issue.message}`);
      throw this.#error('invalid_request', `the catalog is refused whole (14.3): ${issues.join('; ')}`);
    }
    const catalog = parsed.data;
    const wanted = pricesOf(catalog);
    for (const price of wanted) {
      const held = this.#prices.get(versionKey(price.key, price.version));
      if (held !== undefined && held.terms !== price.terms) {
        throw this.#error(
          'invalid_request',
          `${price.key}@${price.version} is sold as ${held.terms}: a sold price never changes, add a version (BL-5)`,
        );
      }
    }
    const apply = !options.dryRun;
    const changes: CatalogDiff['changes'] = [];
    for (const plan of catalog.plans) {
      const product = this.#products.get(plan.key);
      if (product === undefined) {
        const providerId = apply ? this.#nextId('prod') : null;
        if (providerId !== null) this.#products.set(plan.key, { providerId, name: plan.name });
        changes.push(change('create', 'product', plan.key, null, providerId, `a product for the plan ${plan.name}`));
      } else if (product.name !== plan.name) {
        if (apply) product.name = plan.name;
        changes.push(change('update', 'product', plan.key, null, product.providerId, `renamed to ${plan.name}`));
      } else {
        changes.push(change('none', 'product', plan.key, null, product.providerId, 'unchanged'));
      }
    }
    for (const price of wanted) changes.push(this.#syncPrice(price, apply));
    if (this.usageTiming === 'as_it_happens') {
      for (const kind of Object.keys(METERED_KINDS) as RatedLineKind[]) {
        const meter = this.#meters.get(kind);
        if (meter !== undefined) {
          changes.push(change('none', 'meter', kind, null, meter, 'unchanged'));
          continue;
        }
        const providerId = apply ? this.#nextId('meter') : null;
        if (providerId !== null) this.#meters.set(kind, providerId);
        changes.push(change('create', 'meter', kind, null, providerId, `a meter for ${kind}`));
      }
    }
    return { provider: this.id, dryRun: options.dryRun, changes };
  }

  async ensureCustomer(account: BillingAccount, contact: { email: string; name: string }): Promise<string> {
    this.#throwIfFailing('ensureCustomer');
    const known = this.#customerOf(account);
    if (known !== undefined) return known.id;
    const id = this.#nextId('cus');
    this.#customers.set(id, { id, orgId: account.orgId, email: contact.email, name: contact.name });
    return id;
  }

  async checkout(input: {
    account: BillingAccount;
    priceId: string;
    discountCode?: string;
    returnUrl: string;
  }): Promise<{ url: string } | { changed: true }> {
    this.#throwIfFailing('checkout');
    const price = this.#sellable(input.priceId);
    if (!isUrl(input.returnUrl)) throw this.#error('invalid_request', `${input.returnUrl} is not a URL`);
    const held = this.#subscriptionOf(input.account);
    if (held !== undefined && held.status !== 'canceled') {
      this.#movePrice(held, price.providerId);
      return { changed: true };
    }
    const customer = this.#customerOf(input.account);
    if (customer === undefined)
      throw this.#error('invalid_request', 'the account has no customer here: ensureCustomer first');
    const id = this.#nextId('co');
    this.#checkouts.set(id, {
      id,
      orgId: input.account.orgId,
      customerId: customer.id,
      priceId: price.providerId,
      discountCode: input.discountCode ?? null,
      completed: false,
    });
    return { url: `${FAKE_BILLING_ORIGIN}/${this.id}/checkout/${id}` };
  }

  async changePlan(account: BillingAccount, priceId: string, when: 'now' | 'cycle_end'): Promise<void> {
    this.#throwIfFailing('changePlan');
    const subscription = this.#heldSubscription(account);
    if (subscription.status === 'canceled') throw this.#error('invalid_request', `${subscription.id} has ended`);
    const price = this.#sellable(priceId);
    if (when === 'now') this.#movePrice(subscription, price.providerId);
    else this.#schedule(subscription, price.providerId === subscription.priceId ? null : price.providerId);
  }

  async cancel(account: BillingAccount, when: 'now' | 'cycle_end'): Promise<void> {
    this.#throwIfFailing('cancel');
    const subscription = this.#heldSubscription(account);
    if (subscription.status === 'canceled') return;
    if (when === 'now') {
      subscription.status = 'canceled';
      subscription.cancelAtPeriodEnd = false;
      this.#schedule(subscription, null);
      this.#emit({ ...this.#base(subscription), type: 'subscription.canceled', endsAt: this.#now() });
      return;
    }
    if (subscription.cancelAtPeriodEnd) return;
    subscription.cancelAtPeriodEnd = true;
    // The end of the provider's own period, a year away on a yearly plan; never account.cycleEnd (Q15).
    this.#emit({
      ...this.#base(subscription),
      type: 'subscription.canceled',
      endsAt: new Date(subscription.periodEnd),
    });
  }

  async reportUsage(account: BillingAccount, lines: RatedLine[]): Promise<ReportedLine[]> {
    this.#throwIfFailing('reportUsage');
    if (lines.length === 0) return [];
    const subscription = this.#heldSubscription(account);
    const cycle = lines[0]?.cycle;
    for (const line of lines) {
      if (line.orgId !== account.orgId) throw this.#error('invalid_request', `${line.key} is not ${account.orgId}'s`);
      if (line.cycle !== cycle) throw this.#error('invalid_request', 'one report holds one cycle (14.4)');
      if (line.amount.currency !== account.currency || line.unitPrice.currency !== account.currency) {
        throw this.#error('invalid_request', `${line.key} is not in ${account.currency}`);
      }
    }
    const held = this.#usage.get(subscription.id) ?? [];
    this.#usage.set(subscription.id, held);
    const refs = new Map<string, string>();
    for (const entry of held) for (const key of entry.lineKeys) refs.set(key, entry.providerRef);
    const fresh: RatedLine[] = [];
    for (const line of lines) {
      if (!refs.has(line.key) && !fresh.some((other) => other.key === line.key)) fresh.push(line);
    }
    const groups =
      this.usageTiming === 'as_it_happens'
        ? fresh.map((line) => [line])
        : [...new Set(fresh.map((line) => line.kind))].map((kind) => fresh.filter((line) => line.kind === kind));
    for (const group of groups) {
      const first = group[0];
      if (first === undefined) continue;
      const providerRef = this.#nextId(this.usageTiming === 'as_it_happens' ? 'mev' : 'chg');
      held.push({
        kind: first.kind,
        quantity: group.reduce((sum, line) => sum + line.quantity, 0),
        amount: {
          amountMinor: group.reduce((sum, line) => sum + line.amount.amountMinor, 0),
          currency: account.currency,
        },
        lineKeys: group.map((line) => line.key),
        providerRef,
      });
      for (const line of group) refs.set(line.key, providerRef);
    }
    return lines.map((line) => ({ key: line.key, providerRef: refs.get(line.key) ?? null }));
  }

  async portalUrl(account: BillingAccount): Promise<string> {
    this.#throwIfFailing('portalUrl');
    const customer = this.#customerOf(account);
    if (customer === undefined) throw this.#error('not_found', `no customer here for ${account.orgId}`);
    return `${FAKE_BILLING_ORIGIN}/${this.id}/portal/${customer.id}?session=${this.#nextId('portal')}`;
  }

  async parseWebhook(req: Request, secret: string): Promise<BillingEvent[]> {
    // Never a check with an empty key: a forger can sign with it too (Q2).
    if (secret.length === 0) throw new Error('parseWebhook needs the webhook signing secret (14.9; Q2)');
    const body = new Uint8Array(await req.arrayBuffer());
    const signature = signatureOf(req.headers.get(FAKE_BILLING_SIGNATURE_HEADER));
    if (signature === null || !(await macMatches(secret, signedPayload(signature.t, body), signature.mac))) {
      throw new Error('the webhook signature does not match (14.9)');
    }
    const skewMs = Math.abs(this.#now().getTime() - signature.t * SECOND_MS);
    if (skewMs > INBOUND_WEBHOOKS.REPLAY_WINDOW_MS) {
      throw new Error(`the webhook was signed ${skewMs} ms from now, outside the replay window (12)`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      throw new Error('the webhook body is not JSON');
    }
    const events: BillingEvent[] = [];
    for (const raw of WebhookBodySchema.parse(parsed).events) {
      if (!Object.hasOwn(KNOWN_EVENT_TYPES, raw.type)) continue;
      const event = BillingEventSchema.parse(raw);
      if (event.provider !== this.id) throw new Error(`a webhook from ${event.provider} reached ${this.id}`);
      events.push(event);
    }
    return events;
  }

  async check(): Promise<void> {
    this.#checks += 1;
    this.#throwIfFailing('check');
  }

  // Test controls -------------------------------------------------------------------------------------

  /**
   * Test control: the customer pays on the checkout page behind `url` (14.2). The subscription starts
   * now for one period of the price's interval, and the provider sends `checkout.completed`,
   * `subscription.active` and `invoice.paid`. A checkout completes once.
   */
  completeCheckout(url: string): { providerCustomerId: string; providerSubscriptionId: string } {
    const id = /\/checkout\/([^/?#]+)$/.exec(new URL(url).pathname)?.[1];
    const checkout = id === undefined ? undefined : this.#checkouts.get(id);
    if (checkout === undefined) throw new Error(`no checkout at ${url}`);
    if (checkout.completed) throw new Error(`the checkout at ${url} was completed already`);
    checkout.completed = true;
    const price = this.#priceById(checkout.priceId);
    const start = this.#now();
    const subscription: SubscriptionRecord = {
      id: this.#nextId('sub'),
      orgId: checkout.orgId,
      customerId: checkout.customerId,
      priceId: checkout.priceId,
      scheduledPriceId: null,
      scheduledAt: null,
      status: 'active',
      cancelAtPeriodEnd: false,
      periodStart: start,
      periodEnd: addInterval(start, price?.interval ?? 'month'),
    };
    this.#subscriptions.set(subscription.id, subscription);
    this.#emit({ ...this.#base(subscription), type: 'checkout.completed', priceId: subscription.priceId });
    this.#emit({
      ...this.#base(subscription),
      ...this.#period(subscription),
      type: 'subscription.active',
      priceId: subscription.priceId,
    });
    this.#invoice(subscription, true);
    return { providerCustomerId: subscription.customerId, providerSubscriptionId: subscription.id };
  }

  /**
   * Test control: the webhooks sent since the last call, oldest first, one event each, signed with
   * `secret` at the clock's now, or `offsetMs` after it (before it when negative). An empty `secret`
   * signs with the empty key, as a forger could (parseWebhook refuses them all; Q2).
   */
  takeWebhooks(secret: string, offsetMs = 0): Promise<Request[]> {
    const signedAt = new Date(this.#now().getTime() + offsetMs);
    return Promise.all(this.#outbox.splice(0).map((event) => this.signWebhook([event], secret, signedAt)));
  }

  /**
   * Test control: a webhook request carrying these events, signed with `secret` as the fake signs (see
   * the header), at `signedAt` (default: the clock's now), in whole seconds rounded down. An empty
   * `secret` signs with the empty key, as a forger could.
   */
  async signWebhook(events: readonly BillingEvent[], secret: string, signedAt: Date = this.#now()): Promise<Request> {
    const body = utf8.encode(JSON.stringify({ events }));
    const t = Math.floor(signedAt.getTime() / SECOND_MS);
    const mac = await hmacHex(secret, signedPayload(t, body));
    return new Request(`https://voice.invalid/hooks/billing/${this.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FAKE_BILLING_SIGNATURE_HEADER]: `t=${t},v1=${mac}` },
      body,
    });
  }

  /** Test control (the driver's `clock` feature): the clock's now, which parseWebhook checks signatures against (12). */
  now(): Date {
    return this.#now();
  }

  /** Test control: the subscription as the provider holds it, or null. */
  subscription(providerSubscriptionId: string): BillingProviderSubscriptionView | null {
    const held = this.#subscriptions.get(providerSubscriptionId);
    if (held === undefined) return null;
    return {
      providerSubscriptionId: held.id,
      providerCustomerId: held.customerId,
      priceId: held.priceId,
      periodStart: new Date(held.periodStart),
      periodEnd: new Date(held.periodEnd),
      scheduledPriceId: held.scheduledPriceId,
      scheduledAt: held.scheduledAt === null ? null : new Date(held.scheduledAt),
      status: held.status,
      cancelAtPeriodEnd: held.cancelAtPeriodEnd,
    };
  }

  /** Test control: the meter events or charges the provider holds for the subscription, oldest first. */
  usage(providerSubscriptionId: string): BillingProviderUsageView[] {
    return (this.#usage.get(providerSubscriptionId) ?? []).map((entry) => ({
      ...entry,
      amount: { ...entry.amount },
      lineKeys: [...entry.lineKeys],
    }));
  }

  /**
   * Test control: the subscription's period ends (14.5). A cancellation at the period's end takes
   * effect; otherwise a scheduled price takes effect, the next period starts where this one ended, for
   * the interval of the price it now bills, and the provider sends `subscription.updated` and
   * `invoice.paid`, or, when `paid` is false, `invoice.failed` and `subscription.past_due`.
   */
  renew(providerSubscriptionId: string, options: { paid?: boolean } = {}): void {
    const subscription = this.#subscriptions.get(providerSubscriptionId);
    if (subscription === undefined) throw new Error(`no subscription ${providerSubscriptionId}`);
    if (subscription.status === 'canceled') throw new Error(`${providerSubscriptionId} has ended`);
    if (subscription.cancelAtPeriodEnd) {
      subscription.status = 'canceled';
      this.#schedule(subscription, null);
      return;
    }
    if (subscription.scheduledPriceId !== null) subscription.priceId = subscription.scheduledPriceId;
    this.#schedule(subscription, null);
    subscription.periodStart = subscription.periodEnd;
    subscription.periodEnd = addInterval(
      subscription.periodStart,
      this.#priceById(subscription.priceId)?.interval ?? 'month',
    );
    const paid = options.paid ?? true;
    subscription.status = paid ? 'active' : 'past_due';
    if (paid) {
      this.#emit({
        ...this.#base(subscription),
        ...this.#period(subscription),
        type: 'subscription.updated',
        priceId: subscription.priceId,
      });
    }
    this.#invoice(subscription, paid);
    if (!paid) this.#emit({ ...this.#base(subscription), type: 'subscription.past_due' });
  }

  /**
   * Test control: the next `times` calls (default 1; of `method` only, when given) fail with a
   * VendorError of `kind` naming this adapter (7.3). `parseWebhook` calls no provider and never fails so.
   */
  failNext(kind: VendorFailureKind = 'unavailable', options: { method?: BillingMethod; times?: number } = {}): void {
    this.#failures.push({ kind, method: options.method, left: options.times ?? 1 });
  }

  /** Test control: the price version as the provider holds it, or null. */
  price(key: string, version: number): FakeBillingPrice | null {
    const held = this.#prices.get(versionKey(key, version));
    if (held === undefined) return null;
    const { terms: _terms, ...price } = held;
    return { ...price };
  }

  /** Test control: how many times `check` was called. */
  get checkCount(): number {
    return this.#checks;
  }

  // Internals -----------------------------------------------------------------------------------------

  #syncPrice(price: WantedPrice, apply: boolean): CatalogDiff['changes'][number] {
    const held = this.#prices.get(versionKey(price.key, price.version));
    if (held === undefined) {
      if (!apply)
        return change('create', 'price', price.key, price.version, null, `${price.amountMinor} ${price.currency}`);
      const providerId = this.#nextId('price');
      const productId = price.planKey === null ? null : (this.#products.get(price.planKey)?.providerId ?? null);
      this.#prices.set(versionKey(price.key, price.version), {
        providerId,
        key: price.key,
        version: price.version,
        kind: price.planKey === null ? 'extra' : 'plan',
        productId,
        interval: price.interval,
        currency: price.currency,
        amountMinor: price.amountMinor,
        retired: price.retired,
        terms: price.terms,
      });
      return change('create', 'price', price.key, price.version, providerId, `${price.amountMinor} ${price.currency}`);
    }
    if (held.retired !== price.retired) {
      if (apply) held.retired = price.retired;
      return price.retired
        ? change('retire', 'price', price.key, price.version, held.providerId, 'archived; subscribers keep it')
        : change('update', 'price', price.key, price.version, held.providerId, 'offered again');
    }
    return change('none', 'price', price.key, price.version, held.providerId, 'unchanged');
  }

  #priceById(providerId: string): PriceRecord | undefined {
    for (const price of this.#prices.values()) if (price.providerId === providerId) return price;
    return undefined;
  }

  /** A plan price new subscriptions may take: known, not retired (14.3). */
  #sellable(priceId: string): PriceRecord {
    const price = this.#priceById(priceId);
    if (price === undefined) throw this.#error('not_found', `no price ${priceId}`);
    if (price.kind !== 'plan') throw this.#error('invalid_request', `${priceId} is not a plan's price`);
    if (price.retired) throw this.#error('invalid_request', `${priceId} is retired (14.3)`);
    return price;
  }

  #customerOf(account: BillingAccount): CustomerRecord | undefined {
    const named = account.providerCustomerId === null ? undefined : this.#customers.get(account.providerCustomerId);
    if (named !== undefined) {
      if (named.orgId !== account.orgId) throw this.#error('invalid_request', `${named.id} is another organization's`);
      return named;
    }
    for (const customer of this.#customers.values()) if (customer.orgId === account.orgId) return customer;
    return undefined;
  }

  /** The account's subscription when this provider holds it; undefined when it doesn't (another provider's). */
  #subscriptionOf(account: BillingAccount): SubscriptionRecord | undefined {
    if (account.providerSubscriptionId === null) return undefined;
    const held = this.#subscriptions.get(account.providerSubscriptionId);
    if (held !== undefined && held.orgId !== account.orgId) {
      throw this.#error('invalid_request', `${held.id} is another organization's`);
    }
    return held;
  }

  #heldSubscription(account: BillingAccount): SubscriptionRecord {
    const held = this.#subscriptionOf(account);
    if (held === undefined)
      throw this.#error('not_found', `no subscription ${account.providerSubscriptionId ?? '(none)'} here`);
    return held;
  }

  /**
   * Schedules `priceId` for the end of the subscription's own period (`cycle_end`: a month or a year,
   * never the account's allowance cycle; 14.5, BL-6; Q15), or clears what was scheduled when null.
   */
  #schedule(subscription: SubscriptionRecord, priceId: string | null): void {
    subscription.scheduledPriceId = priceId;
    subscription.scheduledAt = priceId === null ? null : new Date(subscription.periodEnd);
  }

  /**
   * Moves the subscription to the price now. The latest choice holds: a scheduled change is dropped
   * and a cancellation set for the period's end is withdrawn, which `subscription.updated` alone tells
   * (BillingProvider.changePlan; QUESTIONS.md Q76, Q203).
   */
  #movePrice(subscription: SubscriptionRecord, priceId: string): void {
    subscription.priceId = priceId;
    this.#schedule(subscription, null);
    subscription.cancelAtPeriodEnd = false;
    this.#emit({ ...this.#base(subscription), ...this.#period(subscription), type: 'subscription.updated', priceId });
  }

  #invoice(subscription: SubscriptionRecord, paid: boolean): void {
    const price = this.#priceById(subscription.priceId);
    const amount: Money = { amountMinor: price?.amountMinor ?? 0, currency: price?.currency ?? 'CAD' };
    const invoiceId = this.#nextId('inv');
    if (paid) {
      this.#emit({
        ...this.#base(subscription),
        ...this.#period(subscription),
        type: 'invoice.paid',
        invoiceId,
        amount,
        tax: { amountMinor: 0, currency: amount.currency },
        url: `${FAKE_BILLING_ORIGIN}/${this.id}/invoices/${invoiceId}`,
      });
    } else {
      this.#emit({
        ...this.#base(subscription),
        ...this.#period(subscription),
        type: 'invoice.failed',
        invoiceId,
        amount,
      });
    }
  }

  #base(subscription: SubscriptionRecord) {
    return {
      provider: this.id,
      providerEventId: this.#nextId('evt'),
      occurredAt: this.#now(),
      orgId: subscription.orgId,
      providerCustomerId: subscription.customerId,
      providerSubscriptionId: subscription.id,
    };
  }

  #period(subscription: SubscriptionRecord): { periodStart: Date; periodEnd: Date } {
    return { periodStart: new Date(subscription.periodStart), periodEnd: new Date(subscription.periodEnd) };
  }

  #emit(event: BillingEvent): void {
    this.#outbox.push(BillingEventSchema.parse(event));
  }

  #nextId(kind: string): string {
    const n = (this.#counters.get(kind) ?? 0) + 1;
    this.#counters.set(kind, n);
    return `${this.id}_${kind}_${n}`;
  }

  #throwIfFailing(method: BillingMethod): void {
    const rule = this.#failures.find((r) => r.left > 0 && (r.method === undefined || r.method === method));
    if (rule === undefined) return;
    rule.left -= 1;
    throw this.#error(rule.kind, `injected ${rule.kind} failure in ${method}`);
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: this.id, message });
  }
}

/** A catalog price version, as the provider compares it with what it holds. */
interface WantedPrice {
  key: string;
  version: number;
  /** The plan it belongs to; null for the other prices (14.3). */
  planKey: string | null;
  interval: BillingInterval | null;
  currency: string;
  amountMinor: number;
  retired: boolean;
  terms: string;
}

function pricesOf(catalog: Catalog): WantedPrice[] {
  const prices: WantedPrice[] = [];
  for (const plan of catalog.plans) {
    for (const price of plan.prices) {
      const overage =
        price.overage === null
          ? null
          : [price.overage.per_minute, price.overage.per_text_segment, price.overage.per_transfer].map(
              (money) => `${money.amount_minor} ${money.currency}`,
            );
      prices.push({
        key: price.key,
        version: price.version,
        planKey: plan.key,
        interval: price.interval,
        currency: price.currency,
        amountMinor: price.amount_minor,
        retired: price.retired,
        // The extras it sells are part of what is sold, in any order (BL-5; Q15).
        terms: JSON.stringify({
          plan: plan.key,
          interval: price.interval,
          amount: `${price.amount_minor} ${price.currency}`,
          overage,
          extras: price.extras.map((ref) => versionKey(ref.key, ref.version)).sort(),
        }),
      });
    }
  }
  for (const extra of catalog.extras) {
    prices.push({
      key: extra.key,
      version: extra.version,
      planKey: null,
      interval: null,
      currency: extra.currency,
      amountMinor: extra.amount_minor,
      retired: extra.retired,
      terms: JSON.stringify({ extra: extra.kind, amount: `${extra.amount_minor} ${extra.currency}` }),
    });
  }
  return prices;
}

function change(
  action: CatalogDiff['changes'][number]['action'],
  kind: CatalogDiff['changes'][number]['kind'],
  key: string,
  version: number | null,
  providerId: string | null,
  detail: string,
): CatalogDiff['changes'][number] {
  return { action, kind, key, version, providerId, detail };
}

function versionKey(key: string, version: number): string {
  return `${key}@${version}`;
}

function isUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** One month or year later on the calendar, in UTC, kept within a shorter month (Jan 31 → Feb 28). */
function addInterval(from: Date, interval: BillingInterval): Date {
  const months = interval === 'year' ? 12 : 1;
  const target = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  target.setUTCHours(from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds());
  return target;
}

/**
 * The HMAC key for a secret. An empty secret is keyed as one zero byte, which HMAC pads to the same
 * block as no key at all (RFC 2104), because WebCrypto refuses an empty key: the signature is the one
 * a forger computes with the empty key, as fakes/voice-engine.ts signs. Verification never uses an
 * empty secret: parseWebhook refuses one first (Q2).
 */
function hmacKey(secret: string, usage: 'sign' | 'verify') {
  const bytes = secret.length === 0 ? new Uint8Array(1) : utf8.encode(secret);
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

async function hmacHex(secret: string, payload: Uint8Array<ArrayBuffer>): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), payload));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** What the MAC covers: `<t>.` followed by the raw body, so the signing time can't be changed alone. */
function signedPayload(t: number, body: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const prefix = utf8.encode(`${t}.`);
  const payload = new Uint8Array(prefix.length + body.length);
  payload.set(prefix);
  payload.set(body, prefix.length);
  return payload;
}

/** The signing time in seconds and the MAC from FAKE_BILLING_SIGNATURE_HEADER; null when it is missing or malformed. */
function signatureOf(header: string | null): { t: number; mac: Uint8Array<ArrayBuffer> } | null {
  const match = header === null ? null : SIGNATURE_PATTERN.exec(header);
  if (match === null) return null;
  const [, t = '', hex = ''] = match;
  const mac = new Uint8Array(32);
  for (let i = 0; i < mac.length; i += 1) mac[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return { t: Number(t), mac };
}

/** Checks the MAC in constant time, through Web Crypto's verify. */
async function macMatches(
  secret: string,
  payload: Uint8Array<ArrayBuffer>,
  mac: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  return crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), mac, payload);
}
