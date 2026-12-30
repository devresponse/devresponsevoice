// The provider's signed messages, and the job that asks by itself (docs/design/billing-design.md,
// sections 8 and 10). A message is stored once and answered at once; the `billing.payment` job then reads
// the record it names and settles it (settle.ts). `billing.payments` finds, each minute, what is still to
// be looked at: messages whose job was lost or whose provider didn't answer, orders nobody has told us
// about, and subscriptions to renew, past their renewal, or with terms the provider doesn't have.

import { isVendorError, type OrgId, type ProviderMessage, type ProviderRecordKind } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { z } from 'zod';
import { scoped } from '../tables.ts';
import { lookAtCardOrder } from './changes.ts';
import { holdingProvider, isRefusal, type OpenProvider, type PaymentDeps } from './deps.ts';
import { endThere } from './moves.ts';
import { changeOrder, isOnPage, type OrderRow, selectOrder } from './orders.ts';
import { lookAtRefund } from './refunds.ts';
import { isOurs, renew, renewalImpossible } from './renewals.ts';
import { lookAt } from './settle.ts';
import { changeSubscription, sendTerms, subscriptionById } from './subscriptions.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The most things one run of `billing.payments` sends; the rest wait for the next run. */
export const PAYMENTS_PER_RUN = 1_000;
/** What has waited this long without an answer is told to an operator. */
export const PAYMENTS_OVERDUE_MS = HOUR_MS;
/** The same for a renewal, which a provider charges an hour or two after the period's end. */
export const RENEWALS_OVERDUE_MS = 6 * HOUR_MS;
/** How long past its end a page may still be waiting for a slow payment. */
const SLOW_PAYMENT_MS = 3 * DAY_MS;

/** One thing for `billing.payment` to look at. */
export const PaymentWorkSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), id: z.string().min(1) }),
  z.strictObject({ kind: z.literal('order'), id: z.string().min(1), orgId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('subscription'), id: z.string().min(1), orgId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('refund'), id: z.string().min(1), orgId: z.string().min(1) }),
]);
export type PaymentWork = z.infer<typeof PaymentWorkSchema>;

/** One job at a time looks at the same thing. */
export const workKey = (work: PaymentWork): string => `${work.kind}:${work.id}`;

// Messages ----------------------------------------------------------------------------------------------

/** Stores each message once, as the platform. Answers the ones that are new. */
export async function storeMessages(
  db: Kysely<VoiceDatabase>,
  provider: OpenProvider,
  messages: readonly ProviderMessage[],
  now: Date,
): Promise<PaymentWork[]> {
  if (messages.length === 0) return [];
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .insertInto('billing.provider_messages')
        .values(
          messages.map((message) => ({
            id: newPrefixedId('pmsg', now.getTime()),
            provider: provider.id,
            mode: provider.mode,
            message_id: message.id,
            type: message.type,
            about_kind: message.about.kind,
            about_id: message.about.id,
            occurred_at: message.occurredAt,
            next_look_at: now,
            created_at: now,
          })),
        )
        .onConflict((oc) => oc.columns(['provider', 'mode', 'message_id', 'about_kind', 'about_id']).doNothing())
        .returning('id')
        .execute(),
    ),
  );
  return rows.map(({ id }) => ({ kind: 'message', id }));
}

/** How long to wait after a look that got no answer: a minute, then twice as long each time, to an hour. */
const backoffMs = (attempts: number): number => Math.min(HOUR_MS, MINUTE_MS * 2 ** Math.min(attempts, 6));

export type LookOutcome = 'done' | 'ignored' | 'review' | 'waits' | 'no_answer' | 'gone';

