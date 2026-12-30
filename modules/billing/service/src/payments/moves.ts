// Moving subscribers from one payment provider to another (docs/design/billing-design.md, section 6,
// "Switching provider"). A card never moves between two providers, so each subscriber enters it again:
// - An operator says that we leave a provider (billing.provider_exits). New purchases go elsewhere by
//   then, with the failover of `payments`; that switch alone asks nobody for anything.
// - The billing managers are asked by email before their next renewal, and "change the card" opens a page
//   of the new provider's that takes a card and no money: an order of the kind `move`.
// - Once the card is there, the plan goes on by our own renewals at the new provider (renewals.ts), with
//   the same price, period, credits and discount. The old provider is told to end its subscription, and
//   told again until it has. What was paid there is refunded and disputed there.
//
// Until then the old provider goes on renewing. When it doesn't any more, the plan is late like any other
// that isn't paid: it is kept for the grace period, and comes back once the card is entered.

import {
  type AdapterLookup,
  BILLING_PAYMENTS,
  type BillingProviderId,
  DomainError,
  isVendorError,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Kysely, Selectable } from 'kysely';
import { ensureCatalog } from '../catalog/apply.ts';
import { priceTerms } from '../catalog/catalog.ts';
import { localDate } from '../months.ts';
import { addNotice } from '../notices.ts';
import { type BillingDatabase, type BillingTransaction, scoped } from '../tables.ts';
import { holdingProvider, isOpen, type OpenProvider, type PaymentDeps, sellingProvider } from './deps.ts';
import { priceName } from './items.ts';
import {
  atCheckoutLimit,
  insertOrder,
  type OrderPage,
  type OrderRow,
  openedPage,
  type PageStep,
  pageAfter,
} from './orders.ts';
import { lookAt, renewalFailed } from './settle.ts';
import { changeSubscription, liveSubscription, nextTerms, type SubscriptionRow } from './subscriptions.ts';
import { takeRegion } from './tax.ts';

const DAY_MS = 86_400_000;

type Held = { provider: string; mode: string };
export type ExitRow = Selectable<BillingDatabase['billing.provider_exits']>;

// Leaving a provider -------------------------------------------------------------------------------------

/** The provider's open exit, when we are leaving it. */
export function openExit(db: BillingTransaction, held: Held): Promise<ExitRow | undefined> {
  return db
    .selectFrom('billing.provider_exits')
    .selectAll()
    .where('provider', '=', held.provider)
    .where('mode', '=', held.mode)
    .where('ended_at', 'is', null)
    .executeTakeFirst();
}

/**
 * The exit that asks this subscriber for a card at the provider that sells now; null when nothing is
 * asked: it isn't at a provider we leave, it was canceled, or nothing sells elsewhere.
 */
export async function askedToMove(
  db: BillingTransaction,
  adapters: AdapterLookup,
  row: SubscriptionRow,
): Promise<ExitRow | null> {
  if (row.status === 'ended' || row.cancel_at_end) return null;
  const selling = adapters.adapterFor('payments');
  if (!isOpen(selling) || (selling.id === row.provider && selling.mode === row.mode)) return null;
  return (await openExit(db, row)) ?? null;
}

/** An operator says that we leave the provider. Saying it again changes nothing. */
export async function leaveProvider(
  deps: PaymentDeps,
  input: { provider: BillingProviderId; reason: string; by: string },
): Promise<void> {
  const selling = sellingProvider(deps.adapters);
  if (selling.id === input.provider) {
    throw new DomainError('conflict', 'New purchases still go to this provider. Switch them to another one first.');
  }
  const now = deps.now();
  // One whose keys are gone already had the same mode as the one that sells now.
  const mode = deps.adapters.adapter('payments', input.provider)?.mode ?? selling.mode;
  await withPlatform(deps.db, (tx) =>
    scoped(tx, (db) =>
      db
        .insertInto('billing.provider_exits')
        .values({
          id: newPrefixedId('pexit', now.getTime()),
          provider: input.provider,
          mode,
          reason: input.reason,
          started_by: input.by,
          started_at: now,
        })
        .onConflict((oc) => oc.columns(['provider', 'mode']).where('ended_at', 'is', null).doNothing())
        .execute(),
    ),
  );
}

/** We stay after all, or everybody has moved: nobody is asked any more. Who has moved stays where they are. */
export async function stayAtProvider(
  deps: PaymentDeps,
  input: { provider: BillingProviderId; by: string },
): Promise<void> {
  await withPlatform(deps.db, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('billing.provider_exits')
        .set({ ended_at: deps.now(), ended_by: input.by })
        .where('provider', '=', input.provider)
        .where('ended_at', 'is', null)
        .execute(),
    ),
  );
}

