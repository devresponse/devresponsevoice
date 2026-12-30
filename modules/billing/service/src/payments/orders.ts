// What somebody asked to buy (billing.orders), and the provider's page they pay it on
// (docs/design/billing-design.md, section 5, "Checkout"). An order is written before the provider hears
// of it, and names the sale there, so a request that is repeated or an answer that is lost never sells
// twice. Coming back from the page changes nothing: settle.ts does, once the provider says it is paid.

import { ApiProblem } from '@devresponse/voice-api-kit';
import {
  BILLING_PAYMENTS,
  BILLING_RATE_LIMITS,
  type CardPageRequest,
  type CheckoutPage,
  DomainError,
  type OrgId,
  type OrgTransaction,
  type ProviderPage,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Kysely, Selectable } from 'kysely';
import { ensureCatalog } from '../catalog/apply.ts';
import type { PackTerms, PriceTerms } from '../catalog/catalog.ts';
import { countAttempt, holdCode, holdForOrder, letGo, selectRedemption } from '../promos/codes.ts';
import { covers, lessDiscount, type PromoTerms, type RedemptionRow, saleDiscount } from '../promos/terms.ts';
import type { LimitsSnapshot } from '../service.ts';
import { type BillingDatabase, type BillingTransaction, type ChangeOf, scoped } from '../tables.ts';
import { BUSINESS_LEFT, trialState } from '../trials.ts';
import { savedCustomer } from './customers.ts';
import {
  askProvider,
  type OpenProvider,
  type PaymentDeps,
  reachableProvider,
  sellingProvider,
  withQuery,
} from './deps.ts';
import { linesAmount, soldPack, subscriptionLines } from './items.ts';
import { lookAt } from './settle.ts';
import { endSubscription, liveSubscription, type SubscriptionRow } from './subscriptions.ts';
import { checkRegion, salesTax, takeRegion } from './tax.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A page with less than this left is closed for a new one, so nobody is sent to one that ends under them. */
const REUSE_MARGIN_MS = HOUR_MS;

export type OrderRow = Selectable<BillingDatabase['billing.orders']>;
export type OrderKind = 'plan' | 'upgrade' | 'pack' | 'top_up' | 'extra_number' | 'renewal' | 'move';
export type OrderStatus = 'open' | 'review' | 'paid' | 'failed' | 'expired' | 'canceled';

/** The kinds a person pays, or enters the card for, on a page; the others charge the card on file. */
export const PAGE_KINDS: readonly OrderKind[] = ['plan', 'pack', 'move'];
export const isOnPage = (order: Pick<OrderRow, 'kind'>): boolean => PAGE_KINDS.includes(order.kind as OrderKind);

export function orderView(row: OrderRow) {
  return {
    id: row.id,
    kind: row.kind as OrderKind,
    item: row.item_id,
    status: row.status as OrderStatus,
    amount: { amount_minor: Number(row.amount_minor), currency: row.currency },
    created_at: row.created_at.toISOString(),
    completed_at: row.completed_at?.toISOString() ?? null,
  };
}

export function selectOrder(db: BillingTransaction, orgId: OrgId, id: string): Promise<OrderRow | undefined> {
  return db
    .selectFrom('billing.orders')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('id', '=', id)
    .executeTakeFirst();
}

export function changeOrder(
  db: BillingTransaction,
  row: Pick<OrderRow, 'org_id' | 'id'>,
  set: ChangeOf<'billing.orders'>,
): Promise<unknown> {
  return db.updateTable('billing.orders').set(set).where('org_id', '=', row.org_id).where('id', '=', row.id).execute();
}

