// An organization's subscription: the paid month a payment starts or renews, the terms its provider
// renews by, and its end (docs/design/billing-design.md, section 5). Ours decides: the provider is told
// what to charge next (`sendTerms`), and only a payment moves the paid period.
//
// The account (billing.accounts) says what the organization has now. It stays on its tier while a
// payment is late for a week and while a canceled one runs out, by the time alone (account.ts); the
// `billing.plan_due` job then writes that down, tells the other modules and sends the emails.

import {
  BILLING_LIMITS,
  BILLING_PAYMENTS,
  DomainError,
  isVendorError,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';
import { isSuspended } from '../account.ts';
import { type Catalog, type PriceTerms, planTerms, priceTerms } from '../catalog/catalog.ts';
import { addMonths, localDate } from '../months.ts';
import { addNotice } from '../notices.ts';
import { selectRedemption } from '../promos/codes.ts';
import { covers, lessDiscount, type RedemptionRow, saleDiscount } from '../promos/terms.ts';
import type { BillingLimitsService, LimitsChange, LimitsSnapshot } from '../service.ts';
import { type BillingDatabase, type BillingTransaction, type ChangeOf, scoped } from '../tables.ts';
import { holdingProvider, type OpenProvider, type PaymentDeps } from './deps.ts';
import { linesAmount, type SubscriptionTerms, subscriptionLines } from './items.ts';
import { askForCard, openExit } from './moves.ts';
import { payBackSoon, refundUnusedTime } from './refunds.ts';
import { dropRenewal } from './renewals.ts';

const DAY_MS = 86_400_000;
/** When the first reminder goes before a tier at no charge ends, and the second. */
const FREE_REMINDER_MS = 3 * DAY_MS;
const FREE_LAST_DAY_MS = DAY_MS;
const remindBefore = (now: Date): Date => new Date(now.getTime() + FREE_REMINDER_MS);
/** The most accounts one run of `billing.plans_due` sends; the rest wait for the next run. */
export const PLANS_DUE_PER_RUN = 1_000;

export type SubscriptionRow = Selectable<BillingDatabase['billing.subscriptions']>;
export type EndReason =
  | 'canceled'
  | 'unpaid'
  | 'provider'
  | 'replaced'
  | 'claim_lost'
  | 'deleted'
  | 'disputed'
  | 'operator';
/** Why somebody here ends it: all but what only its provider says, and a move, which ends nothing. */
export type AskedReason = Exclude<EndReason, 'provider'>;
/** An end somebody asked for: with `refund` the unused time is paid back for that reason, asked by `by`. */
export interface AskedEnd {
  reason: AskedReason;
  refund: string | null;
  by: string | null;
}
/**
 * How long an end that was asked for explains one the provider tells us of. A provider repeats its messages
 * for some days; an end after that is another one.
 */
const ASKED_END_MS = 3 * DAY_MS;
/** These end what is paid for too: the tier and the unused credits of its month go at once. */
const AT_ONCE: ReadonlySet<EndReason> = new Set(['claim_lost', 'deleted', 'disputed', 'operator']);

/** The organization's subscription that hasn't ended. */
export function liveSubscription(db: BillingTransaction, orgId: OrgId): Promise<SubscriptionRow | undefined> {
  return db
    .selectFrom('billing.subscriptions')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('status', '<>', 'ended')
    .executeTakeFirst();
}

export function subscriptionById(
  db: BillingTransaction,
  orgId: OrgId,
  id: string,
): Promise<SubscriptionRow | undefined> {
  return db
    .selectFrom('billing.subscriptions')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('id', '=', id)
    .executeTakeFirst();
}

/** A subscription by the provider's own ID, across organizations (as the platform). */
export async function subscriptionAt(
  db: Kysely<VoiceDatabase>,
  provider: OpenProvider,
  providerSubscriptionId: string,
): Promise<SubscriptionRow | null> {
  const row = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.subscriptions')
        .selectAll()
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .where('provider_subscription_id', '=', providerSubscriptionId)
        .executeTakeFirst(),
    ),
  );
  return row ?? null;
}

