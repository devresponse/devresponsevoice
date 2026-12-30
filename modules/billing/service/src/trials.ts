// The free trial (docs/design/billing-design.md, section 7; QUESTIONS.md Q23): a paid tier's features and
// some credits for two weeks, without a card, once per business. A business that another product verified
// (enrolments.ts) waits for its claim to be final. An operator may give an organization on Free one more.
//
// The trial's credits are a lot of their own that ends with it; the month's own credits of Free stay
// beside them. When it ends the tier's terms stop by themselves (account.ts), and `billing.trial` moves
// the account to Free, tells the other modules, and sends the two reminders before that.

import {
  BILLING_CREDITS,
  DomainError,
  type EventSink,
  type OrgId,
  type OrgTransaction,
  type TrialOffer,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import type { LimitsAccount } from './account.ts';
import { ensureCatalog } from './catalog/apply.ts';
import { milliOf } from './catalog/catalog.ts';
import { closeEndedLots, grantCredits } from './credits/ledger.ts';
import { needsSecondOperator } from './gifts.ts';
import { localDate } from './months.ts';
import { addNotice } from './notices.ts';
import { useCode } from './promos/codes.ts';
import type { BillingLimitsService, LimitsSnapshot } from './service.ts';
import { type BillingTransaction, scoped } from './tables.ts';

const DAY_MS = 86_400_000;
/** When the first reminder goes, and the second. */
export const TRIAL_REMINDER_MS = 3 * DAY_MS;
export const TRIAL_LAST_DAY_MS = DAY_MS;
/** The most organizations one run of `billing.trials` sends; the rest wait for the next run. */
export const TRIALS_PER_RUN = 1_000;

/** The trial an organization may have, and what its business's claim holds back. */
export interface TrialState {
  trial: TrialOffer;
  /** When the claim is final; null once it is, or without one. */
  heldUntil: Date | null;
  /** The business left this organization for good: nothing is sold or given to it any more. */
  businessLeft: boolean;
}

/** Why an organization that its business left gets nothing new. */
export const BUSINESS_LEFT = 'The business left this organization, so nothing new can be started for it.';

/** What `account` may do about a trial at `now`. */
export async function trialState(
  db: BillingTransaction,
  orgId: OrgId,
  account: LimitsAccount,
  now: Date,
): Promise<TrialState> {
  const enrolment = await db
    .selectFrom('billing.enrolments')
    .select(['claim_final_at', 'trial_used', 'ended_at'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  const businessLeft = enrolment?.ended_at != null;
  const heldUntil =
    enrolment?.claim_final_at != null && enrolment.claim_final_at > now ? enrolment.claim_final_at : null;
  const offer = (status: TrialOffer['status'], dates: Partial<TrialOffer> = {}): TrialState => ({
    trial: { status, availableFrom: null, endsAt: null, ...dates },
    heldUntil,
    businessLeft,
  });
  if (account.state === 'trial' && account.trialEndsAt !== null && account.trialEndsAt > now) {
    return offer('running', { endsAt: account.trialEndsAt });
  }
  // The business may have its trial in the organization it is in now: not in this one.
  if (businessLeft) return offer('unavailable');
  const own = await db
    .selectFrom('billing.trials')
    .select('id')
    .where('org_id', '=', orgId)
    .where('given_reason', 'is', null)
    .limit(1)
    .executeTakeFirst();
  if (own !== undefined || enrolment?.trial_used === true) return offer('used');
  if (account.state !== 'free' && account.state !== 'trial') return offer('unavailable');
  return heldUntil === null ? offer('available') : offer('waiting', { availableFrom: heldUntil });
}

const REFUSALS: Readonly<Record<Exclude<TrialOffer['status'], 'available'>, string>> = {
  waiting: "The free trial opens when this business's claim is final.",
  running: 'This organization is on its trial already.',
  used: 'This business had its free trial. Choose a plan to go on.',
  unavailable: 'This organization has a plan, so it needs no trial.',
};

export interface TrialDeps {
  db: Kysely<VoiceDatabase>;
  limits: BillingLimitsService;
}

export interface TrialStart {
  /** The kit user who starts it, or the operator who gives it. */
  by: string;
  /** Set by an operator: one more trial than the business's own, with its reason. */
  given?: { reason: string; days?: number | undefined; credits?: number | undefined };
  /** The promo code that makes the business's own trial longer, held for it. */
  promo?: { redemptionId: string; days: number };
}

/** Starts the organization's trial and answers `read` of it, in the same transaction. */
export async function startTrial<T>(
  { db, limits }: TrialDeps,
  orgId: OrgId,
  start: TrialStart,
  read: (tx: OrgTransaction) => Promise<T>,
): Promise<T> {
  // An account names a version of a tier in the database, which a new server copies there from its file.
  await ensureCatalog(db, limits.catalog, limits.now());
  const done = await withOrg(db, orgId, async (tx) => {
    const before = await limits.snapshot(tx, { lock: true });
    const { account, effect, now } = before;
    if (effect.suspended) throw new DomainError('not_allowed', 'This organization is suspended.');
    const { trial, heldUntil, businessLeft } = await scoped(tx, (trx) => trialState(trx, orgId, account, now));
    if (businessLeft) throw new DomainError('conflict', BUSINESS_LEFT);
    // An operator's trial is one more, so the business's own may be used; everything else holds for it too.
    const status =
      start.given !== undefined && trial.status === 'used' && isOnFree(before) ? 'available' : trial.status;
    if (status !== 'available') throw new DomainError('conflict', REFUSALS[status]);
    if (heldUntil !== null) throw new DomainError('conflict', REFUSALS.waiting);
    if (start.given !== undefined) {
      const milli = milliOf(start.given.credits ?? limits.catalog.file.trial.credits);
      if (await scoped(tx, (trx) => needsSecondOperator(trx, orgId, milli, now))) {
        throw new DomainError(
          'not_allowed',
          `With these credits the organization would get more than ${BILLING_CREDITS.GIFT_ALONE_CREDITS} in ${BILLING_CREDITS.GIFT_WINDOW_DAYS} days from one operator. Start the trial with fewer, and give the rest as credits, which a second operator approves.`,
        );
      }
    }
    const started = await scoped(tx, (trx) => writeTrial(trx, limits, orgId, start, now));
    if (!started) return { taken: true as const };
    const { promo } = start;
    if (promo !== undefined) {
      await scoped(tx, (trx) => useCode(trx, orgId, promo.redemptionId, { now, orderId: null }));
    }
    await limits.announce(tx, before, 'trial_started');
    return { taken: false as const, answer: await read(tx) };
  });
  if (start.given === undefined) await markTrialUsed(db, orgId);
  if (done.taken) throw new DomainError('conflict', REFUSALS.used);
  return done.answer;
}

const isOnFree = ({ account, effect }: LimitsSnapshot): boolean =>
  account.state === 'free' || (account.state === 'trial' && effect.limits === 'free');

/** The trial's row, credits and terms. False when the business had one in another organization. */
async function writeTrial(
  db: BillingTransaction,
  limits: BillingLimitsService,
  orgId: OrgId,
  start: TrialStart,
  now: Date,
): Promise<boolean> {
  const { trial } = limits.catalog.file;
  const plan = limits.catalog.onSale(trial.plan);
  if (plan === undefined) throw new Error(`the trial's tier ${trial.plan} isn't on sale`);
  const enrolment = await db
    .selectFrom('billing.enrolments')
    .select(['product_org_id', 'business_ref'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  const id = newPrefixedId('trial', now.getTime());
  const endsAt = new Date(now.getTime() + (start.given?.days ?? start.promo?.days ?? trial.days) * DAY_MS);
  const milli = milliOf(start.given?.credits ?? trial.credits);
  // An earlier trial whose end no job has come by yet.
  await db
    .updateTable('billing.trials')
    .set({ ended_at: sql<Date>`ends_at` })
    .where('org_id', '=', orgId)
    .where('ended_at', 'is', null)
    .execute();
  const row = await db
    .insertInto('billing.trials')
    .values({
      id,
      org_id: orgId,
      product_org_id: enrolment?.product_org_id ?? null,
      business_ref: enrolment?.business_ref ?? null,
      plan_key: plan.key,
      plan_version: plan.version,
      credits_milli: milli,
      started_at: now,
      ends_at: endsAt,
      started_by: start.by,
      given_reason: start.given?.reason ?? null,
    })
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .executeTakeFirst();
  if (row === undefined) return false;
  await grantCredits(db, {
    orgId,
    kind: 'trial',
    milli,
    startsAt: now,
    expiresAt: endsAt,
    sourceKey: `trial:${id}`,
    now,
  });
  await db
    .updateTable('billing.periods')
    .set({ trial_milli: sql<string>`trial_milli + ${milli}` })
    .where('org_id', '=', orgId)
    .where('cycle_start', '=', (eb) =>
      eb.selectFrom('billing.accounts').select('cycle_start').where('org_id', '=', orgId),
    )
    .execute();
  await db
    .updateTable('billing.accounts')
    .set({ state: 'trial', plan_key: plan.key, plan_version: plan.version, trial_ends_at: endsAt })
    .where('org_id', '=', orgId)
    .execute();
  return true;
}

/**
 * Says on the business's other organizations that its trial is used, so none of them offers one. Reads and
 * writes across organizations, as the platform. A process that dies before it costs nothing: the trial's
 * own row lets no second one start.
 */
async function markTrialUsed(db: Kysely<VoiceDatabase>, orgId: OrgId): Promise<void> {
  await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .updateTable('billing.enrolments as e')
        .set({ trial_used: true })
        .where('e.trial_used', '=', false)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('billing.enrolments as mine')
              .innerJoin('billing.trials as t', (join) =>
                join
                  .onRef('t.product_org_id', '=', 'mine.product_org_id')
                  .onRef('t.business_ref', '=', 'mine.business_ref')
                  .on('t.given_reason', 'is', null),
              )
              .select('t.id')
              .where('mine.org_id', '=', orgId)
              .whereRef('mine.product_org_id', '=', 'e.product_org_id')
              .whereRef('mine.business_ref', '=', 'e.business_ref')
              .whereRef('t.org_id', '<>', 'e.org_id'),
          ),
        )
        .execute(),
    ),
  );
}

// Reminders and the end -----------------------------------------------------------------------------

/** The organizations whose trial ended or ends within the first reminder's days (as the platform). */
export async function trialsToLookAt(db: Kysely<VoiceDatabase>, now: Date, limit = TRIALS_PER_RUN): Promise<OrgId[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.accounts')
        .select('org_id')
        .where('state', '=', 'trial')
        .where('trial_ends_at', '<=', new Date(now.getTime() + TRIAL_REMINDER_MS))
        .orderBy('trial_ends_at')
        .orderBy('org_id')
        .limit(limit)
        .execute(),
    ),
  );
  return rows.map((row) => row.org_id);
}