export async function insertOrder(
  db: BillingTransaction,
  order: {
    orgId: OrgId;
    kind: OrderKind;
    itemId: string;
    amount: { amountMinor: number; currency: string };
    by: string | null;
    provider: OpenProvider;
    now: Date;
    returnUrl?: string;
    expiresAt?: Date;
    subscriptionId?: string;
    fromPriceId?: string;
    quantity?: number;
    thenPriceId?: string | null;
    promoRedemptionId?: string | null;
    /** What a renewal pays for. */
    period?: { start: Date; end: Date };
  },
): Promise<OrderRow> {
  return db
    .insertInto('billing.orders')
    .values({
      id: newPrefixedId('order', order.now.getTime()),
      org_id: order.orgId,
      kind: order.kind,
      item_id: order.itemId,
      quantity: order.quantity ?? 1,
      currency: order.amount.currency,
      amount_minor: order.amount.amountMinor,
      subscription_id: order.subscriptionId ?? null,
      from_price_id: order.fromPriceId ?? null,
      then_price_id: order.thenPriceId ?? null,
      promo_redemption_id: order.promoRedemptionId ?? null,
      period_start: order.period?.start ?? null,
      period_end: order.period?.end ?? null,
      status: 'open',
      requested_by: order.by,
      provider: order.provider.id,
      mode: order.provider.mode,
      return_url: order.returnUrl ?? null,
      expires_at: order.expiresAt ?? null,
      next_look_at: new Date(order.now.getTime() + 60_000),
      created_at: order.now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

// What may be bought ---------------------------------------------------------------------------------

type Item = { kind: 'plan'; price: PriceTerms } | { kind: 'pack'; pack: PackTerms };

function itemOnSale(limits: PaymentDeps['limits'], id: string, currency: string): Item {
  const price = limits.catalog.prices.find((one) => one.id === id && one.onSale && one.currency === currency);
  if (price !== undefined && price.plan !== null) return { kind: 'plan', price };
  const pack = limits.catalog.packs.find((one) => one.id === id && one.onSale && one.currency === currency);
  if (pack !== undefined) return { kind: 'pack', pack };
  throw new DomainError('invalid_input', "This isn't on sale: pass the id of a price or a pack of /v1/billing/plans.");
}

/** Refuses what this account can't buy now. */
async function mayBuy(
  db: BillingTransaction,
  orgId: OrgId,
  { account, effect, now }: LimitsSnapshot,
  item: Item,
  subscription: SubscriptionRow | undefined,
): Promise<void> {
  if (effect.suspended) throw new DomainError('not_allowed', 'This organization is suspended.');
  if (account.state === 'managed') {
    throw new DomainError('conflict', 'This organization has terms agreed with DevResponse. Ask us to change them.');
  }
  const { heldUntil, businessLeft } = await trialState(db, orgId, account, now);
  if (businessLeft) throw new DomainError('conflict', BUSINESS_LEFT);
  if (heldUntil !== null) {
    throw new DomainError('conflict', "Buying opens when this business's claim is final.");
  }
  if (item.kind === 'plan') {
    if (subscription === undefined) return;
    throw new DomainError(
      'conflict',
      subscription.status === 'late'
        ? "The last payment of this organization's plan didn't go through. Pay it or change the card first."
        : 'This organization has a plan already. Change it instead of buying another.',
    );
  }
  if (account.state === 'past_due') {
    throw new DomainError('conflict', "The last payment of this organization's plan didn't go through. Pay it first.");
  }
  if (effect.limits !== 'plan' || account.state === 'trial') {
    throw new DomainError('conflict', 'Packs of credits go with a paid plan. Choose a plan first.');
  }
  const left = await newBuyerLeft(db, orgId, now);
  if (left !== null && item.pack.amountMinor > left) {
    throw new DomainError(
      'not_allowed',
      `In the first ${BILLING_PAYMENTS.NEW_BUYER_DAYS} days an organization can buy packs for up to $${BILLING_PAYMENTS.NEW_BUYER_PACKS_MINOR / 100}. Ask DevResponse for more.`,
    );
  }
}

/**
 * "A new buyer can spend at most CA$100 on packs in the first 30 days": a stolen card buys little. What is
 * left of it, in cents; null for an organization that has paid for longer.
 */
export async function newBuyerLeft(db: BillingTransaction, orgId: OrgId, now: Date): Promise<number | null> {
  const since = new Date(now.getTime() - BILLING_PAYMENTS.NEW_BUYER_DAYS * DAY_MS);
  const first = await db
    .selectFrom('billing.invoices')
    .select('paid_at')
    .where('org_id', '=', orgId)
    .where('status', '=', 'paid')
    .where('paid_at', '<=', since)
    .limit(1)
    .executeTakeFirst();
  if (first !== undefined) return null;
  const spent = await db
    .selectFrom('billing.orders')
    .select((eb) => eb.fn.sum<string>('amount_minor').as('sum'))
    .where('org_id', '=', orgId)
    .where('kind', 'in', ['pack', 'top_up'])
    .where('status', 'in', ['paid', 'review'])
    .where('created_at', '>', since)
    .executeTakeFirst();
  return BILLING_PAYMENTS.NEW_BUYER_PACKS_MINOR - Number(spent?.sum ?? 0);
}

/** 10 checkouts an hour for the organization, and 20 for a person across all of theirs. */
export async function atCheckoutLimit(
  db: Kysely<VoiceDatabase>,
  orgId: OrgId,
  by: string,
  now: Date,
): Promise<boolean> {
  const since = new Date(now.getTime() - HOUR_MS);
  const count = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.orders')
        .select((eb) => [
          eb.fn.countAll<string>().filterWhere('org_id', '=', orgId).as('org'),
          eb.fn.countAll<string>().filterWhere('requested_by', '=', by).as('person'),
        ])
        .where('kind', 'in', [...PAGE_KINDS])
        .where('created_at', '>', since)
        .where((eb) => eb.or([eb('org_id', '=', orgId), eb('requested_by', '=', by)]))
        .executeTakeFirstOrThrow(),
    ),
  );
  return (
    Number(count.org) >= BILLING_RATE_LIMITS.CHECKOUTS_PER_HOUR ||
    Number(count.person) >= BILLING_RATE_LIMITS.CHECKOUTS_PER_PERSON_PER_HOUR
  );
}

// The checkout ----------------------------------------------------------------------------------------

export interface CheckoutInput {
  /** The id of a price or a pack. */
  item: string;
  /** Where the person comes back to, on a site of ours. */
  returnUrl: string;
  /** The kit user who buys. */
  by: string;
  /** What the person typed for a discount. */
  promoCode?: string | undefined;
  /** Where the customer is, when we add the sales tax: ISO 3166-2, such as CA-ON. */
  region?: string | undefined;
}

/** An order and the page to pay it on. */
export interface OrderPage extends ProviderPage {
  order: OrderRow;
}

/** What comes next on the way to a page: opening this one, or closing another or ending a plan first. */
export type PageStep =
  | { do: 'open'; order: OrderRow }
  | { do: 'close'; order: OrderRow }
  | { do: 'end'; subscription: SubscriptionRow };

/** Why a code gives nothing with this purchase. */
function refusePromo(terms: PromoTerms, price: PriceTerms | undefined): void {
  if (terms.kind !== 'discount') {
    throw new DomainError('invalid_input', 'This code takes nothing off a purchase. Use it by itself.');
  }
  if (price === undefined || !covers(terms, price)) {
    throw new DomainError('invalid_input', "This code doesn't go with what you chose.");
  }
}

/**
 * The page where the person pays for the item. One page per organization is open at a time: another
 * item's is closed first, and the same item's is answered again.
 */
export async function checkout(deps: PaymentDeps, orgId: OrgId, input: CheckoutInput): Promise<OrderPage> {
  const provider = sellingProvider(deps.adapters);
  if (input.region !== undefined) checkRegion(input.region);
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  const limited = await atCheckoutLimit(deps.db, orgId, input.by, deps.now());
  let promo: RedemptionRow | null = null;
  if (input.promoCode !== undefined) {
    await countAttempt(deps.db, orgId, input.by, deps.now());
    promo = await holdCode(deps.db, orgId, {
      code: input.promoCode,
      by: input.by,
      now: deps.now(),
      refuse: (terms) => refusePromo(terms, deps.limits.catalog.price(input.item)),
    });
  }
  try {
    return await pageAfter(deps, provider, () =>
      withOrg(deps.db, orgId, (tx) => nextStep(deps, tx, provider, { ...input, limited, promo })),
    );
  } catch (error) {
    // Refused before there was an order: the code's use is free again at once.
    if (promo !== null) {
      const { id } = promo;
      await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => letGo(db, orgId, id, deps.now())));
    }
    throw error;
  }
}

