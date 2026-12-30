// BillingLimits on the Voice database (docs/design/billing-design.md, sections 3, 5 and 8; contracts
// src/domains/billing-limits.ts). Every method runs in the organization's transaction it is given and
// reads and moves only that organization's rows (forced row-level security does the rest).
//
// - The account (billing.accounts) is opened as `free` the first time any method reads it, its first
//   month starting then (contracts Q253), and the month's credits come with that read (#load).
// - Every method that holds or charges takes the organization's lock first: `SELECT … FOR UPDATE` on
//   its account row. Uses at the same moment are so decided one after the other, on one balance
//   (contracts Q117, Q127). Methods that only read take no lock.
// - A use is a billing.usage row, never changed, and the credits it took are entries of the lots
//   (credits/ledger.ts). The month's counters (billing.periods) move in the same transaction.
// - Calls in progress are in billing.live_calls; what they hold is in billing.credit_holds.
// - No method but rollCycle opens another month: they read and count into the one the account names,
//   also past its end (contracts Q159, Q236).
// - The alerts go through the EventSink in the transaction of the use that causes them, each at most
//   once a month (billing.alerts); the emails go from a job (alerts.ts).

import {
  type AllowanceUseCheck,
  type AllowanceUseInput,
  BILLING_CALLBACKS_AND_REMINDERS_PURPOSES,
  BILLING_CREDITS,
  BILLING_LIMITS,
  BILLING_METERING,
  type BillingAccountEffect,
  type BillingCycleCounters,
  type BillingLimits,
  type CallClockInput,
  type CallClockReading,
  type CallId,
  type CountableCallUsage,
  type CountableUse,
  type CountedCallUsage,
  type CountedUse,
  type CreditEvent,
  type CreditRate,
  creditPrice,
  type Direction,
  DomainError,
  type EventSink,
  featureRequired,
  type InboundLimitCheck,
  type InboundLimitInput,
  type ManagedTerms,
  type ManagedTermsChanges,
  type MeteredUse,
  type MeteredUseKind,
  MILLI_PER_CREDIT,
  type OrgId,
  type OrgTransaction,
  OUTBOUND_CAPS,
  OUTBOUND_DIALING,
  type OutboundReservation,
  type OutboundReservationInput,
  type OutboundReservationRefusal,
  type PaidBy,
  PHONE_NUMBER_RELEASE,
  type PlanFeature,
  type PlanLimitName,
  type PlanOffer,
  roomRequired,
  USE_FEATURES,
  unitsFor,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { emit } from '@devresponse/voice-db';
import { sql } from 'kysely';
import {
  checkCallLimit,
  effectOf,
  isSuspended,
  type LimitsAccount,
  limitOf,
  MONTH_COLUMNS,
  type MonthUse,
  managedTermsOf,
  monthBrought,
  monthMilli,
  openFreeAccount,
  openMonth,
  parseAccount,
  parseMonth,
  selectAccount,
  selectMonth,
  storedAllowances,
  termsAt,
} from './account.ts';
import { type Catalog, type PlanTerms, priceTerms, catalog as shippedCatalog } from './catalog/catalog.ts';
import {
  type CreditBalance,
  type CreditLot,
  closeEndedLots,
  closeLot,
  creditBalance,
  grantCredits,
  holdCredits,
  openLots,
  releaseHold,
  returnCredits,
  useCredits,
  withdrawCredits,
} from './credits/ledger.ts';
import { localDate, nextCycle } from './months.ts';
import { freezeLots, monthIsDisputed } from './payments/paid-credits.ts';
import { type BillingTransaction, scoped } from './tables.ts';

const RESERVED_SECONDS = OUTBOUND_DIALING.RESERVED_SECONDS;
const SHARE_RATIO = OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO;
const DAY_MS = 86_400_000;

/**
 * The short delay after now that a reservation refused for the credits answers once its month has
 * ended and isn't rolled over yet (OutboundReservation.nextAttemptAt; contracts Q157, Q159): within the
 * 15 minutes MayCall step 6 allows. The job opens the next month within minutes.
 */
export const HELD_CYCLE_RETRY_MS = 60_000;

/** The internal event of an account's terms changing (billing.outbox; db/README.md, "Events"). */
export const LIMITS_CHANGED_EVENT = 'billing.limits.changed.v1';

/** The internal event of an alert about the month's credits, once per month and kind (billing.outbox). */
export const ALERT_RAISED_EVENT = 'billing.alert.raised.v1';

/** What changed an account's terms: the operator's PUT or DELETE, changeManagedTerms, a trial, or a subscription. */
export type LimitsChange =
  | 'managed_put'
  | 'managed_terms'
  | 'managed_ended'
  | 'trial_started'
  | 'trial_ended'
  | 'plan_started'
  | 'plan_changed'
  | 'plan_renewed'
  | 'plan_canceled'
  | 'plan_ended'
  | 'payment_late';

/** Everything one method reads of the account, at the service's clock. */
export interface LimitsSnapshot {
  account: LimitsAccount;
  month: MonthUse;
  effect: BillingAccountEffect;
  /** The tier whose terms apply now. */
  terms: PlanTerms;
  timeZone: string;
  /** The organization's name, for the operator's pages. */
  orgName: string;
  now: Date;
}

export interface BillingLimitsServiceOptions {
  /** The `events` service: the alerts about credits (contracts Q35). */
  events: EventSink<OrgTransaction>;
  /** The clock (`Services.now`). Default: the system's. */
  now?: () => Date;
  /** The tiers and credit prices. Default: the catalog this release ships. */
  catalog?: Catalog;
}

/** Each kind of use: its row in billing.usage, its counter, and its price. */
const USES = {
  text_sent: { usage: 'sms_segments', counter: 'textSegments', event: 'text_sent' },
  text_received: { usage: 'sms_in_segments', counter: 'textSegmentsReceived', event: 'text_received' },
  ai_chat_reply: { usage: 'ai_chat_replies', counter: 'aiChatReplies', event: 'ai_chat_reply' },
  ai_email_reply: { usage: 'ai_email_replies', counter: 'aiEmailReplies', event: 'ai_email_reply' },
  ai_text_reply: { usage: 'ai_text_replies', counter: 'aiTextReplies', event: 'ai_text_reply' },
  email: { usage: 'emails', counter: 'emails', event: null },
  email_received: { usage: 'emails_received', counter: 'emailsReceived', event: null },
  instant_answer: { usage: 'instant_answers', counter: 'instantAnswers', event: null },
} as const satisfies Record<MeteredUseKind, { usage: string; counter: keyof MonthUse; event: CreditEvent | null }>;

/** The kind of use another product charges for its own AI work, one piece at a time. */
export const PRODUCT_WORK = 'product_work';

export type FreeReason =
  | 'own_account'
  | 'rejected'
  | 'unanswered'
  | 'under_10_seconds'
  | 'verification_code'
  | 'broken_off'
  | 'not_priced';

/** A row of billing.usage to write and charge. */
interface UsageLine {
  kind: string;
  quantity: number;
  source: { module: string; id: string };
  vendor: string;
  paidBy: PaidBy;
  priceMilli: number;
  freeReason: FreeReason | null;
}

/** BillingLimits on Postgres. One per process: it holds no state of its own. */
export class BillingLimitsService implements BillingLimits {
  readonly #events: EventSink<OrgTransaction>;
  readonly #now: () => Date;
  readonly #catalog: Catalog;

  constructor(options: BillingLimitsServiceOptions) {
    this.#events = options.events;
    this.#now = options.now ?? (() => new Date());
    this.#catalog = options.catalog ?? shippedCatalog;
  }

  /** The tiers and credit prices the service applies. */
  get catalog(): Catalog {
    return this.#catalog;
  }

  /** The clock the service answers by. */
  now(): Date {
    return this.#now();
  }

  /** The account, its month and what the effect allows now, for the module's own routes. */
  async snapshot(tx: OrgTransaction, options: { lock?: boolean } = {}): Promise<LimitsSnapshot> {
    return scoped(tx, (db) => this.#load(db, tx, options.lock ?? false));
  }

  /** The account and its credits at one moment, as the module's routes show them. */
  async statement(
    tx: OrgTransaction,
    options: { lock?: boolean } = {},
  ): Promise<{ snapshot: LimitsSnapshot; balance: CreditBalance }> {
    return scoped(tx, async (db) => {
      const snapshot = await this.#load(db, tx, options.lock ?? false);
      return { snapshot, balance: await creditBalance(db, tx.orgId, snapshot.now) };
    });
  }

  /**
   * The lots with credits left that haven't ended, in the order they are used: also a frozen one, and
   * one that starts later.
   */
  async lots(tx: OrgTransaction): Promise<CreditLot[]> {
    return scoped(tx, (db) => openLots(db, tx.orgId, this.#now()));
  }

  async effect(tx: OrgTransaction): Promise<BillingAccountEffect> {
    return (await this.snapshot(tx)).effect;
  }

  async counters(tx: OrgTransaction): Promise<BillingCycleCounters> {
    return scoped(tx, async (db) => this.#counters(db, tx.orgId, await this.#load(db, tx, false)));
  }

  // Calls ----------------------------------------------------------------------------------------------

  async checkInbound(tx: OrgTransaction, input: InboundLimitInput): Promise<InboundLimitCheck> {
    return scoped(tx, async (db) => {
      const { effect, now } = await this.#load(db, tx, false);
      if (effect.suspended) return { allowed: false, reason: 'suspended' };
      const { available } = await creditBalance(db, tx.orgId, now);
      const secondsLeft = seconds(this.#callRate('inbound', input.paidBy), available);
      return secondsLeft > 0 ? { allowed: true, secondsLeft } : { allowed: false, reason: 'out_of_minutes' };
    });
  }

  /**
   * The dialer's reservation (contracts reserveOutbound). Nothing calls it yet: its caller is the dialer
   * (W2-DIAL, modules/calls/dialer, not built), and today's outbound calls hold their credits with
   * `clock`, as inbound ones do.
   */
  async reserveOutbound(tx: OrgTransaction, input: OutboundReservationInput): Promise<OutboundReservation> {
    return scoped(tx, async (db) => {
      const loaded = await this.#load(db, tx, true);
      const { effect, account, now } = loaded;
      const live = await liveCalls(db, tx.orgId);
      const earlier = live.find((call) => call.callId === input.callId);
      if ((earlier?.reservedSeconds ?? 0) > 0 || (await countedCall(db, tx.orgId, input.callId)) !== undefined) {
        return { reserved: true, seconds: RESERVED_SECONDS };
      }
      // Credits come back when the month ends; a month past its end that isn't rolled over yet is tried
      // again shortly, never at its past end (contracts Q126, Q157, Q159).
      const back = account.cycleEnd > now ? account.cycleEnd : new Date(now.getTime() + HELD_CYCLE_RETRY_MS);
      const refuse = (reason: OutboundReservationRefusal, nextAttemptAt: Date | null): OutboundReservation => ({
        reserved: false,
        reason,
        nextAttemptAt,
      });
      if (effect.suspended) return refuse('org_suspended', null);
      if (effect.outbound === 'off') return refuse('outbound_not_in_plan', null);
      if (effect.outbound === 'paused') return refuse('outbound_paused', null);
      if (
        effect.outbound === 'callbacks_and_reminders' &&
        !BILLING_CALLBACKS_AND_REMINDERS_PURPOSES.includes(input.purpose)
      ) {
        return refuse('purpose_not_in_plan', null);
      }
      const milli = creditPrice(this.#callRate('outbound', input.paidBy), RESERVED_SECONDS);
      const balance = await creditBalance(db, tx.orgId, now);
      if (milli > this.#shareLeft(loaded.month, balance.remaining, live, null)) {
        return refuse('outbound_minutes_cap', back);
      }
      if (milli > balance.available) return refuse('no_minutes_left', back);
      await db
        .insertInto('billing.live_calls')
        .values({
          org_id: tx.orgId,
          call_id: input.callId,
          direction: 'outbound',
          paid_by: input.paidBy,
          reserved_seconds: RESERVED_SECONDS,
          reserved_cycle_start: account.cycleStart,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'call_id']).doUpdateSet({
            direction: 'outbound',
            paid_by: input.paidBy,
            reserved_seconds: RESERVED_SECONDS,
            reserved_cycle_start: account.cycleStart,
          }),
        )
        .execute();
      await holdCredits(db, { orgId: tx.orgId, key: callKey(input.callId), milli, expiresAt: holdEnd(now), now });
      return { reserved: true, seconds: RESERVED_SECONDS };
    });
  }

  async clock(tx: OrgTransaction, input: CallClockInput): Promise<CallClockReading> {
    if (!Number.isFinite(input.connectedSeconds) || input.connectedSeconds < 0) {
      throw new TypeError('connectedSeconds must be a finite number of seconds, 0 or more');
    }
    return scoped(tx, async (db) => {
      const { effect, month, now } = await this.#load(db, tx, true);
      if ((await countedCall(db, tx.orgId, input.callId)) !== undefined) return { secondsLeft: 0 };
      const live = await liveCalls(db, tx.orgId);
      const earlier = live.find((call) => call.callId === input.callId);
      const used = Math.max(earlier?.connectedSeconds ?? 0, Math.ceil(input.connectedSeconds));
      const row = { direction: input.direction, paid_by: input.paidBy, connected_seconds: used };
      await db
        .insertInto('billing.live_calls')
        .values({ org_id: tx.orgId, call_id: input.callId, ...row })
        .onConflict((oc) => oc.columns(['org_id', 'call_id']).doUpdateSet(row))
        .execute();
      const rate = this.#callRate(input.direction, input.paidBy);
      const key = callKey(input.callId);
      const balance = await creditBalance(db, tx.orgId, now, key);
      const milli = Math.max(
        creditPrice(rate, used) + BILLING_CREDITS.CALL_HOLD_AHEAD_MILLI,
        creditPrice(rate, earlier?.reservedSeconds ?? 0),
      );
      await holdCredits(db, { orgId: tx.orgId, key, milli, expiresAt: holdEnd(now), now });
      if (effect.suspended) return { secondsLeft: 0 };
      let left = seconds(rate, balance.available);
      if (input.direction === 'outbound') {
        left = Math.min(left, seconds(rate, this.#shareLeft(month, balance.remaining, live, input.callId)));
      }
      return { secondsLeft: Math.max(0, left - used) };
    });
  }

  async countCall(tx: OrgTransaction, usage: CountableCallUsage): Promise<CountedCallUsage> {
    wholeNumber('billedSeconds', usage.billedSeconds);
    wholeNumber('transfersConnected', usage.transfersConnected);
    return scoped(tx, async (db) => {
      const loaded = await this.#load(db, tx, true);
      const earlier = await countedCall(db, tx.orgId, usage.callId);
      if (earlier !== undefined) return earlier;
      // Free calls, in the order rejected, unanswered, under 10 s (QUESTIONS.md Q7).
      const free: CountedCallUsage['free'] = usage.rejected
        ? 'rejected'
        : usage.direction === 'outbound' && !usage.answered
          ? 'unanswered'
          : usage.billedSeconds < BILLING_METERING.FREE_CALL_UNDER_SECONDS
            ? 'under_10_seconds'
            : null;
      await db
        .deleteFrom('billing.live_calls')
        .where('org_id', '=', tx.orgId)
        .where('call_id', '=', usage.callId)
        .execute();
      await releaseHold(db, tx.orgId, callKey(usage.callId));

      const source = { module: 'calls', id: usage.callId };
      const { vendor, paidBy, direction } = usage;
      const talk = free === null ? creditPrice(this.#callRate(direction, paidBy), usage.billedSeconds) : 0;
      const spent = { chargedMilli: 0, absorbedMilli: 0 };
      const lines: UsageLine[] = [
        {
          kind: direction === 'inbound' ? 'voice_in_seconds' : 'voice_out_seconds',
          quantity: usage.billedSeconds,
          source,
          vendor,
          paidBy,
          priceMilli: talk,
          freeReason: free,
        },
        {
          kind: 'transfers',
          quantity: usage.transfersConnected,
          source,
          vendor,
          paidBy,
          priceMilli: creditPrice(this.#catalog.rate('transfer'), usage.transfersConnected),
          freeReason: null,
        },
      ];
      for (const line of lines) {
        if (line.quantity === 0) continue;
        const cost = await this.#charge(db, tx.orgId, loaded, line);
        spent.chargedMilli += cost.chargedMilli;
        spent.absorbedMilli += cost.absorbedMilli;
      }
      const counted = free === null ? usage.billedSeconds : 0;
      const outbound = direction === 'outbound';
      await this.#addToMonth(db, tx, loaded, spent, {
        callSeconds: paidBy === 'deployment' ? counted : 0,
        ownKeySeconds: paidBy === 'org' ? counted : 0,
        outboundSeconds: outbound ? counted : 0,
        outboundMilli: outbound ? talk : 0,
        transfers: usage.transfersConnected,
      });
      await db
        .insertInto('billing.counted_calls')
        .values({
          org_id: tx.orgId,
          call_id: usage.callId,
          cycle_start: loaded.account.cycleStart,
          direction,
          paid_by: paidBy,
          transfers: usage.transfersConnected,
          free,
          billed_seconds: usage.billedSeconds,
          credits_milli: spent.chargedMilli,
          absorbed_milli: spent.absorbedMilli,
        })
        .execute();
      return {
        callId: usage.callId,
        billedSeconds: usage.billedSeconds,
        transfers: usage.transfersConnected,
        ...spent,
        free,
      };
    });
  }

  // Texts, replies and emails ---------------------------------------------------------------------------

  async checkUse(tx: OrgTransaction, input: AllowanceUseInput): Promise<AllowanceUseCheck> {
    return scoped(tx, async (db) => {
      const { effect, terms, now } = await this.#load(db, tx, false);
      if (effect.suspended) return { allowed: false, reason: 'suspended' };
      if (input.kind === 'transfer') {
        const { remaining } = await creditBalance(db, tx.orgId, now);
        const price = creditPrice(this.#catalog.rate('transfer'), 1);
        return price <= remaining ? { allowed: true } : { allowed: false, reason: 'allowance_used' };
      }
      if (!mayUse(terms, input.kind)) return { allowed: false, reason: 'plan_required' };
      return this.#useCheck(db, tx.orgId, { ...input, quantity: input.quantity ?? 1 }, null, now);
    });
  }

  async usesLeft(tx: OrgTransaction, kind: MeteredUseKind): Promise<number | null> {
    return scoped(tx, async (db) => {
      const { now } = await this.#load(db, tx, false);
      const price = this.#usePrice({ kind, quantity: 1, paidBy: 'deployment' });
      if (price === 0) return null;
      const { available } = await creditBalance(db, tx.orgId, now);
      return Math.floor(available / price);
    });
  }

  async holdUse(tx: OrgTransaction, use: MeteredUse): Promise<AllowanceUseCheck> {
    wholeNumber('quantity', use.quantity);
    return scoped(tx, async (db) => {
      const { effect, terms, now } = await this.#load(db, tx, true);
      if (effect.suspended) return { allowed: false, reason: 'suspended' };
      if ((await usageRows(db, tx.orgId, use)).length > 0) return { allowed: true };
      if (!mayUse(terms, use.kind)) return { allowed: false, reason: 'plan_required' };
      const key = useKey(use);
      const check = await this.#useCheck(db, tx.orgId, use, key, now);
      const milli = this.#usePrice(use);
      if (check.allowed && milli > 0) {
        await holdCredits(db, { orgId: tx.orgId, key, milli, expiresAt: holdEnd(now), now });
      }
      return check;
    });
  }

  async countUse(tx: OrgTransaction, use: CountableUse): Promise<CountedUse> {
    wholeNumber('quantity', use.quantity);
    return scoped(tx, async (db) => {
      const loaded = await this.#load(db, tx, true);
      const { now } = loaded;
      await releaseHold(db, tx.orgId, useKey(use));
      const rows = await usageRows(db, tx.orgId, use);
      const { usage: kind, counter, event } = USES[use.kind];
      const priceMilli = use.free === undefined ? this.#usePrice(use) : 0;
      const freeReason: FreeReason | null =
        use.free ?? (event === null ? 'not_priced' : use.paidBy === 'org' ? 'own_account' : null);
      const line = { kind, source: use.source, vendor: use.vendor, paidBy: use.paidBy, freeReason };
      const mine: keyof MonthUse = use.kind === 'text_sent' && use.paidBy === 'org' ? 'ownKeyTextSegments' : counter;

      const first = rows[0];
      if (first === undefined) {
        const cost = await this.#charge(db, tx.orgId, loaded, { ...line, quantity: use.quantity, priceMilli });
        await this.#addToMonth(db, tx, loaded, cost, { [mine]: use.quantity });
        return cost;
      }

      // Counted before: another row carries the difference.
      const before = {
        quantity: rows.reduce((sum, row) => sum + row.quantity, 0),
        chargedMilli: rows.reduce((sum, row) => sum + row.creditsMilli, 0),
        absorbedMilli: rows.reduce((sum, row) => sum + row.absorbedMilli, 0),
      };
      const total = { chargedMilli: before.chargedMilli, absorbedMilli: before.absorbedMilli };
      const quantity = use.quantity - before.quantity;
      const change = priceMilli - before.chargedMilli - before.absorbedMilli;
      if (quantity === 0 && change === 0) return total;
      const revision = rows.length + 1;
      const inMonth = first.cycleStart ?? loaded.account.cycleStart;
      let cost: CountedUse;
      if (change >= 0) {
        cost = await this.#charge(db, tx.orgId, loaded, { ...line, quantity, priceMilli: change }, revision, inMonth);
      } else {
        // What nobody paid goes first, then the credits go back to the lots they came from.
        const absorbed = Math.min(before.absorbedMilli, -change);
        const back = -change - absorbed;
        cost = { chargedMilli: -back, absorbedMilli: -absorbed };
        const row = { ...line, quantity, priceMilli: 0 };
        const usageId = await this.#record(db, tx.orgId, row, cost, now, revision, inMonth);
        await returnCredits(db, {
          orgId: tx.orgId,
          key: `usage:${usageId}`,
          milli: back,
          usageId,
          ofUsage: [...rows.map((item) => item.id), usageId],
          rateVersion: this.#catalog.rateVersion,
          now,
        });
      }
      await this.#addToMonth(db, tx, loaded, cost, { [mine]: quantity }, inMonth);
      return {
        chargedMilli: total.chargedMilli + cost.chargedMilli,
        absorbedMilli: total.absorbedMilli + cost.absorbedMilli,
      };
    });
  }

  async releaseUse(tx: OrgTransaction, use: Pick<MeteredUse, 'kind' | 'source'>): Promise<void> {
    await scoped(tx, (db) => releaseHold(db, tx.orgId, useKey(use)));
  }

  /**
   * Charges credits another product used for its own AI work (product-holds.ts) and answers how much the
   * lots gave. The caller has the lock, and gives the hold back first.
   */
  async chargeProductWork(tx: OrgTransaction, work: { id: string; milli: number }): Promise<CountedUse> {
    return scoped(tx, async (db) => {
      const loaded = await this.#load(db, tx, true);
      const cost = await this.#charge(db, tx.orgId, loaded, {
        kind: PRODUCT_WORK,
        quantity: 1,
        source: { module: 'billing', id: work.id },
        vendor: 'product',
        paidBy: 'deployment',
        priceMilli: work.milli,
        freeReason: null,
      });
      await this.#addToMonth(db, tx, loaded, cost, {});
      return cost;
    });
  }

  // Months and managed terms ----------------------------------------------------------------------------

  async rollCycle(tx: OrgTransaction): Promise<BillingCycleCounters> {
    return scoped(tx, async (db) => {
      const { account, now } = await this.#load(db, tx, true);
      if (now >= account.cycleEnd) {
        let next = nextCycle(account.cycleEnd, account.cycleAnchor);
        while (next.end <= now) next = nextCycle(next.end, account.cycleAnchor);
        await openMonth(db, tx.orgId, { ...next, currency: account.currency });
        await db
          .updateTable('billing.accounts')
          .set({ cycle_start: next.start, cycle_end: next.end })
          .where('org_id', '=', tx.orgId)
          .execute();
      }
      const after = await this.#load(db, tx, true);
      await closeEndedLots(db, tx.orgId, now);
      return this.#counters(db, tx.orgId, after);
    });
  }

  async managedTerms(tx: OrgTransaction): Promise<ManagedTerms | null> {
    return managedTermsOf((await this.snapshot(tx)).account);
  }

  async changeManagedTerms(tx: OrgTransaction, changes: ManagedTermsChanges): Promise<ManagedTerms> {
    return scoped(tx, async (db) => {
      const { account } = await this.#load(db, tx, true);
      if (account.state !== 'managed') {
        throw new DomainError('conflict', "This organization isn't on a managed plan.");
      }
      const set: { managed_allowances?: string; call_limit_seconds?: number | null; outbound?: string } = {};
      if (changes.allowances !== undefined) {
        set.managed_allowances = JSON.stringify(storedAllowances(changes.allowances));
      }
      if (changes.callLimitSeconds !== undefined) {
        if (changes.callLimitSeconds !== null) checkCallLimit(changes.callLimitSeconds);
        set.call_limit_seconds = changes.callLimitSeconds;
      }
      if (changes.outboundAllowed !== undefined) set.outbound = changes.outboundAllowed ? 'all' : 'off';
      const changed = Object.keys(set).length > 0;
      if (changed) await db.updateTable('billing.accounts').set(set).where('org_id', '=', tx.orgId).execute();
      const after = await this.#load(db, tx, true);
      if (changes.allowances !== undefined) await this.fitMonth(tx);
      if (changed) await limitsChanged(tx, after, 'managed_terms');
      const terms = managedTermsOf(after.account);
      if (terms === null) throw new Error('unreachable: the managed account was just changed');
      return terms;
    });
  }

  /**
   * Moves the month's credits to what the account's terms bring now, after an operator changed them: more
   * are added, and when they bring fewer, unused ones of the month go. The caller holds the lock.
   */
  async fitMonth(tx: OrgTransaction): Promise<void> {
    await scoped(tx, async (db) => {
      const { account, effect, terms, month, now } = await this.#load(db, tx, true);
      const milli = monthMilli(this.#catalog, account, effect, terms);
      if (milli === null || milli === month.includedMilli) return;
      const source = monthSource(account.cycleStart);
      if (milli > month.includedMilli) {
        const lots = await db
          .selectFrom('billing.credit_lots')
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where('org_id', '=', tx.orgId)
          .where(sql<boolean>`starts_with(source_key, ${source})`)
          .executeTakeFirst();
        await grantCredits(db, {
          orgId: tx.orgId,
          kind: 'plan',
          milli: milli - month.includedMilli,
          startsAt: account.cycleStart,
          expiresAt: monthLotEnd(account),
          sourceKey: `${source}:${Number(lots?.count ?? 0) + 1}`,
          now,
        });
      } else {
        await withdrawCredits(db, { orgId: tx.orgId, source, milli: month.includedMilli - milli, now });
      }
      await db
        .updateTable('billing.periods')
        .set({ included_milli: milli })
        .where('org_id', '=', tx.orgId)
        .where('cycle_start', '=', account.cycleStart)
        .execute();
    });
  }

  // The tier ------------------------------------------------------------------------------------------

  async hasFeature(tx: OrgTransaction, feature: PlanFeature): Promise<boolean> {
    return (await this.#tier(tx)).terms.features.includes(feature);
  }

  async requireFeature(tx: OrgTransaction, feature: PlanFeature): Promise<void> {
    const { terms } = await this.#tier(tx);
    if (terms.features.includes(feature)) return;
    throw featureRequired(feature, terms.name, offerOf(this.#catalog.lowestWith(feature)));
  }

  async numberKeepDays(tx: OrgTransaction): Promise<number | null> {
    const { account } = await this.#tier(tx);
    if (account?.state === 'managed') return null;
    // Whoever paid once gets the longer time, whatever ended.
    const paid = await scoped(tx, (db) =>
      db.selectFrom('billing.subscriptions').select('id').where('org_id', '=', tx.orgId).limit(1).executeTakeFirst(),
    );
    return paid === undefined ? PHONE_NUMBER_RELEASE.KEEP_DAYS_AFTER_TRIAL : PHONE_NUMBER_RELEASE.KEEP_DAYS;
  }

  async limitOf(tx: OrgTransaction, limit: PlanLimitName): Promise<number | null> {
    const { account, terms } = await this.#tier(tx);
    return account === null ? (terms.limits?.[limit] ?? null) : limitOf(account, terms, limit);
  }

  async requireRoom(tx: OrgTransaction, limit: PlanLimitName, wanted: number): Promise<void> {
    const allowed = await this.limitOf(tx, limit);
    if (allowed === null || wanted <= allowed) return;
    const { account, terms } = await this.#tier(tx);
    const sold = limit === 'phone_numbers' && account !== null && sellsNumbers(this.#catalog, account);
    const offer = sold || terms.agreed ? null : offerOf(this.#catalog.lowestWithRoom(limit, wanted));
    throw roomRequired(limit, allowed, terms.name, offer, sold);
  }

  /** The account and the terms that apply now, read only: an organization with no account yet is on Free. */
  async #tier(tx: OrgTransaction): Promise<{ account: LimitsAccount | null; terms: PlanTerms }> {
    return scoped(tx, async (db) => {
      const row = await selectAccount(db, tx.orgId, false);
      if (row === undefined) return { account: null, terms: this.#catalog.free };
      const account = parseAccount(row);
      return { account, terms: await termsAt(db, this.#catalog, account, this.#now()) };
    });
  }

  /**
   * Says that the account's terms changed, in the transaction of the change: the internal event for the
   * other modules, and `billing.plan_changed` for the organization when its tier, its price or its state is
   * another one than `before`. Answers the account as it is now. The caller holds the lock.
   */
  async announce(tx: OrgTransaction, before: LimitsSnapshot, change: LimitsChange): Promise<LimitsSnapshot> {
    const after = await this.snapshot(tx, { lock: true });
    await limitsChanged(tx, after, change);
    const { state, priceId } = after.account;
    if (before.terms.key !== after.terms.key || before.account.state !== state || before.account.priceId !== priceId) {
      await scoped(tx, async (db) => {
        const interval = priceId === null ? null : (await priceTerms(db, this.#catalog, priceId)).period;
        const data = { plan: after.terms.key, previous_plan: before.terms.key, interval, state };
        await this.#events.emit(tx, { type: 'billing.plan_changed', data });
      });
    }
    return after;
  }

  // Loading -----------------------------------------------------------------------------------------------

  /**
   * Reads the organization's account (opened as `free` when it has none), the month it names and its
   * `orgs` row; with `lock`, under the organization's lock. Credits the month brings come here, the first
   * time the account is read once they are due.
   */
  async #load(db: BillingTransaction, tx: OrgTransaction, lock: boolean): Promise<LimitsSnapshot> {
    const now = this.#now();
    const org = await db
      .selectFrom('core.orgs')
      .select(['name', 'timezone', 'operator_suspended_at', 'kit_status'])
      .where('id', '=', tx.orgId)
      .executeTakeFirst();
    if (org === undefined) throw new DomainError('not_found', 'This organization is not enabled for Voice.');
    let row = await selectAccount(db, tx.orgId, lock);
    if (row === undefined) {
      await openFreeAccount(db, tx, now);
      row = await selectAccount(db, tx.orgId, lock);
      if (row === undefined) throw new Error(`the billing account of ${tx.orgId} could not be opened`);
    }
    const account = parseAccount(row);
    const terms = await termsAt(db, this.#catalog, account, now);
    const effect = effectOf(account, terms, isSuspended(org), now);
    if (account.creditedCycle?.getTime() !== account.cycleStart.getTime()) {
      const milli = monthMilli(this.#catalog, account, effect, terms);
      if (milli !== null) {
        if (!lock) return this.#load(db, tx, true);
        await this.#bringMonth(db, tx.orgId, account, milli, now);
      } else if (account.state !== 'trial' && (await this.#keepsMonth(db, tx.orgId, account, effect, lock))) {
        return this.#load(db, tx, true);
      }
    }
    let month = await selectMonth(db, tx.orgId, account.cycleStart);
    if (month === undefined) {
      await openMonth(db, tx.orgId, { start: account.cycleStart, end: account.cycleEnd, currency: account.currency });
      month = await selectMonth(db, tx.orgId, account.cycleStart);
      if (month === undefined) throw new Error('unreachable: the month was just written');
    }
    return { account, month: parseMonth(month), effect, terms, timeZone: org.timezone, orgName: org.name, now };
  }

  /**
   * A paid month that waits for its payment: what is left of the last one stays until the payment comes,
   * or until the days of grace are over. Answers whether that takes the lock.
   */
  async #keepsMonth(
    db: BillingTransaction,
    orgId: OrgId,
    account: LimitsAccount,
    effect: BillingAccountEffect,
    lock: boolean,
  ): Promise<boolean> {
    if (account.creditedCycle === null) return false;
    const until = effect.graceEndsAt ?? monthLotEnd(account);
    const rows = await db
      .selectFrom('billing.credit_lots')
      .select('id')
      .where('org_id', '=', orgId)
      .where('kind', '=', 'plan')
      .where('remaining', '>', '0')
      .where('starts_at', '>=', account.creditedCycle)
      .where('starts_at', '<', account.cycleStart)
      .where('expires_at', '<>', until)
      .execute();
    if (rows.length === 0) return false;
    if (!lock) return true;
    await db
      .updateTable('billing.credit_lots')
      .set({ expires_at: until })
      .where('org_id', '=', orgId)
      .where(
        'id',
        'in',
        rows.map((row) => row.id),
      )
      .execute();
    return false;
  }

  /** Grants the month's credits, once, and writes off what is left of the months before it. */
  async #bringMonth(
    db: BillingTransaction,
    orgId: OrgId,
    account: LimitsAccount,
    milli: number,
    now: Date,
  ): Promise<void> {
    const { cycleStart, cycleEnd, currency } = account;
    const older = await db
      .selectFrom('billing.credit_lots')
      .select('id')
      .where('org_id', '=', orgId)
      .where('kind', '=', 'plan')
      .where('remaining', '>', '0')
      .where('starts_at', '<', cycleStart)
      .execute();
    for (const { id } of older) await closeLot(db, { orgId, lotId: id, reason: 'expire', now });
    // Ended now, so credits a late correction gives back to them stay out of the new month.
    await db
      .updateTable('billing.credit_lots')
      .set({ expires_at: now })
      .where('org_id', '=', orgId)
      .where('kind', '=', 'plan')
      .where('starts_at', '<', cycleStart)
      .where('expires_at', '>', now)
      .execute();
    const lot = await grantCredits(db, {
      orgId,
      kind: 'plan',
      milli,
      startsAt: cycleStart,
      expiresAt: monthLotEnd(account),
      sourceKey: monthSource(cycleStart),
      now,
    });
    // A year paid at once whose payment is disputed: each new month waits for the bank too.
    if (lot !== null && (await monthIsDisputed(db, orgId, cycleStart))) await freezeLots(db, [lot.id], orgId, now);
    await openMonth(db, orgId, { start: cycleStart, end: cycleEnd, currency });
    await db
      .updateTable('billing.periods')
      .set({ included_milli: sql<string>`included_milli + ${lot === null ? 0 : milli}` })
      .where('org_id', '=', orgId)
      .where('cycle_start', '=', cycleStart)
      .execute();
    await db.updateTable('billing.accounts').set({ credited_cycle: cycleStart }).where('org_id', '=', orgId).execute();
  }

  // Prices ------------------------------------------------------------------------------------------------

  #callRate(direction: Direction, paidBy: PaidBy): CreditRate {
    if (paidBy === 'org') return this.#catalog.rate('voice_own_keys');
    return this.#catalog.rate(direction === 'inbound' ? 'voice_in' : 'voice_out');
  }

  /** What a text or reply costs: nothing on the organization's own account, or when its kind has no price. */
  #usePrice(use: { kind: MeteredUseKind; quantity: number; paidBy: PaidBy }): number {
    const { event } = USES[use.kind];
    return event === null || use.paidBy === 'org' ? 0 : creditPrice(this.#catalog.rate(event), use.quantity);
  }

  async #useCheck(
    db: BillingTransaction,
    orgId: OrgId,
    use: { kind: MeteredUseKind; quantity: number; paidBy: PaidBy },
    ownHold: string | null,
    now: Date,
  ): Promise<AllowanceUseCheck> {
    if (use.kind === 'email') {
      const sent = await db
        .selectFrom('billing.usage')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('org_id', '=', orgId)
        .where('at', '>', new Date(now.getTime() - DAY_MS))
        .where('kind', '=', USES.email.usage)
        .where('free_reason', '=', 'not_priced')
        .executeTakeFirst();
      if (Number(sent?.count ?? 0) >= BILLING_CREDITS.FREE_EMAILS_PER_DAY)
        return { allowed: false, reason: 'fair_use' };
    }
    const price = this.#usePrice(use);
    if (price === 0) return { allowed: true };
    const { available } = await creditBalance(db, orgId, now, ownHold);
    return price <= available ? { allowed: true } : { allowed: false, reason: 'allowance_used' };
  }

  /** Outbound's half of the month's credits, less what outbound calls used and hold. */
  #shareLeft(month: MonthUse, remaining: number, live: readonly LiveCall[], except: CallId | null): number {
    const share = Math.floor((month.usedMilli + remaining) * SHARE_RATIO);
    return Math.max(0, share - month.outboundMilli - this.#outboundHeld(live, except));
  }

  /** What outbound calls in progress hold of that half: the reservation, or the time used when more. */
  #outboundHeld(live: readonly LiveCall[], except: CallId | null): number {
    let held = 0;
    for (const call of live) {
      if (call.callId === except || call.direction !== 'outbound') continue;
      const rate = this.#callRate('outbound', call.paidBy);
      held += creditPrice(rate, Math.max(call.reservedSeconds, call.connectedSeconds));
    }
    return held;
  }

  // Charging ----------------------------------------------------------------------------------------------

  /** Writes a use's row and takes its credits from the lots, the rest being absorbed. Under the lock. */
  async #charge(
    db: BillingTransaction,
    orgId: OrgId,
    loaded: LimitsSnapshot,
    line: UsageLine,
    revision = 1,
    inMonth = loaded.account.cycleStart,
  ): Promise<CountedUse> {
    const { now } = loaded;
    // The row is never changed, so what the lots can give is read before it is written.
    const { remaining } = await creditBalance(db, orgId, now);
    const chargedMilli = Math.min(line.priceMilli, remaining);
    const cost = { chargedMilli, absorbedMilli: line.priceMilli - chargedMilli };
    const usageId = await this.#record(db, orgId, line, cost, now, revision, inMonth);
    await useCredits(db, {
      orgId,
      key: `usage:${usageId}`,
      milli: chargedMilli,
      usageId,
      rateVersion: this.#catalog.rateVersion,
      now,
    });
    return cost;
  }

  async #record(
    db: BillingTransaction,
    orgId: OrgId,
    line: UsageLine,
    cost: CountedUse,
    now: Date,
    revision: number,
    inMonth: Date,
  ): Promise<string> {
    const row = await db
      .insertInto('billing.usage')
      .values({
        org_id: orgId,
        kind: line.kind,
        quantity: line.quantity,
        source_module: line.source.module,
        source_id: line.source.id,
        vendor: line.vendor,
        paid_by: line.paidBy,
        at: now,
        credits_milli: cost.chargedMilli,
        absorbed_milli: cost.absorbedMilli,
        rate_version: line.freeReason === null ? this.#catalog.rateVersion : null,
        free_reason: line.freeReason,
        revision,
        cycle_start: inMonth,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** Moves the month's counters by a use and raises the alerts it brings. */
  async #addToMonth(
    db: BillingTransaction,
    tx: OrgTransaction,
    loaded: LimitsSnapshot,
    cost: CountedUse,
    counts: Partial<MonthUse>,
    inMonth = loaded.account.cycleStart,
  ): Promise<void> {
    const moved = Object.entries({
      ...counts,
      usedMilli: cost.chargedMilli,
      absorbedMilli: cost.absorbedMilli,
    }).filter(([, by]) => by !== 0);
    if (moved.length === 0) return;
    await db
      .updateTable('billing.periods')
      .set(
        Object.fromEntries(
          moved.map(([name, by]) => {
            const column = MONTH_COLUMNS[name as keyof MonthUse];
            return [column, sql<string>`${sql.ref(column)} + ${by}`];
          }),
        ),
      )
      .where('org_id', '=', tx.orgId)
      .where('cycle_start', '=', inMonth)
      .execute();
    if (cost.chargedMilli > 0 && inMonth.getTime() === loaded.account.cycleStart.getTime()) {
      await this.#raiseAlerts(db, tx, loaded);
    }
  }

  async #counters(db: BillingTransaction, orgId: OrgId, loaded: LimitsSnapshot): Promise<BillingCycleCounters> {
    const { account, month, now } = loaded;
    const { remaining, held } = await creditBalance(db, orgId, now);
    const out = this.#catalog.rate('voice_out');
    const inSeconds = (milli: number): number => (out.milli === 0 ? 0 : Math.ceil((milli * out.per) / out.milli));
    const { outboundMilli, outboundSeconds: _, trialMilli: __, ...counts } = month;
    return {
      cycleStart: account.cycleStart,
      cycleEnd: account.cycleEnd,
      ...counts,
      includedMilli: monthBrought(month),
      remainingMilli: remaining,
      heldMilli: held,
      includedSeconds: seconds(out, month.usedMilli + remaining),
      outboundSeconds: inSeconds(outboundMilli),
      heldOutboundSeconds: inSeconds(this.#outboundHeld(await liveCalls(db, orgId), null)),
    };
  }

  /**
   * The month's two alerts, each once: at 80% of the month's credits, and when no credit of any kind is
   * left. The event in this transaction, and a billing.alerts row the email job sends from.
   */
  async #raiseAlerts(db: BillingTransaction, tx: OrgTransaction, loaded: LimitsSnapshot): Promise<void> {
    const { account, now } = loaded;
    const row = await selectMonth(db, tx.orgId, account.cycleStart);
    if (row === undefined) return;
    const month = parseMonth(row);
    const { usedMilli } = month;
    const includedMilli = monthBrought(month);
    const { remaining } = await creditBalance(db, tx.orgId, now);
    const data = {
      cycle: localDate(account.cycleStart, loaded.timeZone),
      allowance: 'credits',
      used: Math.floor(usedMilli / MILLI_PER_CREDIT),
      included: Math.floor(includedMilli / MILLI_PER_CREDIT),
    } as const;
    const due: Array<{ kind: string; type: 'billing.allowance_80' | 'billing.allowance_exhausted' }> = [];
    if (includedMilli > 0 && usedMilli >= includedMilli * BILLING_LIMITS.ALLOWANCE_WARNING_RATIO) {
      due.push({ kind: 'credits_80', type: 'billing.allowance_80' });
    }
    // Less than one credit pays for nothing but seconds of a call.
    if (remaining < MILLI_PER_CREDIT) due.push({ kind: 'credits_100', type: 'billing.allowance_exhausted' });
    for (const { kind, type } of due) {
      const inserted = await db
        .insertInto('billing.alerts')
        .values({
          id: newPrefixedId('balert', now.getTime()),
          org_id: tx.orgId,
          cycle_start: account.cycleStart,
          kind,
          data: JSON.stringify(data),
          emailed_at: null,
          email_outcome: null,
        })
        .onConflict((oc) => oc.columns(['org_id', 'cycle_start', 'kind']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted === undefined) continue;
      await this.#events.emit(tx, { type, data });
      await emit(tx, {
        type: ALERT_RAISED_EVENT,
        aggregateType: 'billing_alert',
        aggregateId: inserted.id,
        aggregateVersion: 1,
        occurredAt: now,
        payload: {
          alert_id: inserted.id,
          kind,
          allowance: 'credits',
          cycle_start: account.cycleStart.toISOString(),
          data,
        },
      });
    }
  }
}

// The internal events -------------------------------------------------------------------------------

/**
 * Publishes LIMITS_CHANGED_EVENT with the terms that apply after a change, in the transaction of the
 * change, as the billing module. `snapshot` is read after the change. The event's aggregate version
 * comes from emit, one past the account's newest, under the account row's lock.
 */
export async function limitsChanged(tx: OrgTransaction, snapshot: LimitsSnapshot, change: LimitsChange): Promise<void> {
  const { account, effect, terms, now } = snapshot;
  await scoped(tx, async (db) => {
    // Takes the account row's lock, so a later commit always carries a higher version (review item 29;
    // updated_at, the transaction's start, could go backwards). The event names no version: emit
    // gives it one past the newest for the account, which other billing events on it also take up.
    await db
      .updateTable('billing.accounts')
      .set({ version: sql<string>`version + 1` })
      .where('org_id', '=', tx.orgId)
      .executeTakeFirstOrThrow();
    await emit(tx, {
      type: LIMITS_CHANGED_EVENT,
      aggregateType: 'billing_account',
      aggregateId: tx.orgId,
      occurredAt: now,
      payload: {
        change,
        state: account.state,
        limits: effect.limits,
        outbound: effect.outbound,
        call_limit_seconds: effect.callLimitSeconds,
        plan: { key: terms.key, version: terms.version },
        allowances: account.managed === null ? null : storedAllowances(account.managed),
        cycle_start: account.cycleStart.toISOString(),
      },
    });
  });
}

// Rows ------------------------------------------------------------------------------------------------

interface LiveCall {
  callId: CallId;
  direction: Direction;
  paidBy: PaidBy;
  reservedSeconds: number;
  connectedSeconds: number;
}

async function liveCalls(db: BillingTransaction, orgId: OrgId): Promise<LiveCall[]> {
  const rows = await db.selectFrom('billing.live_calls').selectAll().where('org_id', '=', orgId).execute();
  return rows.map((row) => ({
    callId: row.call_id,
    direction: row.direction as Direction,
    paidBy: row.paid_by as PaidBy,
    reservedSeconds: row.reserved_seconds,
    connectedSeconds: row.connected_seconds,
  }));
}

async function countedCall(
  db: BillingTransaction,
  orgId: OrgId,
  callId: CallId,
): Promise<CountedCallUsage | undefined> {
  const row = await db
    .selectFrom('billing.counted_calls')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('call_id', '=', callId)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  return {
    callId: row.call_id,
    billedSeconds: row.billed_seconds,
    transfers: row.transfers,
    chargedMilli: Number(row.credits_milli),
    absorbedMilli: Number(row.absorbed_milli),
    free: row.free as CountedCallUsage['free'],
  };
}

/** Every row of one text, reply or email, the first count first. */
async function usageRows(db: BillingTransaction, orgId: OrgId, use: Pick<MeteredUse, 'kind' | 'source'>) {
  const rows = await db
    .selectFrom('billing.usage')
    .select(['id', 'quantity', 'credits_milli', 'absorbed_milli', 'cycle_start'])
    .where('org_id', '=', orgId)
    .where('source_module', '=', use.source.module)
    .where('source_id', '=', use.source.id)
    .where('kind', '=', USES[use.kind].usage)
    .orderBy('revision')
    .execute();
  return rows.map((row) => ({
    id: row.id,
    quantity: Number(row.quantity),
    creditsMilli: Number(row.credits_milli),
    absorbedMilli: Number(row.absorbed_milli),
    cycleStart: row.cycle_start,
  }));
}

/** Whether the account may buy phone numbers beside its tier now. */
const sellsNumbers = (catalog: Catalog, account: LimitsAccount): boolean =>
  account.state === 'active' && account.priceId !== null && catalog.extraNumber(account.currency) !== undefined;

const offerOf = (terms: PlanTerms | undefined): PlanOffer | null =>
  terms === undefined ? null : { key: terms.key, name: terms.name };

/** Whether the tier has what this kind of use needs. */
function mayUse(terms: PlanTerms, kind: MeteredUseKind): boolean {
  const feature = USE_FEATURES[kind];
  return feature === undefined || terms.features.includes(feature);
}

const callKey = (callId: CallId): string => `call:${callId}`;
const useKey = (use: Pick<MeteredUse, 'kind' | 'source'>): string =>
  `${use.kind}:${use.source.module}:${use.source.id}`;
const holdEnd = (now: Date): Date => new Date(now.getTime() + BILLING_CREDITS.HOLD_MS);

/** What names a month's credits among the lots; more of the same month add `:2` and so on. */
const monthSource = (cycleStart: Date): string => `cycle:${cycleStart.toISOString()}`;
const monthLotEnd = (account: LimitsAccount): Date =>
  new Date(account.cycleEnd.getTime() + BILLING_CREDITS.LATE_PAYMENT_MS);

/** The whole seconds of a call that `milli` pays for; a price of 0 leaves only the call's own limit. */
function seconds(rate: CreditRate, milli: number): number {
  return Math.min(unitsFor(rate, milli), Number.MAX_SAFE_INTEGER);
}

function wholeNumber(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} must be a whole number, 0 or more`);
}