async function lookAtMessage(deps: PaymentDeps, id: string): Promise<LookOutcome> {
  const message = await withPlatform(deps.db, (tx) =>
    scoped(tx, (db) => db.selectFrom('billing.provider_messages').selectAll().where('id', '=', id).executeTakeFirst()),
  );
  if (message === undefined || message.status !== 'new') return 'gone';
  const change = (set: Record<string, unknown>) =>
    withPlatform(deps.db, (tx) =>
      scoped(tx, (db) =>
        db
          .updateTable('billing.provider_messages')
          .set({ attempts: message.attempts + 1, ...set })
          .where('id', '=', id)
          .where('status', '=', 'new')
          .execute(),
      ),
    );
  const provider = holdingProvider(deps.adapters, message);
  const later = { next_look_at: new Date(deps.now().getTime() + backoffMs(message.attempts)) };
  if (provider === null) {
    await change(later);
    return unreachable(deps, message, { message_id: id });
  }
  try {
    const about = { kind: message.about_kind as ProviderRecordKind, id: message.about_id };
    const outcome = await lookAt(deps, provider, about);
    await change({ status: outcome, done_at: deps.now(), next_look_at: null });
    return outcome;
  } catch (error) {
    await change(later);
    return noAnswer(deps, error, { message_id: id });
  }
}

/** A provider's failure waits for the next look; anything else fails the job, which tries again too. */
function noAnswer(deps: PaymentDeps, error: unknown, about: Record<string, string>): 'no_answer' {
  if (!isVendorError(error)) throw error;
  deps.logger.warn("the payment provider doesn't answer", { ...about, provider: error.adapter, kind: error.kind });
  return 'no_answer';
}

/** Its keys are gone from this server, or are of the other mode: nothing can be asked. */
function unreachable(
  deps: PaymentDeps,
  held: { provider: string; mode: string },
  about: Record<string, string>,
): 'no_answer' {
  const { provider, mode } = held;
  deps.logger.warn("this server has no keys for a payment provider's work", { ...about, provider, mode });
  return 'no_answer';
}

// Orders ------------------------------------------------------------------------------------------------

/** When to look at an open order again: soon while somebody may be paying, then less and less often. */
function nextLook(order: OrderRow, now: Date): Date {
  const age = now.getTime() - order.created_at.getTime();
  const wait = age < 15 * MINUTE_MS ? MINUTE_MS : age < 2 * HOUR_MS ? 5 * MINUTE_MS : 30 * MINUTE_MS;
  return new Date(now.getTime() + wait);
}

async function lookAtOrder(deps: PaymentDeps, orgId: OrgId, id: string): Promise<LookOutcome> {
  const now = deps.now();
  const order = await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const row = await selectOrder(db, orgId, id);
      if (row === undefined || (row.status !== 'open' && row.status !== 'failed')) return null;
      // Before the look, so one that fails is tried again later and not at once.
      await changeOrder(db, row, { next_look_at: nextLook(row, now) });
      return row;
    }),
  );
  if (order === null) return 'gone';
  const provider = holdingProvider(deps.adapters, order);
  if (provider === null) return unreachable(deps, order, { order_id: id });
  try {
    if (!isOnPage(order)) {
      return (await lookAtCardOrder(deps, provider, order)) === 'waits' ? 'waits' : 'done';
    }
    if (order.checkout_id !== null) await lookAt(deps, provider, { kind: 'checkout', id: order.checkout_id });
  } catch (error) {
    return noAnswer(deps, error, { order_id: id });
  }
  const over = order.expires_at !== null && order.expires_at <= now;
  // Its page was never opened, or it ended long ago and still says that a payment is on its way.
  const slow = order.checkout_id !== null && now.getTime() - (order.expires_at?.getTime() ?? 0) < SLOW_PAYMENT_MS;
  if (!over || slow) return 'waits';
  await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('billing.orders')
        .set({ status: 'expired', next_look_at: null })
        .where('org_id', '=', orgId)
        .where('id', '=', id)
        .where('status', '=', 'open')
        .execute(),
    ),
  );
  return 'done';
}

// Subscriptions ------------------------------------------------------------------------------------------