/** Takes the steps until there is a page to open. */
export async function pageAfter(
  deps: PaymentDeps,
  provider: OpenProvider,
  next: () => Promise<PageStep>,
): Promise<OrderPage> {
  // Each round closes one page or ends one subscription; more than a few means somebody else is buying too.
  for (let round = 0; round < 5; round += 1) {
    const step = await next();
    if (step.do === 'open') {
      const page = await askProvider(deps.logger, () => openPage(deps, provider, step.order));
      // Paid on another page a moment ago: the next round says what that means for this request.
      if (page === null) continue;
      return page;
    }
    if (step.do === 'end') {
      const end = { reason: 'replaced' as const, refund: null, by: null };
      await askProvider(deps.logger, () => endSubscription(deps, step.subscription, end));
    } else await askProvider(deps.logger, () => closePage(deps, step.order));
  }
  throw new DomainError('conflict', 'Somebody else is buying for this organization now. Try again in a minute.');
}

async function nextStep(
  deps: PaymentDeps,
  tx: OrgTransaction,
  provider: OpenProvider,
  input: CheckoutInput & { limited: boolean; promo: RedemptionRow | null },
): Promise<PageStep> {
  const snapshot = await deps.limits.snapshot(tx, { lock: true });
  const { account, now } = snapshot;
  const { orgId } = tx;
  const { promo } = input;
  const item = itemOnSale(deps.limits, input.item, account.currency);
  return scoped(tx, async (db) => {
    const subscription = await liveSubscription(db, orgId);
    // A plan that fell to Free because nobody paid: buying a new one ends what is owed for the old.
    if (item.kind === 'plan' && subscription?.status === 'late' && account.state === 'free') {
      return { do: 'end', subscription };
    }
    await mayBuy(db, orgId, snapshot, item, subscription);
    const moved = await takeRegion(db, deps, provider, orgId, account.taxRegion, input.region);
    const page = await openedPage(db, orgId, provider, {
      ...input,
      now,
      isSame: (order) =>
        order.item_id === input.item &&
        order.promo_redemption_id === (promo?.id ?? null) &&
        // Its page has the tax of where the business was.
        !(moved && order.page_url !== null),
    });
    if (page !== null) {
      if (page.do === 'open' && promo !== null) await holdForOrder(db, promo.id, page.order);
      return page;
    }
    const lines =
      item.kind === 'pack'
        ? [{ item: soldPack(item.pack), quantity: 1 }]
        : await subscriptionLines(db, deps.limits.catalog, { priceId: item.price.id, extraNumbers: 0 });
    const order = await insertOrder(db, {
      orgId,
      kind: item.kind,
      itemId: input.item,
      amount: lessDiscount(linesAmount(lines), promo === null ? null : saleDiscount(promo, promo.id, promo.payments)),
      by: input.by,
      provider,
      now,
      returnUrl: input.returnUrl,
      expiresAt: new Date(now.getTime() + BILLING_PAYMENTS.PAGE_OPEN_MS),
      promoRedemptionId: promo?.id ?? null,
    });
    if (promo !== null) await holdForOrder(db, promo.id, order);
    return { do: 'open', order };
  });
}

