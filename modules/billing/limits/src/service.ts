// BillingLimits on the Voice database (W1-LIM; design 14.4 "What counts", 14.5; contracts
// src/domains/billing-limits.ts). Every method runs in the organization's transaction it is given and
// reads and moves only that organization's rows (forced row-level security does the rest).
//
// - The account (billing.accounts) is opened lazily as `free` the first time any method reads it,
//   its first cycle starting then (contracts Q253). Only the operator's PUT and DELETE
//   /v1/ops/billing/accounts/{org}/managed (routes.ts), and later the provider's webhooks, change it.
// - Every method that writes takes the organization's lock first: `SELECT … FOR UPDATE` on its
//   account row. Reservations made at the same time are so decided one after the other, on one
//   balance (contracts Q117, Q127). Methods that only read take no lock.
// - The counters (billing.periods) move only in countCall and countTextSegments. Calls in progress
//   (billing.live_calls) hold their reservation or their latest reading, whichever is larger, until
//   countCall settles them (14.5).
// - No method but rollCycle moves to another cycle: they read and count into the cycle the account
//   names, also past its end (contracts Q159, Q236).
// - The allowance and cap events go through the EventSink in the same transaction as the count that
//   causes them, each at most once per cycle (billing.alerts); the emails go from a job (alerts.ts).