/** How many plans each provider holds, and which providers we are leaving (as the platform). */
export async function providersHold(db: Kysely<VoiceDatabase>) {
  const { plans, exits } = await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => ({
      plans: await trx
        .selectFrom('billing.subscriptions')
        .select((eb) => ['provider', eb.fn.countAll<string>().as('count')])
        .where('status', '<>', 'ended')
        .groupBy('provider')
        .execute(),
      exits: await trx.selectFrom('billing.provider_exits').selectAll().where('ended_at', 'is', null).execute(),
    })),
  );
  return (id: string) => {
    const exit = exits.find((one) => one.provider === id);
    return {
      plans: Number(plans.find((one) => one.provider === id)?.count ?? 0),
      leaving:
        exit === undefined ? null : { since: exit.started_at.toISOString(), by: exit.started_by, reason: exit.reason },
    };
  };
}

/** The first or the last time a subscriber is asked for the card; null while its renewal is far off, or past. */
export function cardNotice(exit: Pick<ExitRow, 'id'>, periodEnd: Date, now: Date): { key: string } | null {
  const left = periodEnd.getTime() - now.getTime();
  const { FIRST, LAST } = BILLING_PAYMENTS.CARD_ASK_DAYS;
  if (left <= 0 || left > FIRST * DAY_MS) return null;
  const seconds = Math.floor(periodEnd.getTime() / 1_000);
  return { key: `move:${exit.id}:${seconds}:${left <= LAST * DAY_MS ? LAST : FIRST}` };
}

/**
 * Asks by email for the card at the new provider, before the renewal. A renewal that is a day overdue with
 * no word of it says that the provider we leave has stopped: the plan is late then.
 */
export function askForCard(deps: PaymentDeps, found: SubscriptionRow): Promise<'reminded' | 'late' | 'nothing'> {
  const orgId = found.org_id;
  if (found.status !== 'active' || found.paused_at !== null) return Promise.resolve('nothing');
  return withOrg(deps.db, orgId, async (tx) => {
    const before = await deps.limits.snapshot(tx, { lock: true });
    const { now, timeZone } = before;
    const { row, exit } = await scoped(tx, async (db) => {
      const row = await liveSubscription(db, orgId);
      return { row, exit: row === undefined ? null : await askedToMove(db, deps.adapters, row) };
    });
    if (row === undefined || exit === null || row.status !== 'active') return 'nothing';
    if (row.period_end.getTime() + BILLING_PAYMENTS.RENEWAL_STOPPED_MS <= now.getTime()) {
      await renewalFailed(deps, tx, before, row);
      return 'late';
    }
    const notice = cardNotice(exit, row.period_end, now);
    if (notice === null) return 'nothing';
    const isNew = await scoped(tx, async (db) => {
      const price = await priceTerms(db, deps.limits.catalog, nextTerms(row).priceId);
      const data = {
        plan: await priceName(db, deps.limits.catalog, price),
        renews_on: localDate(row.period_end, timeZone),
      };
      return addNotice(db, { orgId, kind: 'card_needed', key: notice.key, data, now });
    });
    return isNew ? 'reminded' : 'nothing';
  });
}

// The page for the card ----------------------------------------------------------------------------------

export interface MoveInput {
  returnUrl: string;
  /** The kit user who opens the page. */
  by: string;
  /** Where the customer is, when we add the sales tax at the new provider. */
  region?: string | undefined;
}

/** The page of the new provider's that takes the subscriber's card, and no money. */
export async function movePage(deps: PaymentDeps, orgId: OrgId, input: MoveInput): Promise<OrderPage> {
  const provider = sellingProvider(deps.adapters);
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  const limited = await atCheckoutLimit(deps.db, orgId, input.by, deps.now());
  return pageAfter(deps, provider, () =>
    withOrg(deps.db, orgId, (tx) => nextStep(deps, tx, provider, { ...input, limited })),
  );
}