/** The open page to close first or to answer again; null when a new one is needed. */
export async function openedPage(
  db: BillingTransaction,
  orgId: OrgId,
  provider: OpenProvider,
  input: { returnUrl: string; limited: boolean; now: Date; isSame: (order: OrderRow) => boolean },
): Promise<Exclude<PageStep, { do: 'end' }> | null> {
  const open = await db
    .selectFrom('billing.orders')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('status', '=', 'open')
    .where('kind', 'in', [...PAGE_KINDS])
    .orderBy('created_at')
    .execute();
  const same = open.find(
    (order) =>
      input.isSame(order) &&
      order.provider === provider.id &&
      order.mode === provider.mode &&
      order.return_url === input.returnUrl &&
      (order.expires_at?.getTime() ?? 0) > input.now.getTime() + REUSE_MARGIN_MS,
  );
  if (same === undefined && input.limited) {
    throw new ApiProblem('rate_limited', {
      detail: 'Too many checkouts in the last hour. Try again later.',
      headers: { 'retry-after': '600' },
    });
  }
  const other = open.find((order) => order !== same);
  if (other !== undefined) return { do: 'close', order: other };
  return same === undefined ? null : { do: 'open', order: same };
}

/**
 * The order's page at the provider: made now, or the one it had already. A page that is opened with a form
 * works for minutes only, so each time it is asked for again; null when the earlier one was paid.
 */