export function changeSubscription(
  db: BillingTransaction,
  row: Pick<SubscriptionRow, 'org_id' | 'id'>,
  set: ChangeOf<'billing.subscriptions'>,
): Promise<unknown> {
  return db
    .updateTable('billing.subscriptions')
    .set(set)
    .where('org_id', '=', row.org_id)
    .where('id', '=', row.id)
    .execute();
}

/** Marks what renews as changed, so the provider is told. */
export const NEW_TERMS = { terms_version: sql<number>`terms_version + 1` };

// The account ----------------------------------------------------------------------------------------

type AccountChange = Partial<{
  state: string;
  plan_key: string | null;
  plan_version: number | null;
  price_id: string | null;
  extra_numbers: number;
  cycle_start: Date;
  cycle_end: Date;
  cycle_anchor: Date;
  paid_through: Date | null;
  past_due_since: Date | null;
  trial_ends_at: Date | null;
  free_until: Date | null;
}>;

export async function changeAccount(db: BillingTransaction, orgId: OrgId, set: AccountChange): Promise<void> {
  await db.updateTable('billing.accounts').set(set).where('org_id', '=', orgId).execute();
}

/** A trial ends when a payment starts a tier; its unused credits stay until they would have ended. */
async function endTrials(db: BillingTransaction, orgId: OrgId, now: Date): Promise<void> {
  await db
    .updateTable('billing.trials')
    .set({ ended_at: now })
    .where('org_id', '=', orgId)
    .where('ended_at', 'is', null)
    .execute();
}

const onPrice = (price: PriceTerms) => {
  if (price.plan === null) throw new Error(`${price.id} buys no tier`);
  return { plan_key: price.plan.key, plan_version: price.plan.version, price_id: price.id };
};

/**
 * The first payment: the paid month starts where the provider's period does, and the month of Free ends
 * there. When Free has started another month since, because the news came late, that month goes on as the
 * paid one, with the difference in credits.
 */
export function startPaidMonth(
  db: BillingTransaction,
  before: LimitsSnapshot,
  orgId: OrgId,
  bought: { price: PriceTerms; period: { start: Date; end: Date } },
): Promise<void> {
  return startMonth(db, before, orgId, bought.period, {
    state: 'active',
    ...onPrice(bought.price),
    extra_numbers: 0,
    paid_through: bought.period.end,
    free_until: null,
  });
}

/**
 * A tier at no charge, which a promo code gives (docs/design/billing-design.md, section 4): the same as
 * a canceled plan that is paid through its last day, so it ends by itself.
 */
export function startFreeMonths(
  db: BillingTransaction,
  before: LimitsSnapshot,
  orgId: OrgId,
  given: { plan: { key: string; version: number }; period: { start: Date; end: Date } },
): Promise<void> {
  return startMonth(db, before, orgId, given.period, {
    state: 'canceled',
    plan_key: given.plan.key,
    plan_version: given.plan.version,
    price_id: null,
    extra_numbers: 0,
    paid_through: given.period.end,
    free_until: given.period.end,
  });
}

async function startMonth(
  db: BillingTransaction,
  before: LimitsSnapshot,
  orgId: OrgId,
  { start }: { start: Date },
  terms: AccountChange,
): Promise<void> {
  const { cycleStart } = before.account;
  const monthEnd = addMonths(start, 1);
  const goesOn = start <= cycleStart;
  await db
    .updateTable('billing.periods')
    .set({ cycle_end: goesOn ? monthEnd : start })
    .where('org_id', '=', orgId)
    .where('cycle_start', '=', cycleStart)
    .execute();
  await endTrials(db, orgId, before.now);
  await changeAccount(db, orgId, {
    ...terms,
    ...(goesOn ? {} : { cycle_start: start }),
    cycle_end: monthEnd,
    cycle_anchor: start,
    past_due_since: null,
    trial_ends_at: null,
  });
}