async function lookAtSubscription(deps: PaymentDeps, orgId: OrgId, id: string): Promise<LookOutcome> {
  const now = deps.now();
  const row = await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const found = await subscriptionById(db, orgId, id);
      if (found === undefined || (found.ended_at !== null && found.next_look_at === null)) return null;
      if (found.next_look_at !== null && found.next_look_at <= now) {
        // Hourly while its renewal is waited for, daily once it is late, or its provider hasn't ended it for a day.
        const long = found.ended_at !== null && now.getTime() - found.ended_at.getTime() > DAY_MS;
        const wait = found.status === 'late' || long ? DAY_MS : HOUR_MS;
        await changeSubscription(db, found, { next_look_at: new Date(now.getTime() + wait) });
        return { ...found, due: true };
      }
      return { ...found, due: false };
    }),
  );
  if (row === null) return 'gone';
  const provider = holdingProvider(deps.adapters, row);
  if (provider === null) return unreachable(deps, row, { subscription_id: id });
  try {
    if (row.status === 'ended') return await endThere(deps, row);
    await sendTerms(deps, orgId, id);
    if (row.due && isOurs(row)) return await renew(deps, provider, orgId, id);
    if (row.due && row.provider_subscription_id !== null) {
      return await lookAt(deps, provider, { kind: 'subscription', id: row.provider_subscription_id });
    }
    return 'done';
  } catch (error) {
    if (row.due && isRefusal(error)) await renewalImpossible(deps, orgId, id);
    return noAnswer(deps, error, { subscription_id: id });
  }
}

// Refunds -------------------------------------------------------------------------------------------------

async function lookAtWaitingRefund(deps: PaymentDeps, orgId: OrgId, id: string): Promise<LookOutcome> {
  try {
    if (await lookAtRefund(deps, orgId, id)) return 'done';
    deps.logger.warn("this server has no keys for a payment provider's work", { refund_id: id });
    return 'no_answer';
  } catch (error) {
    return noAnswer(deps, error, { refund_id: id });
  }
}

export function lookAtWork(deps: PaymentDeps, work: PaymentWork): Promise<LookOutcome> {
  switch (work.kind) {
    case 'message':
      return lookAtMessage(deps, work.id);
    case 'order':
      return lookAtOrder(deps, work.orgId, work.id);
    case 'subscription':
      return lookAtSubscription(deps, work.orgId, work.id);
    case 'refund':
      return lookAtWaitingRefund(deps, work.orgId, work.id);
  }
}

// The sweep ----------------------------------------------------------------------------------------------

/** Everything to look at by `at`, the longest due first (as the platform). */
export async function paymentsDue(
  db: Kysely<VoiceDatabase>,
  at: Date,
  limit = PAYMENTS_PER_RUN,
): Promise<PaymentWork[]> {
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const messages = await trx
        .selectFrom('billing.provider_messages')
        .select('id')
        .where('status', '=', 'new')
        .where('next_look_at', '<=', at)
        .orderBy('next_look_at')
        .limit(limit)
        .execute();
      const orders = await trx
        .selectFrom('billing.orders')
        .select(['id', 'org_id'])
        .where('next_look_at', '<=', at)
        .orderBy('next_look_at')
        .limit(limit)
        .execute();
      const subscriptions = await trx
        .selectFrom('billing.subscriptions')
        .select(['id', 'org_id'])
        // An ended one has a time only until its provider has ended it too.
        .where((eb) =>
          eb.or([
            eb.and([eb('status', '<>', 'ended'), eb('next_look_at', '<=', at)]),
            eb.and([eb('status', '<>', 'ended'), eb('terms_sent', '<', eb.ref('terms_version'))]),
            eb.and([eb('status', '=', 'ended'), eb('next_look_at', '<=', at)]),
          ]),
        )
        .orderBy(sql`next_look_at nulls last`)
        .limit(limit)
        .execute();
      const refunds = await trx
        .selectFrom('billing.refunds')
        .select(['id', 'org_id'])
        .where('next_look_at', '<=', at)
        .orderBy('next_look_at')
        .limit(limit)
        .execute();
      return [
        ...messages.map(({ id }): PaymentWork => ({ kind: 'message', id })),
        ...orders.map(({ id, org_id }): PaymentWork => ({ kind: 'order', id, orgId: org_id })),
        ...subscriptions.map(({ id, org_id }): PaymentWork => ({ kind: 'subscription', id, orgId: org_id })),
        ...refunds.map(({ id, org_id }): PaymentWork => ({ kind: 'refund', id, orgId: org_id })),
      ];
    }),
  );
}