import {
  type AllowanceUseCheck,
  type AllowanceUseInput,
  BILLING_CALLBACKS_AND_REMINDERS_PURPOSES,
  BILLING_LIMITS,
  BILLING_METERING,
  type BillingAccountEffect,
  type BillingAccountState,
  type BillingCycleCounters,
  type BillingLimits,
  type BillingOutboundAccess,
  type CallClockInput,
  type CallClockReading,
  type CallId,
  type CountableCallUsage,
  type CountableTextSegments,
  type CountedCallUsage,
  DomainError,
  type EventSink,
  type InboundLimitCheck,
  type InboundLimitInput,
  type ManagedAllowances,
  type ManagedTerms,
  type ManagedTermsChanges,
  type OrgTransaction,
  OUTBOUND_CAPS,
  OUTBOUND_DIALING,
  type OutboundReservation,
  type OutboundReservationInput,
  type OutboundReservationRefusal,
  type PaidBy,
  PLAN_CALL_LIMIT_SECONDS,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { emit } from '@devresponse/voice-db';
import { sql, type Transaction } from 'kysely';
import { addMonths, DEFAULT_CURRENCY, FREE_PLAN, type LimitsAllowances, localDate, nextCycle } from './plans.ts';
import { type LimitsDatabase, type StoredAllowances, type StoredOveragePrices, scoped } from './tables.ts';

const DAY_MS = 86_400_000;
const GRACE_MS = BILLING_LIMITS.PAST_DUE_GRACE_DAYS * DAY_MS;
const RESERVED_SECONDS = OUTBOUND_DIALING.RESERVED_SECONDS;
const OVERAGE_UNIT_SECONDS = BILLING_METERING.OVERAGE_UNIT_SECONDS;
const SHARE_RATIO = OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO;

/**
 * The short delay after now that a reservation refused for the minutes answers once its cycle has
 * ended and isn't rolled over yet (OutboundReservation.nextAttemptAt; contracts Q157, Q159): 60 s,
 * the reference mayCall's for `outbound_minutes_cap`, within the 15 minutes MayCall step 6 allows.
 * The job rolls an ended cycle within minutes, so the dialer finds the new cycle soon after.
 */
export const HELD_CYCLE_RETRY_MS = 60_000;

/** The internal event of an account's terms changing (billing.outbox; db/README.md, "Events"). */
export const LIMITS_CHANGED_EVENT = 'billing.limits.changed.v1';

/** The internal event of an allowance or cap alert, once per cycle and kind (billing.outbox). */
export const ALERT_RAISED_EVENT = 'billing.alert.raised.v1';

/** What changed an account's terms: the operator's PUT or DELETE, or changeManagedTerms. */
export type LimitsChange = 'managed_put' | 'managed_terms' | 'managed_ended';

/** The account row, parsed. */
export interface LimitsAccount {
  state: BillingAccountState;
  currency: string;
  cycleStart: Date;
  cycleEnd: Date;
  cycleAnchor: Date;
  capMinor: number | null;
  managed: ManagedAllowances | null;
  plan: ManagedAllowances | null;
  prices: { perMinute: number; perTextSegment: number; perTransfer: number } | null;
  callLimitSeconds: number | null;
  outbound: Exclude<BillingOutboundAccess, 'paused'>;
  overageAllowed: boolean;
  pastDueSince: Date | null;
  paidUntil: Date | null;
  priceId: string | null;
}

/** The current cycle's counted usage (billing.periods), as numbers. */
export interface LimitsUsed {
  allowanceSeconds: number;
  overageSeconds: number;
  ownKeySeconds: number;
  outboundSeconds: number;
  textSegments: number;
  ownKeyTextSegments: number;
  transfers: number;
}

interface LiveCall {
  callId: CallId;
  direction: 'inbound' | 'outbound';
  paidBy: PaidBy;
  reservedSeconds: number;
  /** The cycle whose periods row counts the reservation; null with none. */
  reservedCycleStart: Date | null;
  connectedSeconds: number;
}

/** What the account may still use now. */
interface Balance {
  includedSeconds: number;
  allowanceLeft: number;
  /** What the cap still allows past the allowance, in whole overage minutes' seconds; Infinity for no limit, 0 without overage. */
  capRoom: number;
  /** Outbound's share of the included seconds (14.4: at most 50%). */
  shareSeconds: number;
}

/** Everything one method reads, at the service's clock. */
export interface LimitsSnapshot {
  account: LimitsAccount;
  used: LimitsUsed;
  effect: BillingAccountEffect;
  allowances: LimitsAllowances;
  /** Unit prices that apply now: none on Free limits (14.5). */
  prices: LimitsAccount['prices'];
  timeZone: string;
  now: Date;
}

interface Loaded extends LimitsSnapshot {
  live: LiveCall[];
  balance: Balance;
}

export interface BillingLimitsServiceOptions {
  /** W1-EVT's `events` service: the allowance and cap events (14.5; contracts Q35). */
  events: EventSink<OrgTransaction>;
  /** The clock (`Services.now`). Default: the system's. */
  now?: () => Date;
  /** The Free plan's allowances (14.3). Default FREE_PLAN (QUESTIONS.md Q5). */
  freePlan?: LimitsAllowances;
}

type Db = Transaction<LimitsDatabase>;

/** BillingLimits on Postgres (W1-LIM). One per process: it holds no state of its own. */
export class BillingLimitsService implements BillingLimits {
  readonly #events: EventSink<OrgTransaction>;
  readonly #now: () => Date;
  readonly #free: LimitsAllowances;

  constructor(options: BillingLimitsServiceOptions) {
    this.#events = options.events;
    this.#now = options.now ?? (() => new Date());
    this.#free = { ...(options.freePlan ?? FREE_PLAN) };
  }

  /** The Free plan this service applies (14.3). */
  get freePlan(): LimitsAllowances {
    return { ...this.#free };
  }

  async effect(tx: OrgTransaction): Promise<BillingAccountEffect> {
    return (await this.#load(tx, false)).effect;
  }

  async counters(tx: OrgTransaction): Promise<BillingCycleCounters> {
    return countersOf(await this.#load(tx, false));
  }

  async checkInbound(tx: OrgTransaction, input: InboundLimitInput): Promise<InboundLimitCheck> {
    const loaded = await this.#load(tx, false);
    const { effect, balance } = loaded;
    if (effect.suspended) return { allowed: false, reason: 'suspended' };
    if (input.paidBy === 'org' || balance.capRoom === Number.POSITIVE_INFINITY)
      return { allowed: true, secondsLeft: null };
    const left = balance.allowanceLeft + balance.capRoom - balanceHeld(loaded.live, null);
    if (left > 0) return { allowed: true, secondsLeft: left };
    return { allowed: false, reason: effect.overageAllowed ? 'cap_reached' : 'out_of_minutes' };
  }

  /**
   * The dialer's reservation (14.5 "Dialer (outbound)"). Nothing calls it yet: its caller is the
   * dialer, W2-DIAL (Wave 2, modules/calls/dialer, not built), and today's outbound calls are placed
   * without one. It stays, with the contract suite's tests, for that dialer.
   */
  async reserveOutbound(tx: OrgTransaction, input: OutboundReservationInput): Promise<OutboundReservation> {
    return scoped(tx, async (db) => {
      const loaded = await this.#load(tx, true);
      const { effect, balance, account, used, live, now } = loaded;
      const earlier = live.find((call) => call.callId === input.callId);
      if ((earlier !== undefined && earlier.reservedSeconds > 0) || (await this.#counted(db, tx, input.callId))) {
        return { reserved: true, seconds: RESERVED_SECONDS };
      }
      // The minutes come back when the cycle ends; a cycle past its end that isn't rolled over yet is
      // tried again shortly, never at its past end (contracts Q126, Q157, Q159).
      const minutesBack =
        account.cycleEnd.getTime() > now.getTime() ? account.cycleEnd : new Date(now.getTime() + HELD_CYCLE_RETRY_MS);
      const refuse = (reason: OutboundReservationRefusal, untilMinutesBack: boolean): OutboundReservation => ({
        reserved: false,
        reason,
        nextAttemptAt: untilMinutesBack ? minutesBack : null,
      });
      if (effect.suspended) return refuse('org_suspended', false);
      if (effect.outbound === 'off') return refuse('outbound_not_in_plan', false);
      if (effect.outbound === 'paused') return refuse('outbound_paused', false);
      if (
        effect.outbound === 'callbacks_and_reminders' &&
        !BILLING_CALLBACKS_AND_REMINDERS_PURPOSES.includes(input.purpose)
      ) {
        return refuse('purpose_not_in_plan', false);
      }
      if (used.outboundSeconds + outboundHeld(live, null) + RESERVED_SECONDS > balance.shareSeconds) {
        return refuse('outbound_minutes_cap', true);
      }
      if (input.paidBy === 'deployment' && balance.capRoom !== Number.POSITIVE_INFINITY) {
        const left = balance.allowanceLeft + balance.capRoom - balanceHeld(live, null);
        if (left < RESERVED_SECONDS)
          return refuse(effect.overageAllowed ? 'spending_cap_reached' : 'no_minutes_left', true);
      }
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
      await db
        .updateTable('billing.periods')
        .set({ reserved_seconds: sql<string>`reserved_seconds + ${RESERVED_SECONDS}` })
        .where('cycle_start', '=', account.cycleStart)
        .execute();
      return { reserved: true, seconds: RESERVED_SECONDS };
    });
  }

  async clock(tx: OrgTransaction, input: CallClockInput): Promise<CallClockReading> {
    return scoped(tx, async (db) => {
      if (!Number.isFinite(input.connectedSeconds) || input.connectedSeconds < 0) {
        throw new TypeError('connectedSeconds must be a finite number of seconds, 0 or more');
      }
      const loaded = await this.#load(tx, true);
      if (await this.#counted(db, tx, input.callId)) return { secondsLeft: 0 };
      const { effect, balance, used: counted, live } = loaded;
      const earlier = live.find((call) => call.callId === input.callId);
      const used = Math.max(earlier?.connectedSeconds ?? 0, Math.ceil(input.connectedSeconds));
      await db
        .insertInto('billing.live_calls')
        .values({
          org_id: tx.orgId,
          call_id: input.callId,
          direction: input.direction,
          paid_by: input.paidBy,
          connected_seconds: used,
        })
        .onConflict((oc) =>
          oc
            .columns(['org_id', 'call_id'])
            .doUpdateSet({ direction: input.direction, paid_by: input.paidBy, connected_seconds: used }),
        )
        .execute();
      if (effect.suspended) return { secondsLeft: 0 };
      const balanceLeft =
        input.paidBy === 'org' || balance.capRoom === Number.POSITIVE_INFINITY
          ? null
          : balance.allowanceLeft + balance.capRoom - balanceHeld(live, input.callId) - used;
      if (input.direction === 'inbound') return { secondsLeft: balanceLeft === null ? null : Math.max(0, balanceLeft) };
      const shareLeft = balance.shareSeconds - counted.outboundSeconds - outboundHeld(live, input.callId) - used;
      return { secondsLeft: Math.max(0, balanceLeft === null ? shareLeft : Math.min(shareLeft, balanceLeft)) };
    });
  }

  async countCall(tx: OrgTransaction, usage: CountableCallUsage): Promise<CountedCallUsage> {
    return scoped(tx, async (db) => {
      const loaded = await this.#load(tx, true);
      const earlier = await db
        .selectFrom('billing.counted_calls')
        .selectAll()
        .where('call_id', '=', usage.callId)
        .executeTakeFirst();
      if (earlier !== undefined) {
        return {
          callId: earlier.call_id,
          allowanceSeconds: earlier.allowance_seconds,
          overageSeconds: earlier.overage_seconds,
          ownKeySeconds: earlier.own_key_seconds,
          transfers: earlier.transfers,
          free: earlier.free as CountedCallUsage['free'],
        };
      }
      wholeNumber('billedSeconds', usage.billedSeconds);
      wholeNumber('transfersConnected', usage.transfersConnected);
      const { account, balance, used } = loaded;
      // 14.4: free calls, in the order rejected, unanswered, under 10 s (QUESTIONS.md Q7).
      const free: CountedCallUsage['free'] = usage.rejected
        ? 'rejected'
        : usage.direction === 'outbound' && !usage.answered
          ? 'unanswered'
          : usage.billedSeconds < BILLING_METERING.FREE_CALL_UNDER_SECONDS
            ? 'under_10_seconds'
            : null;
      const result: CountedCallUsage = {
        callId: usage.callId,
        allowanceSeconds: 0,
        overageSeconds: 0,
        ownKeySeconds: 0,
        transfers: usage.transfersConnected,
        free,
      };
      let outbound = 0;
      if (free === null) {
        const seconds = usage.billedSeconds;
        if (usage.paidBy === 'org') {
          result.ownKeySeconds = seconds;
        } else {
          let draw = Math.min(seconds, balance.allowanceLeft);
          if (usage.direction === 'outbound')
            draw = Math.min(draw, Math.max(0, balance.shareSeconds - used.outboundSeconds));
          result.allowanceSeconds = draw;
          result.overageSeconds = seconds - draw;
        }
        if (usage.direction === 'outbound') outbound = seconds;
      }
      const settled = loaded.live.find((call) => call.callId === usage.callId);
      await db.deleteFrom('billing.live_calls').where('call_id', '=', usage.callId).execute();
      const after: LimitsUsed = {
        ...used,
        allowanceSeconds: used.allowanceSeconds + result.allowanceSeconds,
        overageSeconds: used.overageSeconds + result.overageSeconds,
        ownKeySeconds: used.ownKeySeconds + result.ownKeySeconds,
        outboundSeconds: used.outboundSeconds + outbound,
        transfers: used.transfers + result.transfers,
      };
      await db
        .updateTable('billing.periods')
        .set({
          used_seconds: after.allowanceSeconds,
          overage_seconds: after.overageSeconds,
          own_key_seconds: after.ownKeySeconds,
          outbound_seconds: after.outboundSeconds,
          transfers: after.transfers,
          included_seconds: balance.includedSeconds,
          overage_minor: pricedOverage(loaded, after),
        })
        .where('cycle_start', '=', account.cycleStart)
        .execute();
      // The reservation comes off the cycle that counted it, which a rollover since has ended
      // (review item 33); the call's seconds count in the current one.
      if (settled !== undefined && settled.reservedSeconds > 0 && settled.reservedCycleStart !== null) {
        await db
          .updateTable('billing.periods')
          .set({ reserved_seconds: sql<string>`greatest(0, reserved_seconds - ${settled.reservedSeconds})` })
          .where('cycle_start', '=', settled.reservedCycleStart)
          .execute();
      }
      await db
        .insertInto('billing.counted_calls')
        .values({
          org_id: tx.orgId,
          call_id: usage.callId,
          cycle_start: account.cycleStart,
          direction: usage.direction,
          paid_by: usage.paidBy,
          allowance_seconds: result.allowanceSeconds,
          overage_seconds: result.overageSeconds,
          own_key_seconds: result.ownKeySeconds,
          transfers: result.transfers,
          free,
        })
        .execute();
      await this.#raiseAlerts(tx, loaded, after);
      return result;
    });
  }

  async checkUse(tx: OrgTransaction, input: AllowanceUseInput): Promise<AllowanceUseCheck> {
    if (input.kind !== 'text_segment' && input.kind !== 'transfer') {
      throw new TypeError('checkUse is asked about a text_segment or a transfer');
    }
    const loaded = await this.#load(tx, false);
    const { effect, allowances, used, prices, account } = loaded;
    if (effect.suspended) return { allowed: false, reason: 'suspended' };
    if (input.kind === 'text_segment' && input.paidBy === 'org') return { allowed: true };
    const text = input.kind === 'text_segment';
    const count = text ? used.textSegments : used.transfers;
    if (count < (text ? allowances.textSegments : allowances.transfers)) return { allowed: true };
    if (!effect.overageAllowed) return { allowed: false, reason: 'allowance_used' };
    if (account.capMinor === null || prices === null) return { allowed: true };
    // BL-8: the cap is on all of the cycle's overage, priced as 14.4 rates it (contracts Q130).
    const price = text ? prices.perTextSegment : prices.perTransfer;
    if (pricedOverage(loaded, used) + price > account.capMinor) return { allowed: false, reason: 'cap_reached' };
    return { allowed: true };
  }

  async rollCycle(tx: OrgTransaction): Promise<BillingCycleCounters> {
    return scoped(tx, async (db) => {
      const loaded = await this.#load(tx, true);
      const { account, now } = loaded;
      if (now.getTime() < account.cycleEnd.getTime()) return countersOf(loaded);
      let start = account.cycleEnd;
      let end = nextEnd(start, account.cycleAnchor);
      while (end.getTime() <= now.getTime()) {
        start = end;
        end = nextEnd(start, account.cycleAnchor);
      }
      await db
        .insertInto('billing.periods')
        .values({
          org_id: tx.orgId,
          cycle_start: start,
          cycle_end: end,
          included_seconds: loaded.balance.includedSeconds,
          currency: account.currency,
        })
        .onConflict((oc) => oc.columns(['org_id', 'cycle_start']).doNothing())
        .execute();
      await db.updateTable('billing.accounts').set({ cycle_start: start, cycle_end: end }).execute();
      return countersOf(await this.#load(tx, false));
    });
  }

  async countTextSegments(tx: OrgTransaction, input: CountableTextSegments): Promise<void> {
    return scoped(tx, async (db) => {
      wholeNumber('segments', input.segments);
      if (typeof input.carrierMessageId !== 'string' || input.carrierMessageId.length === 0) {
        throw new TypeError('carrierMessageId must be the carrier ID of the text');
      }
      const loaded = await this.#load(tx, true);
      const earlier = await db
        .selectFrom('billing.text_counts')
        .select(['segments', 'paid_by', 'cycle_start'])
        .where('carrier_message_id', '=', input.carrierMessageId)
        .executeTakeFirst();
      if (earlier !== undefined && earlier.cycle_start.getTime() !== loaded.account.cycleStart.getTime()) {
        await this.#recountEnded(db, earlier, input);
        return;
      }
      const after: LimitsUsed = { ...loaded.used };
      const move = (paidBy: PaidBy, segments: number): void => {
        const counter = paidBy === 'org' ? 'ownKeyTextSegments' : 'textSegments';
        after[counter] = Math.max(0, after[counter] + segments);
      };
      if (earlier !== undefined) move(earlier.paid_by as PaidBy, -earlier.segments);
      move(input.paidBy, input.segments);
      await db
        .insertInto('billing.text_counts')
        .values({
          org_id: tx.orgId,
          carrier_message_id: input.carrierMessageId,
          segments: input.segments,
          paid_by: input.paidBy,
          cycle_start: loaded.account.cycleStart,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'carrier_message_id']).doUpdateSet({ segments: input.segments, paid_by: input.paidBy }),
        )
        .execute();
      await db
        .updateTable('billing.periods')
        .set({
          sms_segments: after.textSegments,
          own_key_sms_segments: after.ownKeyTextSegments,
          overage_minor: pricedOverage(loaded, after),
        })
        .where('cycle_start', '=', loaded.account.cycleStart)
        .execute();
      await this.#raiseAlerts(tx, loaded, after);
    });
  }

  async managedTerms(tx: OrgTransaction): Promise<ManagedTerms | null> {
    return termsOf((await this.#load(tx, false)).account);
  }

  async changeManagedTerms(tx: OrgTransaction, changes: ManagedTermsChanges): Promise<ManagedTerms> {
    return scoped(tx, async (db) => {
      const { account } = await this.#load(tx, true);
      if (account.state !== 'managed' || account.managed === null) {
        throw new DomainError('conflict', "This organization isn't on a managed plan.");
      }
      const set: { managed_allowances?: string; call_limit_seconds?: number | null; outbound?: string } = {};
      if (changes.allowances !== undefined)
        set.managed_allowances = JSON.stringify(storedAllowances(changes.allowances));
      if (changes.callLimitSeconds !== undefined) {
        if (changes.callLimitSeconds !== null) checkCallLimit(changes.callLimitSeconds);
        set.call_limit_seconds = changes.callLimitSeconds;
      }
      if (changes.outboundAllowed === false) set.outbound = 'off';
      if (changes.outboundAllowed === true && account.outbound === 'off') set.outbound = 'all';
      const changed = Object.keys(set).length > 0;
      if (changed) await db.updateTable('billing.accounts').set(set).execute();
      const after = await this.#load(tx, false);
      if (changed) await limitsChanged(tx, after, 'managed_terms');
      const terms = termsOf(after.account);
      if (terms === null) throw new Error('unreachable: the managed account was just changed');
      return terms;
    });
  }

  /** The account, its cycle and what the effect allows now, for the operator's routes (routes.ts). */
  async snapshot(tx: OrgTransaction, options: { lock?: boolean } = {}): Promise<LimitsSnapshot> {
    return this.#load(tx, options.lock ?? false);
  }

  /** The clock the service answers by. */
  now(): Date {
    return this.#now();
  }

  /** Whether the call was counted already: it answers 0 on the clock and holds no new reservation. */
  async #counted(db: Db, _tx: OrgTransaction, callId: CallId): Promise<boolean> {
    const row = await db
      .selectFrom('billing.counted_calls')
      .select('call_id')
      .where('call_id', '=', callId)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * A later count of a text whose segments an ended cycle counts (review item 33): that cycle's
   * counters move by the difference and the text stays in it; the current cycle is untouched. The
   * ended cycle's overage_minor and alerts stay as they were when it ended.
   */
  async #recountEnded(
    db: Db,
    earlier: { segments: number; paid_by: string; cycle_start: Date },
    input: CountableTextSegments,
  ): Promise<void> {
    const delta = { textSegments: 0, ownKeyTextSegments: 0 };
    delta[earlier.paid_by === 'org' ? 'ownKeyTextSegments' : 'textSegments'] -= earlier.segments;
    delta[input.paidBy === 'org' ? 'ownKeyTextSegments' : 'textSegments'] += input.segments;
    await db
      .updateTable('billing.text_counts')
      .set({ segments: input.segments, paid_by: input.paidBy })
      .where('carrier_message_id', '=', input.carrierMessageId)
      .execute();
    await db
      .updateTable('billing.periods')
      .set({
        sms_segments: sql<string>`greatest(0, sms_segments + ${delta.textSegments})`,
        own_key_sms_segments: sql<string>`greatest(0, own_key_sms_segments + ${delta.ownKeyTextSegments})`,
      })
      .where('cycle_start', '=', earlier.cycle_start)
      .execute();
  }

  /**
   * Reads the organization's account (opened as `free` when it has none), the cycle it names, its
   * calls in progress and its `orgs` row; with `lock`, under the organization's lock.
   */
  async #load(tx: OrgTransaction, lock: boolean): Promise<Loaded> {
    return scoped(tx, (db) => this.#loadIn(db, tx, lock));
  }

  async #loadIn(db: Db, tx: OrgTransaction, lock: boolean): Promise<Loaded> {
    const now = this.#now();
    const org = await db
      .selectFrom('core.orgs')
      .select(['timezone', 'operator_suspended_at', 'kit_status'])
      .where('id', '=', tx.orgId)
      .executeTakeFirst();
    if (org === undefined) throw new DomainError('not_found', 'This organization is not enabled for Voice.');
    let row = await selectAccount(db, lock);
    if (row === undefined) {
      await openFreeAccount(db, tx, now, this.#free);
      row = await selectAccount(db, lock);
      if (row === undefined) throw new Error(`the billing account of ${tx.orgId} could not be opened`);
    }
    const account = parseAccount(row);
    let period = await selectPeriod(db, account.cycleStart);
    if (period === undefined) {
      // A cycle the account names always has its row; one written by hand without it gets it here.
      await insertPeriod(db, tx, account, 0);
      period = await selectPeriod(db, account.cycleStart);
      if (period === undefined) throw new Error('unreachable: the cycle row was just written');
    }
    const used: LimitsUsed = {
      allowanceSeconds: Number(period.used_seconds),
      overageSeconds: Number(period.overage_seconds),
      ownKeySeconds: Number(period.own_key_seconds),
      outboundSeconds: Number(period.outbound_seconds),
      textSegments: Number(period.sms_segments),
      ownKeyTextSegments: Number(period.own_key_sms_segments),
      transfers: Number(period.transfers),
    };
    const suspended =
      org.operator_suspended_at !== null || org.kit_status === 'suspended' || org.kit_status === 'deleted';
    const effect = effectOf(account, suspended, now, this.#free.callLimitSeconds);
    const allowances = allowancesOf(account, effect, this.#free);
    const prices = effect.limits === 'free' ? null : account.prices;
    const live = (await db.selectFrom('billing.live_calls').selectAll().execute()).map(
      (call): LiveCall => ({
        callId: call.call_id,
        direction: call.direction as LiveCall['direction'],
        paidBy: call.paid_by as PaidBy,
        reservedSeconds: call.reserved_seconds,
        reservedCycleStart: call.reserved_cycle_start,
        connectedSeconds: call.connected_seconds,
      }),
    );
    const snapshot: LimitsSnapshot = { account, used, effect, allowances, prices, timeZone: org.timezone, now };
    return { ...snapshot, live, balance: balanceOf(snapshot) };
  }

  /**
   * The 80% and 100% alerts of each allowance and the cap alert (14.5; contracts Q35), each once per
   * cycle: the event in this transaction, and a billing.alerts row the email job sends from.
   */
  async #raiseAlerts(tx: OrgTransaction, loaded: Loaded, after: LimitsUsed): Promise<void> {
    return scoped(tx, async (db) => {
      const cycle = localDate(loaded.account.cycleStart, loaded.timeZone);
      const due: Array<{
        kind: string;
        /** The allowance the alert is about, or null for the spending cap. */
        allowance: 'voice' | 'text_segments' | 'transfers' | null;
        event: Parameters<EventSink<OrgTransaction>['emit']>[1];
      }> = [];
      const allowanceAlerts = [
        { allowance: 'voice', used: after.allowanceSeconds, included: loaded.allowances.voiceMinutes * 60 },
        { allowance: 'text_segments', used: after.textSegments, included: loaded.allowances.textSegments },
        { allowance: 'transfers', used: after.transfers, included: loaded.allowances.transfers },
      ] as const;
      for (const { allowance, used, included } of allowanceAlerts) {
        // An allowance of 0 has nothing to warn about (QUESTIONS.md Q8).
        if (included <= 0) continue;
        const data = { cycle, allowance, used, included };
        if (used >= included * BILLING_LIMITS.ALLOWANCE_WARNING_RATIO) {
          due.push({ kind: `${allowance}_80`, allowance, event: { type: 'billing.allowance_80', data } });
        }
        if (used >= included * BILLING_LIMITS.ALLOWANCE_EXHAUSTED_RATIO) {
          due.push({ kind: `${allowance}_100`, allowance, event: { type: 'billing.allowance_exhausted', data } });
        }
      }
      if (capReached(loaded, after)) {
        const currency = loaded.account.currency;
        due.push({
          kind: 'cap_reached',
          allowance: null,
          event: {
            type: 'billing.cap_reached',
            data: {
              cycle,
              cap: { amount_minor: loaded.account.capMinor ?? 0, currency },
              overage: { amount_minor: pricedOverage(loaded, after), currency },
            },
          },
        });
      }
      if (due.length === 0) return;
      for (const alert of due) {
        const inserted = await db
          .insertInto('billing.alerts')
          .values({
            id: newPrefixedId('balert', loaded.now.getTime()),
            org_id: tx.orgId,
            cycle_start: loaded.account.cycleStart,
            kind: alert.kind,
            data: JSON.stringify(alert.event.data),
          })
          .onConflict((oc) => oc.columns(['org_id', 'cycle_start', 'kind']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (inserted === undefined) continue;
        await this.#events.emit(tx, alert.event);
        await emit(tx, {
          type: ALERT_RAISED_EVENT,
          aggregateType: 'billing_alert',
          aggregateId: inserted.id,
          aggregateVersion: 1,
          occurredAt: loaded.now,
          payload: {
            alert_id: inserted.id,
            kind: alert.kind,
            allowance: alert.allowance,
            cycle_start: loaded.account.cycleStart.toISOString(),
            data: alert.event.data,
          },
        });
      }
    });
  }
}

// The internal events -------------------------------------------------------------------------------

/**
 * Publishes LIMITS_CHANGED_EVENT with the terms that apply after a change, in the transaction of the
 * change, as the billing module. `snapshot` is read after the change. The event's aggregate version
 * comes from emit, one past the account's newest, under the account row's lock.
 */
export async function limitsChanged(tx: OrgTransaction, snapshot: LimitsSnapshot, change: LimitsChange): Promise<void> {
  const { account, effect, allowances, now } = snapshot;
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
        outbound: account.outbound,
        overage_allowed: account.overageAllowed,
        call_limit_seconds: effect.callLimitSeconds,
        allowances: {
          voice_minutes: allowances.voiceMinutes,
          text_segments: allowances.textSegments,
          transfers: allowances.transfers,
          phone_numbers: allowances.phoneNumbers,
        },
        cycle_start: account.cycleStart.toISOString(),
      },
    });
  });
}

// Reading and writing rows --------------------------------------------------------------------------

function selectAccount(db: Db, lock: boolean) {
  const query = db.selectFrom('billing.accounts').selectAll();
  return (lock ? query.forUpdate() : query).executeTakeFirst();
}

function selectPeriod(db: Db, cycleStart: Date) {
  return db.selectFrom('billing.periods').selectAll().where('cycle_start', '=', cycleStart).executeTakeFirst();
}

/** Opens the organization's account as `free`, its first cycle starting now (contracts Q253). */
async function openFreeAccount(db: Db, tx: OrgTransaction, now: Date, free: LimitsAllowances): Promise<void> {
  const end = addMonths(now, 1);
  const inserted = await db
    .insertInto('billing.accounts')
    .values({
      org_id: tx.orgId,
      state: 'free',
      currency: DEFAULT_CURRENCY,
      cycle_start: now,
      cycle_end: end,
      cycle_anchor: now,
      cap_minor: null,
      managed_allowances: null,
      plan_allowances: null,
      overage_prices: null,
      call_limit_seconds: null,
      past_due_since: null,
      paid_until: null,
      price_id: null,
      provider: null,
      provider_customer_id: null,
      provider_subscription_id: null,
    })
    .onConflict((oc) => oc.column('org_id').doNothing())
    .returning('org_id')
    .executeTakeFirst();
  if (inserted === undefined) return;
  await db
    .insertInto('billing.periods')
    .values({
      org_id: tx.orgId,
      cycle_start: now,
      cycle_end: end,
      included_seconds: free.voiceMinutes * 60,
      currency: DEFAULT_CURRENCY,
    })
    .onConflict((oc) => oc.columns(['org_id', 'cycle_start']).doNothing())
    .execute();
}

async function insertPeriod(
  db: Db,
  tx: OrgTransaction,
  account: LimitsAccount,
  includedSeconds: number,
): Promise<void> {
  await db
    .insertInto('billing.periods')
    .values({
      org_id: tx.orgId,
      cycle_start: account.cycleStart,
      cycle_end: account.cycleEnd,
      included_seconds: includedSeconds,
      currency: account.currency,
    })
    .onConflict((oc) => oc.columns(['org_id', 'cycle_start']).doNothing())
    .execute();
}

type AccountRow = NonNullable<Awaited<ReturnType<typeof selectAccount>>>;

function parseAccount(row: AccountRow): LimitsAccount {
  return {
    state: row.state as BillingAccountState,
    currency: row.currency,
    cycleStart: row.cycle_start,
    cycleEnd: row.cycle_end,
    cycleAnchor: row.cycle_anchor,
    capMinor: row.cap_minor === null ? null : Number(row.cap_minor),
    managed: row.managed_allowances === null ? null : allowancesFromStored(row.managed_allowances),
    plan: row.plan_allowances === null ? null : allowancesFromStored(row.plan_allowances),
    prices: row.overage_prices === null ? null : pricesFromStored(row.overage_prices),
    callLimitSeconds: row.call_limit_seconds,
    outbound: row.outbound as LimitsAccount['outbound'],
    overageAllowed: row.overage_allowed,
    pastDueSince: row.past_due_since,
    paidUntil: row.paid_until,
    priceId: row.price_id,
  };
}

function allowancesFromStored(stored: StoredAllowances): ManagedAllowances {
  return {
    voiceMinutes: stored.voice_minutes,
    textSegments: stored.text_segments,
    transfers: stored.transfers,
    phoneNumbers: stored.phone_numbers ?? 0,
  };
}

function pricesFromStored(stored: StoredOveragePrices): NonNullable<LimitsAccount['prices']> {
  return { perMinute: stored.per_minute, perTextSegment: stored.per_text_segment, perTransfer: stored.per_transfer };
}

/** Allowances as stored, after checking each is a whole number of 0 or more (`invalid_input`). */
export function storedAllowances(allowances: ManagedAllowances): StoredAllowances {
  const { voiceMinutes, textSegments, transfers, phoneNumbers } = allowances;
  for (const [name, value] of Object.entries({ voiceMinutes, textSegments, transfers, phoneNumbers })) {
    if (!Number.isInteger(value) || value < 0) {
      throw new DomainError('invalid_input', `allowances.${name} must be a whole number, 0 or more.`);
    }
  }
  return { voice_minutes: voiceMinutes, text_segments: textSegments, transfers, phone_numbers: phoneNumbers };
}

/** Checks a call limit is a whole number of seconds, 1 or more (`invalid_input`). */
export function checkCallLimit(seconds: number): void {
  if (!Number.isInteger(seconds) || seconds < 1) {
    throw new DomainError('invalid_input', 'callLimitSeconds must be a whole number of seconds, 1 or more.');
  }
}

// The rules ------------------------------------------------------------------------------------------

/** The 14.5 table at `now` (BillingAccountEffect). */
function effectOf(account: LimitsAccount, suspended: boolean, now: Date, freeCallLimit: number): BillingAccountEffect {
  const at = now.getTime();
  const priced = account.prices !== null;
  let limits: BillingAccountEffect['limits'] = 'free';
  let overageAllowed = false;
  let outbound: BillingOutboundAccess = 'off';
  let graceEndsAt: Date | null = null;
  switch (account.state) {
    case 'free':
      break;
    case 'managed':
      limits = 'managed';
      overageAllowed = account.overageAllowed;
      outbound = account.outbound;
      break;
    case 'active':
      limits = 'plan';
      overageAllowed = priced;
      outbound = account.outbound;
      break;
    case 'past_due': {
      const graceEnd = (account.pastDueSince?.getTime() ?? at) + GRACE_MS;
      graceEndsAt = new Date(graceEnd);
      outbound = 'paused';
      if (at < graceEnd) {
        limits = 'plan';
        overageAllowed = priced;
      }
      break;
    }
    case 'canceled':
      if (at < (account.paidUntil ?? account.cycleEnd).getTime()) {
        limits = 'plan';
        overageAllowed = priced;
        outbound = account.outbound;
      }
      break;
  }
  return {
    state: account.state,
    suspended,
    limits,
    callLimitSeconds: limits === 'free' ? freeCallLimit : (account.callLimitSeconds ?? PLAN_CALL_LIMIT_SECONDS),
    overageAllowed,
    outbound,
    graceEndsAt,
    paidUntil: account.state === 'canceled' ? (account.paidUntil ?? account.cycleEnd) : null,
    cycleStart: account.cycleStart,
    cycleEnd: account.cycleEnd,
  };
}

/** The allowances that apply now: the Free plan's on Free limits, else the plan's or the operator's. */
function allowancesOf(account: LimitsAccount, effect: BillingAccountEffect, free: LimitsAllowances): LimitsAllowances {
  const own = effect.limits === 'managed' ? account.managed : effect.limits === 'plan' ? account.plan : null;
  if (own === null) return free;
  return { ...own, callLimitSeconds: effect.callLimitSeconds };
}

function balanceOf(snapshot: LimitsSnapshot): Balance {
  const { allowances, used, effect, prices, account } = snapshot;
  const includedSeconds = allowances.voiceMinutes * 60;
  const allowanceLeft = Math.max(0, includedSeconds - used.allowanceSeconds);
  const shareSeconds = Math.floor(includedSeconds * SHARE_RATIO);
  let capRoom = 0;
  if (effect.overageAllowed) {
    if (account.capMinor === null || prices === null || prices.perMinute <= 0) {
      capRoom = Number.POSITIVE_INFINITY;
    } else {
      // BL-8: text segments and transfers past their allowance spend the cap first; the minutes it
      // still pays for are whole ones (14.4; contracts Q130).
      const spent = textAndTransferOverage(snapshot, used);
      const minutes = Math.max(0, Math.floor((account.capMinor - spent) / prices.perMinute));
      capRoom = Math.max(0, minutes * OVERAGE_UNIT_SECONDS - used.overageSeconds);
    }
  }
  return { includedSeconds, allowanceLeft, capRoom, shareSeconds };
}

/** What the text segments and transfers past their allowance cost, at the unit prices that apply. */
function textAndTransferOverage(snapshot: LimitsSnapshot, used: LimitsUsed): number {
  const { prices, allowances } = snapshot;
  if (prices === null) return 0;
  return (
    Math.max(0, used.textSegments - allowances.textSegments) * prices.perTextSegment +
    Math.max(0, used.transfers - allowances.transfers) * prices.perTransfer
  );
}

/**
 * The cycle's overage as 14.4 rates it and the cap counts it (BL-8; contracts Q130): overage seconds
 * in whole minutes rounded up over the cycle, and each text segment and transfer past its allowance.
 * 0 where no prices apply (Free limits, a managed account invoiced by hand).
 */
export function pricedOverage(snapshot: LimitsSnapshot, used: LimitsUsed): number {
  if (snapshot.prices === null) return 0;
  return (
    Math.ceil(used.overageSeconds / OVERAGE_UNIT_SECONDS) * snapshot.prices.perMinute +
    textAndTransferOverage(snapshot, used)
  );
}

/**
 * Whether the cycle's overage has reached the spending cap (`billing.cap_reached`; QUESTIONS.md Q9):
 * the account pays overage under a cap, the cycle has some overage, and the cap pays for no more
 * voice, so the next call past the allowance is refused `cap_reached`.
 */
function capReached(snapshot: LimitsSnapshot, used: LimitsUsed): boolean {
  const { effect, account, prices } = snapshot;
  if (!effect.overageAllowed || account.capMinor === null || prices === null || prices.perMinute <= 0) return false;
  if (pricedOverage(snapshot, used) <= 0) return false;
  const minutes = Math.max(
    0,
    Math.floor((account.capMinor - textAndTransferOverage(snapshot, used)) / prices.perMinute),
  );
  return minutes * OVERAGE_UNIT_SECONDS - used.overageSeconds <= 0;
}

function countersOf(loaded: Loaded): BillingCycleCounters {
  return {
    cycleStart: loaded.account.cycleStart,
    cycleEnd: loaded.account.cycleEnd,
    includedSeconds: loaded.balance.includedSeconds,
    ...loaded.used,
    heldOutboundSeconds: outboundHeld(loaded.live, null),
  };
}

/** A managed account's terms (BillingLimits.managedTerms), or null for any other account. */
function termsOf(account: LimitsAccount): ManagedTerms | null {
  if (account.state !== 'managed' || account.managed === null) return null;
  return {
    allowances: { ...account.managed },
    callLimitSeconds: account.callLimitSeconds,
    outboundAllowed: account.outbound !== 'off',
  };
}

/** Everything the calls in progress hold out of the balance: deployment-paid calls only (BL-7). */
function balanceHeld(live: readonly LiveCall[], except: CallId | null): number {
  let held = 0;
  for (const call of live) if (call.callId !== except && call.paidBy === 'deployment') held += holds(call);
  return held;
}

/** Everything outbound calls in progress hold out of outbound's share, whoever pays (contracts Q118). */
function outboundHeld(live: readonly LiveCall[], except: CallId | null): number {
  let held = 0;
  for (const call of live) if (call.callId !== except && call.direction === 'outbound') held += holds(call);
  return held;
}

/** A call's reservation, or what it used when more (BillingCycleCounters.heldOutboundSeconds). */
function holds(call: LiveCall): number {
  return Math.max(call.reservedSeconds, call.connectedSeconds);
}

/** The end of the cycle that starts at `start`: the first whole month from the anchor after it (BL-6). */
function nextEnd(start: Date, anchor: Date): Date {
  return nextCycle(start, anchor).end;
}

function wholeNumber(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} must be a whole number, 0 or more`);
}