/** A renewal was paid, in time or late: the tier goes on until the new period's end. */
export async function goOnPaid(
  db: BillingTransaction,
  before: LimitsSnapshot,
  orgId: OrgId,
  paid: { price: PriceTerms; extraNumbers: number; until: Date; canceled: boolean },
): Promise<void> {
  await endTrials(db, orgId, before.now);
  await changeAccount(db, orgId, {
    state: paid.canceled ? 'canceled' : 'active',
    ...onPrice(paid.price),
    extra_numbers: paid.extraNumbers,
    paid_through: paid.until,
    past_due_since: null,
    trial_ends_at: null,
  });
}

/**
 * Brings the month's credits up to what the account's terms give now, and says that they changed.
 * `before` may have been read after the tier ran out by itself, so the tier the account named counts as
 * the one before. A tier that ran out leaves its last month's credits until they end by themselves; with
 * `fit` they go too.
 */
export async function settleMonth(
  limits: BillingLimitsService,
  tx: OrgTransaction,
  before: LimitsSnapshot,
  change: LimitsChange,
  fit = change !== 'plan_ended' && change !== 'plan_canceled',
): Promise<LimitsSnapshot> {
  await limits.rollCycle(tx);
  if (fit) await limits.fitMonth(tx);
  const { plan } = before.account;
  const terms =
    plan === null ? before.terms : await scoped(tx, (db) => planTerms(db, limits.catalog, plan.key, plan.version));
  return limits.announce(tx, { ...before, terms }, change);
}

const ON_FREE: AccountChange = {
  state: 'free',
  plan_key: null,
  plan_version: null,
  price_id: null,
  extra_numbers: 0,
  paid_through: null,
  past_due_since: null,
  free_until: null,
};

/** What was asked for, when that was lately enough to be why it ends now. */
function askedEnd(row: SubscriptionRow, now: Date): AskedEnd | null {
  const { end_asked_at: at, end_asked_reason: reason } = row;
  if (at === null || reason === null || now.getTime() - at.getTime() > ASKED_END_MS) return null;
  return { reason: reason as AskedReason, refund: row.end_asked_refund, by: row.end_asked_by };
}

/**
 * Writes down why it ends and what goes back, before the provider is asked: its message of the end can come
 * before its answer, and the answer can be lost. Answers false when it has ended already.
 */
async function askEnd(deps: PaymentDeps, tx: OrgTransaction, id: string, end: AskedEnd): Promise<boolean> {
  const { now } = await deps.limits.snapshot(tx, { lock: true });
  return scoped(tx, async (db) => {
    const row = await subscriptionById(db, tx.orgId, id);
    if (row === undefined || row.status === 'ended') return false;
    await changeSubscription(db, row, {
      end_asked_at: now,
      end_asked_reason: end.reason,
      end_asked_refund: end.refund,
      end_asked_by: end.by,
      // Asked again in a minute, when neither an answer nor a message comes. One of ours has nobody to ask.
      ...(row.provider_subscription_id === null ? {} : { next_look_at: new Date(now.getTime() + 60_000) }),
    });
    return true;
  });
}

/**
 * Ends the subscription in our books, once the provider has ended it, or with `owed` before that: then the
 * job goes on telling the provider. `otherwise` is why, when nobody here asked for it (`askEnd`). What is
 * paid for stays until its end, unless the reason ends that too; an account with a late payment, or whose
 * paid time is over, is on Free from now. Answers the refunds it wrote, or null when it had ended before.
 */