/** What an operator has to know: how much waits for a provider that doesn't answer, and for a person. */
export async function paymentsStuck(
  db: Kysely<VoiceDatabase>,
  now: Date,
): Promise<
  Record<'messages' | 'terms' | 'ends' | 'refunds' | 'review' | 'paid_twice' | 'orders' | 'renewals', number>
> {
  const before = new Date(now.getTime() - PAYMENTS_OVERDUE_MS);
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const count = async (query: { executeTakeFirstOrThrow(): Promise<{ count: string }> }) =>
        Number((await query.executeTakeFirstOrThrow()).count);
      return {
        messages: await count(
          trx
            .selectFrom('billing.provider_messages')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('status', '=', 'new')
            .where('created_at', '<', before),
        ),
        terms: await count(
          trx
            .selectFrom('billing.subscriptions')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('status', '<>', 'ended')
            .where('terms_sent', '<', (eb) => eb.ref('terms_version'))
            .where('updated_at', '<', before),
        ),
        // Ended here a day ago, and still not at a provider we left: it may charge again.
        ends: await count(
          trx
            .selectFrom('billing.subscriptions')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('status', '=', 'ended')
            .where('next_look_at', 'is not', null)
            .where('ended_at', '<', new Date(now.getTime() - DAY_MS)),
        ),
        refunds: await count(
          trx
            .selectFrom('billing.refunds')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('status', '=', 'waiting')
            .where('provider_refund_id', 'is', null)
            // One with a total has an answer: it waits until the bank has the payment.
            .where('total_minor', 'is', null)
            .where('created_at', '<', before),
        ),
        review: await count(
          trx
            .selectFrom('billing.orders')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('status', '=', 'review'),
        ),
        // Charges to a card on file that are neither made nor given up.
        orders: await count(
          trx
            .selectFrom('billing.orders')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('kind', 'in', ['upgrade', 'extra_number', 'top_up', 'renewal'])
            .where((eb) =>
              eb.or([
                eb.and([eb('status', '=', 'open'), eb('created_at', '<=', before)]),
                eb.and([eb('status', '=', 'failed'), eb('expires_at', '<=', before)]),
              ]),
            ),
        ),
        // Plans whose paid time is over and whose renewal is neither paid nor refused.
        renewals: await count(
          trx
            .selectFrom('billing.subscriptions')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('status', '=', 'active')
            .where('cancel_at_end', '=', false)
            .where('paused_at', 'is', null)
            .where('period_end', '<=', new Date(now.getTime() - RENEWALS_OVERDUE_MS)),
        ),
        // A second payment of an order that was carried out for the first, and that nobody has paid back.
        paid_twice: await count(
          trx
            .selectFrom('billing.invoices as i')
            .innerJoin('billing.orders as o', 'o.id', 'i.order_id')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('i.status', '=', 'paid')
            .where('o.status', '=', 'paid')
            .whereRef('i.charge_id', '<>', 'o.charge_id')
            .where(
              sql<boolean>`not exists (select from billing.refunds r where r.invoice_id = i.id and r.status <> 'failed')`,
            )
            .where(
              sql<boolean>`not exists (select from billing.disputes d where d.invoice_id = i.id and d.status = 'lost')`,
            ),
        ),
      };
    }),
  );
}