async function openPage(deps: PaymentDeps, provider: OpenProvider, order: OrderRow): Promise<OrderPage | null> {
  if (order.page_url !== null) return { order, url: order.page_url, fields: null };
  if (order.return_url === null || order.expires_at === null) throw new Error(`the order ${order.id} has no page`);
  if (order.checkout_id !== null) {
    await lookAt(deps, provider, { kind: 'checkout', id: order.checkout_id });
    const now = await withOrg(deps.db, order.org_id, (tx) =>
      scoped(tx, (db) => selectOrder(db, order.org_id, order.id)),
    );
    if (now?.status !== 'open') return null;
  }
  const ask = {
    orderId: order.id,
    orgId: order.org_id,
    customerId: await savedCustomer(deps, provider, order.org_id, order.requested_by),
    returnUrl: withQuery(order.return_url, { order: order.id }),
    cancelUrl: withQuery(order.return_url, { order: order.id, canceled: '1' }),
    expiresAt: order.expires_at,
  };
  const page = order.kind === 'move' ? await provider.cardPage(ask) : await salePage(deps, provider, order, ask);
  const changed = { checkout_id: page.checkoutId, page_url: page.fields === null ? page.url : null };
  const saved = await withOrg(deps.db, order.org_id, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('billing.orders')
        .set(changed)
        .where('org_id', '=', order.org_id)
        .where('id', '=', order.id)
        .where('status', '=', 'open')
        .returning('id')
        .executeTakeFirst(),
    ),
  );
  // Another request replaced the order while the page was made: nobody may pay on it.
  if (saved === undefined) {
    await provider.closeCheckout(page.checkoutId);
    return null;
  }
  return { order: { ...order, ...changed }, url: page.url, fields: page.fields };
}

async function salePage(
  deps: PaymentDeps,
  provider: OpenProvider,
  order: OrderRow,
  ask: CardPageRequest,
): Promise<CheckoutPage> {
  const { lines, discount } = await withOrg(deps.db, order.org_id, (tx) =>
    scoped(tx, async (db) => {
      if (order.kind === 'plan') {
        const id = order.promo_redemption_id;
        const promo = id === null ? null : await selectRedemption(db, order.org_id, id);
        return {
          lines: await subscriptionLines(db, deps.limits.catalog, { priceId: order.item_id, extraNumbers: 0 }),
          discount: promo === null ? null : saleDiscount(promo, promo.id, promo.payments),
        };
      }
      const pack = deps.limits.catalog.packs.find((one) => one.id === order.item_id);
      if (pack === undefined) throw new Error(`the catalog has no pack ${order.item_id}`);
      return { lines: [{ item: soldPack(pack), quantity: 1 }], discount: null };
    }),
  );
  const { amountMinor } = lessDiscount(linesAmount(lines), discount);
  return provider.checkout({
    ...ask,
    lines,
    discount,
    tax: await salesTax(deps, provider, order.org_id, { amountMinor, currency: order.currency }),
    keepCard: false,
  });
}

/** Closes the page of an order nobody needs any more, and looks at what became of it: it may be paid. */
async function closePage(deps: PaymentDeps, order: OrderRow): Promise<void> {
  const provider = reachableProvider(deps.adapters, order);
  if (order.checkout_id !== null) {
    await provider.closeCheckout(order.checkout_id);
    await lookAt(deps, provider, { kind: 'checkout', id: order.checkout_id });
  }
  // Closed, or never opened: nobody has seen a page whose answer was lost, so nobody can pay on it.
  await withOrg(deps.db, order.org_id, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('billing.orders')
        .set({ status: 'canceled', reason: 'replaced', next_look_at: null })
        .where('org_id', '=', order.org_id)
        .where('id', '=', order.id)
        .where('status', 'in', ['open', 'expired'])
        .execute(),
    ),
  );
}