export async function finishSubscription(
  { limits }: Pick<PaymentDeps, 'limits'>,
  tx: OrgTransaction,
  id: string,
  otherwise: EndReason,
  { owed = false }: { owed?: boolean } = {},
): Promise<string[] | null> {
  const before = await limits.snapshot(tx, { lock: true });
  const { account, now } = before;
  const ended = await scoped(tx, async (db) => {
    const row = await subscriptionById(db, tx.orgId, id);
    if (row === undefined || row.status === 'ended') return null;
    const asked = askedEnd(row, now);
    const reason = asked?.reason ?? (row.cancel_at_end && otherwise === 'provider' ? 'canceled' : otherwise);
    await changeSubscription(db, row, {
      status: 'ended',
      ended_at: now,
      end_reason: reason,
      next_price_id: null,
      next_extra_numbers: null,
      next_look_at: owed ? now : null,
    });
    const refunds =
      asked === null || asked.refund === null
        ? []
        : await refundUnusedTime(tx, row, { reason: asked.refund, by: asked.by, now });
    const atOnce = AT_ONCE.has(reason);
    if (account.state !== 'active' && account.state !== 'canceled' && account.state !== 'past_due') {
      return { refunds, atOnce };
    }
    const runsOn = !atOnce && account.state !== 'past_due' && account.paidThrough !== null && account.paidThrough > now;
    await changeAccount(db, tx.orgId, runsOn ? { state: 'canceled' } : ON_FREE);
    return { refunds, atOnce };
  });
  if (ended === null) return null;
  const { state } = (await limits.snapshot(tx, { lock: true })).account;
  if (state !== account.state) {
    await settleMonth(limits, tx, before, state === 'free' ? 'plan_ended' : 'plan_canceled', ended.atOnce);
  }
  return ended.refunds;
}

/**
 * Ends it now, whatever is paid for: at the provider, or our own renewing of it, giving up what it owes, and
 * then in our books. Answers false when it had ended already.
 */
export async function endSubscription(deps: PaymentDeps, row: SubscriptionRow, end: AskedEnd): Promise<boolean> {
  if (!(await withOrg(deps.db, row.org_id, (tx) => askEnd(deps, tx, row.id, end)))) return false;
  let owed = false;
  if (row.provider_subscription_id === null) await dropRenewal(deps, row);
  else owed = !(await endAtProvider(deps, row, row.provider_subscription_id));
  const refunds = await withOrg(deps.db, row.org_id, (tx) =>
    finishSubscription(deps, tx, row.id, end.reason, { owed }),
  );
  for (const id of refunds ?? []) await payBackSoon(deps, row.org_id, id);
  return true;
}

/** False when it couldn't be asked, at a provider we are leaving: that keeps nobody on a plan they ended. */
async function endAtProvider(deps: PaymentDeps, row: SubscriptionRow, id: string): Promise<boolean> {
  const provider = holdingProvider(deps.adapters, row);
  try {
    if (provider?.renewals == null) throw new Error(`no provider here can end the subscription ${row.id}`);
    await provider.renewals.end(id);
    return true;
  } catch (error) {
    if (provider !== null && !isVendorError(error)) throw error;
    if (!(await isLeft(deps, row))) throw error;
    deps.logger.warn('a plan ends before its provider has heard of it', { subscription_id: row.id });
    return false;
  }
}

/** Whether we are leaving the provider that holds this. */
export const isLeft = (deps: PaymentDeps, held: { org_id: OrgId; provider: string; mode: string }): Promise<boolean> =>
  withOrg(deps.db, held.org_id, async (tx) => (await scoped(tx, (db) => openExit(db, held))) !== undefined);

// What renews ---------------------------------------------------------------------------------------------

/** What the next renewal charges: the terms that wait, or the same again. */
export const nextTerms = (row: SubscriptionRow) => ({
  priceId: row.next_price_id ?? row.price_id,
  extraNumbers: row.next_extra_numbers ?? row.extra_numbers,
  extraPriceId: row.extra_price_id,
});

/** The promo code's discount on the subscription; null without one, and once it is over. */
export async function discountOn(
  db: BillingTransaction,
  row: Pick<SubscriptionRow, 'org_id' | 'promo_redemption_id'>,
): Promise<RedemptionRow | null> {
  const id = row.promo_redemption_id;
  return id === null ? null : selectRedemption(db, row.org_id, id);
}