/** Sends the reminder that is due, or moves the account to Free. Each happens once. */
export async function lookAtTrial(
  { limits, events }: Pick<TrialDeps, 'limits'> & { events: EventSink<OrgTransaction> },
  tx: OrgTransaction,
): Promise<'ended' | 'reminded' | 'nothing'> {
  const before = await limits.snapshot(tx, { lock: true });
  const { account, terms, now, timeZone } = before;
  if (account.state !== 'trial' || account.trialEndsAt === null) return 'nothing';
  const endsAt = account.trialEndsAt;
  if (endsAt <= now) {
    await scoped(tx, async (db) => {
      await db
        .updateTable('billing.accounts')
        .set({ state: 'free', plan_key: null, plan_version: null, trial_ends_at: null })
        .where('org_id', '=', tx.orgId)
        .execute();
      await db
        .updateTable('billing.trials')
        .set({ ended_at: endsAt })
        .where('org_id', '=', tx.orgId)
        .where('ended_at', 'is', null)
        .execute();
      await closeEndedLots(db, tx.orgId, now);
    });
    // `before` was read past the trial's end, when Free's terms applied already.
    const plan = limits.catalog.plan(account.plan?.key ?? '', account.plan?.version ?? 0) ?? terms;
    await limits.announce(tx, { ...before, terms: plan }, 'trial_ended');
    return 'ended';
  }
  const left = endsAt.getTime() - now.getTime();
  const kind = left <= TRIAL_LAST_DAY_MS ? 'trial_last_day' : left <= TRIAL_REMINDER_MS ? 'trial_ending' : null;
  if (kind === null) return 'nothing';
  const added = await scoped(tx, async (db) => {
    const trial = await db
      .selectFrom('billing.trials')
      .select(['id', 'started_at'])
      .where('org_id', '=', tx.orgId)
      .where('ends_at', '=', endsAt)
      .where('ended_at', 'is', null)
      .executeTakeFirst();
    if (trial === undefined) return false;
    // A trial shorter than the reminder's days has just started: its last day is reminder enough.
    if (kind === 'trial_ending' && endsAt.getTime() - trial.started_at.getTime() <= TRIAL_REMINDER_MS) return false;
    const isNew = await addNotice(db, {
      orgId: tx.orgId,
      kind,
      key: `trial:${trial.id}:${kind}`,
      data: { plan: terms.name, ends_on: localDate(endsAt, timeZone) },
      now,
    });
    if (isNew) await events.emit(tx, { type: 'billing.trial_ending', data: { ends_at: endsAt.toISOString() } });
    return isNew;
  });
  return added ? 'reminded' : 'nothing';
}