async function nextStep(
  deps: PaymentDeps,
  tx: OrgTransaction,
  provider: OpenProvider,
  input: MoveInput & { limited: boolean },
): Promise<PageStep> {
  const { account, effect, now } = await deps.limits.snapshot(tx, { lock: true });
  const { orgId } = tx;
  if (effect.suspended) throw new DomainError('not_allowed', 'This organization is suspended.');
  return scoped(tx, async (db) => {
    const row = await liveSubscription(db, orgId);
    if (row === undefined || (await askedToMove(db, deps.adapters, row)) === null) {
      throw new DomainError('conflict', 'The card of this plan was entered a moment ago.');
    }
    await takeRegion(db, deps, provider, orgId, account.taxRegion, input.region);
    const isSame = (order: OrderRow) => order.kind === 'move' && order.subscription_id === row.id;
    const page = await openedPage(db, orgId, provider, { ...input, now, isSame });
    if (page !== null) return page;
    const order = await insertOrder(db, {
      orgId,
      kind: 'move',
      itemId: nextTerms(row).priceId,
      amount: { amountMinor: 0, currency: account.currency },
      by: input.by,
      provider,
      now,
      returnUrl: input.returnUrl,
      expiresAt: new Date(now.getTime() + BILLING_PAYMENTS.PAGE_OPEN_MS),
      subscriptionId: row.id,
    });
    return { do: 'open', order };
  });
}

// The move ------------------------------------------------------------------------------------------------

/** Reads the plan at the provider it leaves, so a period paid there a moment ago isn't charged again. */
export async function lastLook(deps: PaymentDeps, order: OrderRow): Promise<void> {
  const row = await withOrg(deps.db, order.org_id, (tx) => scoped(tx, (db) => liveSubscription(db, order.org_id)));
  if (row === undefined || row.id !== order.subscription_id || row.provider_subscription_id === null) return;
  const provider = holdingProvider(deps.adapters, row);
  if (provider === null) return;
  try {
    await lookAt(deps, provider, { kind: 'subscription', id: row.provider_subscription_id });
  } catch (error) {
    if (!isVendorError(error)) throw error;
    // It may be why we leave. What it charged after all is found with the news of it, or by the nightly check.
    deps.logger.warn("the provider of a plan that moves doesn't answer", {
      subscription_id: row.id,
      provider: error.adapter,
      kind: error.kind,
    });
  }
}

/**
 * The card is at the new provider: the plan goes on there, by our own renewals. Answers the row that is
 * left of it at the old one, to be ended there; null when only our own jobs charged there.
 */
export async function carryOver(
  db: BillingTransaction,
  row: SubscriptionRow,
  to: Pick<OpenProvider, 'id' | 'mode'>,
  now: Date,
): Promise<string | null> {
  await changeSubscription(db, row, {
    provider: to.id,
    mode: to.mode,
    provider_subscription_id: null,
    terms_sent: row.terms_version,
    // One that is late, or was due while nobody answered, is charged at once.
    next_look_at: row.status === 'late' || row.period_end <= now ? now : row.period_end,
  });
  if (row.provider_subscription_id === null) return null;
  const id = newPrefixedId('bsub', now.getTime());
  await db
    .insertInto('billing.subscriptions')
    .values({
      id,
      org_id: row.org_id,
      provider: row.provider,
      mode: row.mode,
      provider_subscription_id: row.provider_subscription_id,
      status: 'ended',
      ended_at: now,
      end_reason: 'moved',
      price_id: row.price_id,
      extra_numbers: row.extra_numbers,
      extra_price_id: row.extra_price_id,
      period_start: row.period_start,
      period_end: row.period_end,
      next_look_at: now,
      created_at: row.created_at,
    })
    .execute();
  return id;
}

/**
 * Ends at its provider what has ended here: a plan that moved away, or one whose provider didn't answer
 * when it ended. Until then it could charge again, so it is told until it has, for a month at most.
 */
export async function endThere(deps: PaymentDeps, row: SubscriptionRow): Promise<'done' | 'waits'> {
  const { provider_subscription_id: id, ended_at: endedAt } = row;
  const provider = holdingProvider(deps.adapters, row);
  const givesUp = (endedAt?.getTime() ?? 0) + BILLING_PAYMENTS.LATE_ENDS_DAYS * DAY_MS <= deps.now().getTime();
  let ended = false;
  try {
    if (provider?.renewals != null && id !== null) {
      await provider.renewals.end(id);
      ended = true;
    }
  } catch (error) {
    if (!isVendorError(error)) throw error;
    ended = error.kind === 'not_found';
    if (!ended && !givesUp) throw error;
  }
  if (!ended && !givesUp) return 'waits';
  if (!ended) {
    deps.logger.error('a plan that left its provider was never ended there: end it by hand', {
      alert: 'billing',
      org_id: row.org_id,
      subscription_id: row.id,
      provider: row.provider,
    });
  }
  await withOrg(deps.db, row.org_id, (tx) => scoped(tx, (db) => changeSubscription(db, row, { next_look_at: null })));
  return 'done';
}