/** What one payment by these terms charges: what is sold, and the discount that goes with this price. */
export async function chargeOf(
  db: BillingTransaction,
  catalog: Catalog,
  row: SubscriptionRow,
  terms: SubscriptionTerms,
) {
  const lines = await subscriptionLines(db, catalog, terms);
  const promo = await discountOn(db, row);
  const goesWith = promo !== null && covers(promo, await priceTerms(db, catalog, terms.priceId));
  const discount = goesWith ? saleDiscount(promo, promo.id, row.discount_payments) : null;
  return { lines, discount, amount: lessDiscount(linesAmount(lines), discount) };
}

/** What is left of the discount after a payment with it; none without it, or on a price it doesn't go with. */
export function discountAfter(
  promoId: string | null,
  payments: number | null,
): { promo_redemption_id: string | null; discount_payments: number | null } {
  if (promoId === null || (payments !== null && payments <= 1)) {
    return { promo_redemption_id: null, discount_payments: null };
  }
  return { promo_redemption_id: promoId, discount_payments: payments === null ? null : payments - 1 };
}

/** Tells the provider what renews, when it has an older version. Answers whether it had to. */
export async function sendTerms(deps: PaymentDeps, orgId: OrgId, id: string): Promise<boolean> {
  const found = await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const row = await subscriptionById(db, orgId, id);
      if (row === undefined || row.status === 'ended' || row.terms_sent >= row.terms_version) return null;
      return { row, ...(await chargeOf(db, deps.limits.catalog, row, nextTerms(row))) };
    }),
  );
  if (found === null) return false;
  const { row, lines, discount } = found;
  // Where we renew it ourselves, nobody has to be told: our next charge reads the terms.
  if (row.provider_subscription_id !== null) {
    const provider = holdingProvider(deps.adapters, row);
    if (provider?.renewals == null) throw new Error(`no provider here renews the subscription ${row.id}`);
    await provider.renewals.set(row.provider_subscription_id, {
      lines,
      cancel: row.cancel_at_end,
      paused: row.paused_at !== null,
      discount,
    });
  }
  // Changed again meanwhile, perhaps by a copy that has told the provider already: it may now hold these
  // older terms, so they are sent once more.
  const sent = sql<number>`case when terms_version = ${row.terms_version} then terms_version else 0 end`;
  await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => changeSubscription(db, row, { terms_sent: sent })));
  return true;
}

/** Tells the provider at once; when it doesn't answer, the job does within minutes. */
export async function sendTermsSoon(deps: PaymentDeps, orgId: OrgId, id: string): Promise<void> {
  try {
    await sendTerms(deps, orgId, id);
  } catch (error) {
    if (!isVendorError(error)) throw error;
    deps.logger.warn("the provider doesn't have the new terms yet", { subscription_id: id, kind: error.kind });
  }
}

// What time alone does ------------------------------------------------------------------------------------

/**
 * The organizations whose payment is late, whose canceled plan ran out, or that never paid; and those with
 * a plan that were suspended or are back, that were deleted, that lost their business, or whose plan leaves
 * its payment provider and renews soon or should have (as the platform).
 */
export async function plansDue(db: Kysely<VoiceDatabase>, now: Date, limit = PLANS_DUE_PER_RUN): Promise<OrgId[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.accounts as a')
        .innerJoin('core.orgs as o', 'o.id', 'a.org_id')
        .leftJoin('billing.subscriptions as s', (join) =>
          join.onRef('s.org_id', '=', 'a.org_id').on('s.status', '<>', 'ended'),
        )
        .leftJoin('billing.enrolments as e', (join) =>
          join.onRef('e.org_id', '=', 'a.org_id').on('e.ended_at', 'is not', null),
        )
        .leftJoin('billing.provider_exits as x', (join) =>
          join.onRef('x.provider', '=', 's.provider').onRef('x.mode', '=', 's.mode').on('x.ended_at', 'is', null),
        )
        .select('a.org_id')
        .where((eb) =>
          eb.or([
            eb('a.state', '=', 'past_due'),
            eb.and([eb('a.state', '=', 'canceled'), eb('a.paid_through', '<=', now)]),
            eb.and([eb('a.state', '=', 'canceled'), eb('a.free_until', '<=', remindBefore(now))]),
            eb('s.late_since', '<=', new Date(now.getTime() - BILLING_PAYMENTS.LATE_ENDS_DAYS * DAY_MS)),
            eb.and([
              eb('s.id', 'is not', null),
              eb.or([
                eb('o.kit_status', '=', 'deleted'),
                eb('e.org_id', 'is not', null),
                sql<boolean>`(s.paused_at is not null) <> (${IS_SUSPENDED} and not s.cancel_at_end)`,
              ]),
            ]),
            eb.and([
              eb('x.id', 'is not', null),
              eb('s.status', '=', 'active'),
              eb('s.cancel_at_end', '=', false),
              eb('s.paused_at', 'is', null),
              eb('s.period_end', '<=', new Date(now.getTime() + BILLING_PAYMENTS.CARD_ASK_DAYS.FIRST * DAY_MS)),
              eb.or([
                eb('s.period_end', '<=', new Date(now.getTime() - BILLING_PAYMENTS.RENEWAL_STOPPED_MS)),
                eb.and([
                  eb('s.period_end', '>', now),
                  sql<boolean>`not exists (select from billing.notices n
                    where n.org_id = s.org_id and n.notice_key = ${cardNoticeKey(now)})`,
                ]),
              ]),
            ]),
          ]),
        )
        .orderBy('a.org_id')
        .limit(limit)
        .execute(),
    ),
  );
  return rows.map((row) => row.org_id);
}

/** The key of the notice about the card that is due now: `cardNotice` (moves.ts) in SQL. */
const cardNoticeKey = (now: Date) => {
  const { FIRST, LAST } = BILLING_PAYMENTS.CARD_ASK_DAYS;
  const last = new Date(now.getTime() + LAST * DAY_MS);
  return sql<string>`'move:' || x.id || ':' || floor(extract(epoch from s.period_end))::bigint || ':' ||
    case when s.period_end <= ${last} then ${String(LAST)} else ${String(FIRST)} end`;
};

/** `isSuspended` (account.ts) in SQL, for an organization that isn't deleted. */
const IS_SUSPENDED = sql<boolean>`(o.operator_suspended_at is not null or o.kit_status = 'suspended')`;

/** Whether nobody has paid for it for so long that it ends for good. */
export const isGivenUp = ({ late_since: since }: Pick<SubscriptionRow, 'late_since'>, now: Date): boolean =>
  since !== null && since.getTime() + BILLING_PAYMENTS.LATE_ENDS_DAYS * DAY_MS <= now.getTime();

export type PlanLook =
  | 'ended'
  | 'paused'
  | 'resumed'
  | 'moved_to_free'
  | 'reminded'
  | 'late'
  /** It ends once it is known what became of a charge that is being made. */
  | 'waits'
  | 'nothing';

const endedOrWaits = (deps: PaymentDeps, row: SubscriptionRow, end: AskedEnd): Promise<'ended' | 'waits'> =>
  endSubscription(deps, row, end).then(
    () => 'ended',
    (error: unknown) => {
      if (error instanceof DomainError && error.code === 'conflict') return 'waits';
      throw error;
    },
  );

/**
 * Sends the reminder that is due, moves the account to Free, pauses the renewals of a suspended
 * organization, or ends a subscription nobody pays or nobody has any more.
 */
export async function lookAtPlan(deps: PaymentDeps, orgId: OrgId): Promise<PlanLook> {
  const { row, org, lost, account, now } = await withOrg(deps.db, orgId, async (tx) => {
    const { account, now } = await deps.limits.snapshot(tx);
    return scoped(tx, async (db) => ({
      account,
      now,
      row: await liveSubscription(db, orgId),
      org: await db
        .selectFrom('core.orgs')
        .select(['operator_suspended_at', 'kit_status'])
        .where('id', '=', orgId)
        .executeTakeFirstOrThrow(),
      lost: await db
        .selectFrom('billing.enrolments')
        .select('org_id')
        .where('org_id', '=', orgId)
        .where('ended_at', 'is not', null)
        .executeTakeFirst(),
    }));
  });
  if (row !== undefined) {
    if (lost !== undefined) {
      const refund = 'The business left this organization';
      return endedOrWaits(deps, row, { reason: 'claim_lost', refund, by: null });
    }
    if (org.kit_status === 'deleted') {
      return endedOrWaits(deps, row, { reason: 'deleted', refund: null, by: null });
    }
    const unpaid = isGivenUp(row, now);
    const ranOut = account.state === 'canceled' && account.paidThrough !== null && account.paidThrough <= now;
    if (unpaid || ranOut) {
      // Also when the provider was told to end it by itself: one that never heard so would charge again.
      return endedOrWaits(deps, row, { reason: unpaid ? 'unpaid' : 'canceled', refund: null, by: null });
    }
    const pause = isSuspended(org) && !row.cancel_at_end;
    if (pause !== (row.paused_at !== null)) {
      await withOrg(deps.db, orgId, (tx) =>
        scoped(tx, (db) =>
          changeSubscription(db, row, {
            paused_at: pause ? now : null,
            ...NEW_TERMS,
            // Back after its renewal was due, it pays at once instead of within the hour.
            ...(!pause && row.period_end <= now ? { next_look_at: now } : {}),
          }),
        ),
      );
      await sendTermsSoon(deps, orgId, row.id);
      return pause ? 'paused' : 'resumed';
    }
    const asked = await askForCard(deps, row);
    if (asked !== 'nothing') return asked;
  }
  return withOrg(deps.db, orgId, async (tx) => {
    const before = await deps.limits.snapshot(tx, { lock: true });
    const { account, terms, effect, timeZone, now } = before;
    if (account.state === 'canceled' && account.paidThrough !== null && account.paidThrough <= now) {
      await scoped(tx, (db) => changeAccount(db, orgId, ON_FREE));
      await settleMonth(deps.limits, tx, before, 'plan_ended');
      return 'moved_to_free';
    }
    if (account.freeUntil !== null) {
      const left = account.freeUntil.getTime() - now.getTime();
      const kind = left <= FREE_LAST_DAY_MS ? 'free_plan_last_day' : 'free_plan_ending';
      if (left > FREE_REMINDER_MS) return 'nothing';
      const data = { plan: terms.name, ends_on: localDate(account.freeUntil, timeZone) };
      const key = `free:${account.freeUntil.toISOString()}:${kind}`;
      const isNew = await scoped(tx, (db) => addNotice(db, { orgId, kind, key, data, now }));
      return isNew ? 'reminded' : 'nothing';
    }
    if (account.state !== 'past_due' || account.pastDueSince === null || account.plan === null) return 'nothing';
    const since = account.pastDueSince;
    const { plan } = account;
    const days = Math.floor((now.getTime() - since.getTime()) / DAY_MS);
    const key = (what: string) => `late:${since.toISOString()}:${what}`;
    const name = (await scoped(tx, (db) => planTerms(db, deps.limits.catalog, plan.key, plan.version))).name;
    if (days >= BILLING_LIMITS.PAST_DUE_GRACE_DAYS) {
      await scoped(tx, async (db) => {
        await changeAccount(db, orgId, ON_FREE);
        await addNotice(db, { orgId, kind: 'payment_moved_to_free', key: key('free'), data: { plan: name }, now });
      });
      await settleMonth(deps.limits, tx, before, 'plan_ended');
      return 'moved_to_free';
    }
    const due = BILLING_PAYMENTS.LATE_REMINDER_DAYS.findLast((day) => days >= day);
    if (due === undefined || effect.graceEndsAt === null) return 'nothing';
    const data = { plan: terms.name, until: localDate(effect.graceEndsAt, timeZone) };
    const isNew = await scoped(tx, (db) =>
      addNotice(db, { orgId, kind: 'payment_late', key: key(`day_${due}`), data, now }),
    );
    return isNew ? 'reminded' : 'nothing';
  });
}
