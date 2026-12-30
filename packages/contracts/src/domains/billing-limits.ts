// What an organization may still use, and what each use costs, in AI credits
// (docs/design/billing-design.md, sections 3 and 5): at call setup, by the dialer, during a call, before
// a text or an AI reply, and once each is final. Every kind of use draws on one balance. W4-BILL
// implements it (modules/billing/service).
//
// Amounts are whole thousandths of a credit ("milli"; billing-catalog.ts). The implementation emits
// `billing.allowance_80` and `billing.allowance_exhausted` for the month's credits and emails the
// billing managers; this contract doesn't model either. They are the kit's `billing_managers`
// (KitOrganizationSchema.billing_managers in tokens.ts; QUESTIONS.md Q209), with addresses from the
// people lookup (PeopleDirectory, domains/people.ts; QUESTIONS.md Q243); when the list is empty, the
// operator is alerted instead.

import { z } from 'zod';
import type { CallId, CallTaskId, Direction, OrgTransaction, PaidBy } from '../common.ts';
import type { OutboundPurpose } from '../tools.ts';
import type { BillingAccountState } from '../vendors/billing-provider.ts';
import { type CreditRate, creditPrice, MILLI_PER_CREDIT, type PlanFeature } from './billing-catalog.ts';
import type { Entitlements } from './entitlements.ts';
import { MayCallReasonSchema } from './rules.ts';

/**
 * What outbound may do now, from the account's state and its tier:
 * - `off`: no outbound (Free; a managed account set off; Free after a paid period or a trial ended).
 * - `paused`: `past_due`, until the invoice is paid.
 * - `callbacks_and_reminders`: only the purposes in BILLING_CALLBACKS_AND_REMINDERS_PURPOSES (Starter).
 * - `all`: every purpose (Pro, with campaigns, and Enterprise).
 */
export type BillingOutboundAccess = 'off' | 'paused' | 'callbacks_and_reminders' | 'all';

/**
 * The purposes a tier with outbound `callbacks_and_reminders` allows: callbacks, and reminders and
 * confirmations of the person's own booking (11.1). Follow-ups, reschedule tasks and campaigns need
 * `all`. mayCall's feature check and BillingLimits.reserveOutbound both read this list.
 */
export const BILLING_CALLBACKS_AND_REMINDERS_PURPOSES: readonly OutboundPurpose[] = [
  'callback',
  'reminder',
  'confirmation',
];

/**
 * The account state's effect now:
 *
 * | `state` | `limits` | `outbound` |
 * | --- | --- | --- |
 * | `free` | `free` | `off` |
 * | `trial`, until it ends | `plan` | the tier's |
 * | `trial`, after | `free` | `off` |
 * | `managed` | `managed` | as the operator set it |
 * | `active` | `plan` | the tier's |
 * | `past_due`, first 7 days | `plan` | `paused` |
 * | `past_due`, after 7 days | `free` | `paused` |
 * | `canceled`, until `paidUntil` | `plan` | the tier's |
 * | `canceled`, from `paidUntil` on | `free` | `off` |
 *
 * A canceled account keeps its tier until the period the customer paid for ends (`paidUntil`), which on
 * a yearly plan is up to a year away (QUESTIONS.md Q15, Q235).
 *
 * Suspension stands apart from the state: a suspended organization keeps its credits and uses none.
 * The operator suspends one, and so does the kit's explicit answer that it is suspended or deleted
 * (6.4; QUESTIONS.md Q255).
 */
export interface BillingAccountEffect {
  state: BillingAccountState;
  /**
   * Suspended in Voice (IN-7): by the operator (10.4 `POST /v1/ops/orgs/{id}/suspend`), or by the
   * kit, whose last explicit answer was `suspended` or `deleted` (6.4). Read from the organization's
   * own `orgs` row (`operator_suspended_at`, `kit_status`), which W1-API writes (QUESTIONS.md Q255).
   */
  suspended: boolean;
  /** Whose terms apply now: the tier's, Free's, or the operator's. */
  limits: 'plan' | 'free' | 'managed';
  /**
   * The longest one call may last (IN-6), in seconds, from the terms that apply now. Call setup and the
   * dialer pass it as SessionPlan.maxDurationSeconds and to callTokenExpiresAt (6.3), and the runner
   * warns the caller before the engine ends the call (QUESTIONS.md Q196).
   */
  callLimitSeconds: number;
  outbound: BillingOutboundAccess;
  /** `past_due`: when its 7 days of grace end and Free applies; null in every other state. */
  graceEndsAt: Date | null;
  /** `trial`: when it ends and Free applies; null in every other state. */
  trialEndsAt: Date | null;
  /** `canceled`: when the paid period ends and Free applies; null in every other state. */
  paidUntil: Date | null;
  /** The month the credits are for: from the subscription's day, also on yearly plans (BL-6). */
  cycleStart: Date;
  cycleEnd: Date;
}

/** The current month's use, and the balance now. Calls are counted once they end. */
export interface BillingCycleCounters {
  cycleStart: Date;
  cycleEnd: Date;
  /** The month's credits: what the tier, the trial or the operator gives for it. */
  includedMilli: number;
  /** Credits used in the month, from whatever lot. */
  usedMilli: number;
  /** What uses cost past the last credit, which nobody pays. */
  absorbedMilli: number;
  /** Credits left now, of every kind, with what running calls, texts and replies hold. */
  remainingMilli: number;
  /** What of it is held. A new use may take `remainingMilli - heldMilli`. */
  heldMilli: number;
  /**
   * The outbound seconds that all of the month's credits would pay for: those used and those left.
   * Outbound may take half of it (11.2 step 6; MayCallCounters.includedSeconds).
   */
  includedSeconds: number;
  /**
   * What outbound calls used, in seconds at the deployment's outbound price, so it compares with
   * `includedSeconds`: a minute on the organization's own keys costs less and counts for less.
   */
  outboundSeconds: number;
  /** What outbound calls in progress hold, in the same seconds: the reservation, or the time used when more. */
  heldOutboundSeconds: number;
  /** Call seconds paid in credits on the deployment's accounts, in and out. */
  callSeconds: number;
  /** Call seconds on the organization's own keys, in and out. */
  ownKeySeconds: number;
  /** Text segments sent on the deployment's carrier account, and on the organization's own. */
  textSegments: number;
  ownKeyTextSegments: number;
  textSegmentsReceived: number;
  /** Transfers that connected. */
  transfers: number;
  aiChatReplies: number;
  aiEmailReplies: number;
  aiTextReplies: number;
  /** Emails staff sent, emails received, and chat answers with no AI: recorded, and free. */
  emails: number;
  emailsReceived: number;
  instantAnswers: number;
}

/** Call setup's check. */
export interface InboundLimitInput {
  /** Who pays for the call's voice engine: the credential call setup resolved (7.5). It sets the price. */
  paidBy: PaidBy;
}

/**
 * Why call setup refuses, which is the call's outcome:
 * - `suspended`: the organization is suspended.
 * - `out_of_minutes`: no credits are left.
 * - `cap_reached`: a call refused before credits replaced overage; nothing answers it any more.
 */
export const InboundLimitReasonSchema = z.enum(['suspended', 'out_of_minutes', 'cap_reached']);
export type InboundLimitReason = z.infer<typeof InboundLimitReasonSchema>;

export type InboundLimitCheck =
  | {
      allowed: true;
      /** The seconds the credits left would pay for. */
      secondsLeft: number;
    }
  | { allowed: false; reason: InboundLimitReason };

export interface OutboundReservationInput {
  callId: CallId;
  taskId: CallTaskId;
  purpose: OutboundPurpose;
  paidBy: PaidBy;
}

/** `spending_cap_reached` is what a task was skipped with before credits replaced overage. */
export const OutboundReservationRefusalSchema = z.enum([
  ...MayCallReasonSchema.extract([
    'org_suspended',
    'outbound_not_in_plan',
    'outbound_paused',
    'purpose_not_in_plan',
    'outbound_minutes_cap',
  ]).options,
  'no_minutes_left',
  'spending_cap_reached',
]);
export type OutboundReservationRefusal = z.infer<typeof OutboundReservationRefusalSchema>;

export type OutboundReservation =
  | {
      reserved: true;
      /** OUTBOUND_DIALING.RESERVED_SECONDS. */
      seconds: number;
    }
  | {
      reserved: false;
      reason: OutboundReservationRefusal;
      /**
       * When to try again. Refused for the credits (`outbound_minutes_cap`, `no_minutes_left`): the
       * month's end while it is ahead, else a short delay of at most 15 minutes, because the month is
       * rolled over by a job (MayCall step 6; QUESTIONS.md Q157, Q159). Null for the other reasons,
       * which only the organization or the operator can change.
       */
      nextAttemptAt: Date | null;
    };

export interface CallClockInput {
  callId: CallId;
  direction: Direction;
  paidBy: PaidBy;
  /** The engine's latest reading, 0 or more; 0 at call setup, before the call is answered. */
  connectedSeconds: number;
}

export interface CallClockReading {
  /** How many more seconds the call may run; 0 when it has to end. */
  secondsLeft: number;
}

/** A call's final usage (9.1 step 8). */
export interface CountableCallUsage {
  callId: CallId;
  direction: Direction;
  paidBy: PaidBy;
  /** The engine that carried the call, for the usage record. */
  vendor: string;
  /** Outbound: whether a person or a machine answered. Inbound calls count whatever this says. */
  answered: boolean;
  /** Blocked, spam, or never taken: free whatever its length. */
  rejected: boolean;
  /** Connected seconds, rounded up to the second. */
  billedSeconds: number;
  /** Transfer attempts that connected. */
  transfersConnected: number;
}

export interface CountedCallUsage {
  callId: CallId;
  billedSeconds: number;
  transfers: number;
  /** What the call took from the balance, its transfers included. */
  chargedMilli: number;
  /** What it cost past the last credit. */
  absorbedMilli: number;
  /** Why the seconds cost nothing, or null when they were charged. */
  free: 'rejected' | 'unanswered' | 'under_10_seconds' | null;
}

/**
 * The uses priced by the piece. `email` (written by staff), `email_received` and `instant_answer` (a chat
 * answer taken from the organization's own facts, with no AI) cost nothing and are recorded all the same.
 */
export const MeteredUseKindSchema = z.enum([
  'text_sent',
  'text_received',
  'ai_chat_reply',
  'ai_email_reply',
  'ai_text_reply',
  'email',
  'email_received',
  'instant_answer',
]);
export type MeteredUseKind = z.infer<typeof MeteredUseKindSchema>;

/**
 * The feature a use needs before it may happen (BillingLimits.checkUse and holdUse). What only arrives
 * is counted whatever the tier.
 */
export const USE_FEATURES: Readonly<Partial<Record<MeteredUseKind, PlanFeature>>> = {
  text_sent: 'texts',
  ai_text_reply: 'texts',
  email: 'email',
  ai_email_reply: 'email',
};

/** One text, reply or email, named by the module that keeps it, so it is held and charged once. */
export interface MeteredUse {
  kind: MeteredUseKind;
  source: { module: string; id: string };
  /** Segments of a text; 1 for anything else. */
  quantity: number;
  /** Whose carrier or model account it runs on. On the organization's own, it costs no credits. */
  paidBy: PaidBy;
}

export interface CountableUse extends MeteredUse {
  vendor: string;
  /**
   * Why a use that has a price costs nothing this time: a verification code for AlloPages, whose cost
   * isn't the new business's to carry, or a reply that broke off after its first words.
   */
  free?: 'verification_code' | 'broken_off' | undefined;
}

export interface CountedUse {
  /** What the use took from the balance in all, after every count of it. */
  chargedMilli: number;
  absorbedMilli: number;
}

export type AllowanceUseInput =
  | { kind: MeteredUseKind; quantity?: number; paidBy: PaidBy }
  /** A transfer during a call, whose own hold is no obstacle to it. */
  | { kind: 'transfer' };

/**
 * Why a use is refused:
 * - `suspended`: the organization is suspended.
 * - `plan_required`: the tier lacks it: texts need `texts`, mail that Voice sends needs `email`.
 * - `allowance_used`: the credits left don't pay for it.
 * - `fair_use`: free, but more in a day than BILLING_CREDITS.FREE_EMAILS_PER_DAY (claim codes don't count).
 * - `cap_reached`: refused before credits replaced overage; nothing answers it any more.
 */
export const AllowanceUseRefusalSchema = z.enum([
  'suspended',
  'plan_required',
  'allowance_used',
  'fair_use',
  'cap_reached',
]);
export type AllowanceUseRefusal = z.infer<typeof AllowanceUseRefusalSchema>;

export type AllowanceUseCheck = { allowed: true } | { allowed: false; reason: AllowanceUseRefusal };

/** What the operator gives a managed organization each month (14.7). */
export interface ManagedAllowances {
  voiceMinutes: number;
  textSegments: number;
  transfers: number;
  /** How many numbers the organization may hold. */
  phoneNumbers: number;
  /**
   * The month's AI credits, in whole credits. Left out, the month brings what the minutes, segments and
   * transfers above cost (managedCreditsMilli).
   */
  aiCredits?: number | null;
}

/** A managed month's credits: the operator's own number, or what the allowances cost at `rates`. */
export function managedCreditsMilli(
  allowances: ManagedAllowances,
  rate: (event: 'voice_in' | 'text_sent' | 'transfer') => CreditRate,
): number {
  if (allowances.aiCredits != null) return allowances.aiCredits * MILLI_PER_CREDIT;
  return (
    creditPrice(rate('voice_in'), allowances.voiceMinutes * 60) +
    creditPrice(rate('text_sent'), allowances.textSegments) +
    creditPrice(rate('transfer'), allowances.transfers)
  );
}

/** A managed account's terms, as the operator set them. */
export interface ManagedTerms {
  allowances: ManagedAllowances;
  /** The operator's call limit in seconds; null for the tier's own. */
  callLimitSeconds: number | null;
  outboundAllowed: boolean;
}

/** What changeManagedTerms changes: whatever is left out stays as it is. */
export type ManagedTermsChanges = Partial<ManagedTerms>;

/**
 * The balance and what moves it. Every method runs in the organization's transaction and reads and
 * moves only that organization's account, month and credits (12). Methods answer by the account as it is
 * when they run, with the service's clock.
 *
 * **One balance, one lock.** Every method that holds or charges does so under the organization's lock
 * (QUESTIONS.md Q117, Q127): uses at the same moment are decided one after the other, so together they
 * never take more than is left. A balance never goes below zero: a use that costs more than is left
 * takes what is left, and the rest is absorbed (`absorbedMilli`).
 *
 * **Months.** The month's credits arrive with the month and the unused ones end with it; other credits
 * (packs, promo codes, gifts) have their own ends. The next month is opened by `rollCycle`, which a job
 * runs for every organization; the other methods read and count into the month they find, also past its
 * end (QUESTIONS.md Q159, Q236).
 *
 * An organization the operator has just enabled has no account yet: every method treats it as `free`,
 * with its first month starting when the service first reads it (QUESTIONS.md Q253).
 */
export interface BillingLimits extends Entitlements {
  /**
   * The account state's effect now (BillingAccountEffect). Refuses nothing. Called at call setup, by
   * W2-DIAL for mayCall's feature check (11.2 step 1) and by TaskService.createCallback, which holds a
   * callback for staff when the organization can't call out on its own (QUESTIONS.md Q18).
   */
  effect(tx: OrgTransaction): Promise<BillingAccountEffect>;

  /** The month's use and the balance now. Refuses nothing. Called by W2-DIAL for mayCall's minutes cap (11.2 step 6). */
  counters(tx: OrgTransaction): Promise<BillingCycleCounters>;

  /**
   * Call setup's first look: refused `suspended`, else `out_of_minutes` when the credits not held pay
   * for no second of a call. It holds nothing: call setup then takes the call's hold with `clock` at 0
   * seconds, and refuses the call when that answers 0. A refusal is an answer, not an error; the call
   * goes to the safety net (IN-7, IN-10).
   */
  checkInbound(tx: OrgTransaction, input: InboundLimitInput): Promise<InboundLimitCheck>;

  /**
   * Holds 5 minutes for an outbound call before it is dialed (9.2). Less than that left is a refusal:
   * no partial reservation. The checks run in this order, the first that fails answering: suspended
   * (`org_suspended`), `outbound` `off` (`outbound_not_in_plan`), `paused` (`outbound_paused`), the
   * purpose (`purpose_not_in_plan`), outbound's half of the month's credits, counting what every
   * outbound call used and holds (`outbound_minutes_cap`), then the credits left
   * (`no_minutes_left`). One reservation per call: reserving again for the same `callId` answers the same
   * one and holds it once. Called by W2-DIAL right after mayCall allowed the attempt; on a refusal the
   * dialer finishes the attempt with the reason (TaskService.finishAttempt, `skipped`).
   */
  reserveOutbound(tx: OrgTransaction, input: OutboundReservationInput): Promise<OutboundReservation>;

  /**
   * The running clock: records the call's connected seconds, holds what they cost and
   * BILLING_CREDITS.CALL_HOLD_AHEAD_MILLI more, or what is left when that is less, and answers how many more seconds the
   * call may run. Other calls, texts and replies see what it holds as gone. An outbound call may also run
   * no longer than outbound's half allows. A call already counted, and any call of a suspended
   * organization, answers 0. A hold lapses after BILLING_CREDITS.HOLD_MS without a reading, so a runner that died
   * gives its credits back. Refuses nothing. Called at call setup with 0 seconds, and by W1-RUN on each
   * usage update; at 0 the runner warns and wraps up within CALL_TIMING.NO_MINUTES_WRAP_UP_MS.
   */
  clock(tx: OrgTransaction, input: CallClockInput): Promise<CallClockReading>;

  /**
   * Charges a call's final usage once, records it, and gives its hold back. The price is for the whole
   * call: inbound, outbound or on the organization's own keys. Free: a call rejected as blocked or spam,
   * an outbound call nobody answered, and any call under 10 seconds (`free` says which, the first that
   * applies). Each connected transfer is charged whatever the seconds were. Counting the same `callId`
   * again answers the first result and changes nothing. Refuses nothing. Called once a call has ended,
   * in the transaction that records its end: by the runner (W1-RUN) for every call it followed, by the
   * dialer (W2-DIAL) for one no runner took, and by call setup for a call it couldn't answer
   * (`rejected`), which gives the hold back (9.1 step 8; QUESTIONS.md Q261).
   */
  countCall(tx: OrgTransaction, usage: CountableCallUsage): Promise<CountedCallUsage>;

  /**
   * Whether the credits left pay for one more use now. It reads and holds nothing, for a check long
   * before the use itself; `holdUse` takes the credits. A transfer is asked for during a call, so what
   * running calls hold doesn't stand in its way. Called by CallCommands.transferCall before it queues a
   * transfer, and by SmsService.canSend.
   */
  checkUse(tx: OrgTransaction, input: AllowanceUseInput): Promise<AllowanceUseCheck>;

  /**
   * How many more uses of one kind the credits not held pay for, for a screen that shows a number of
   * them; null when the kind is free. It reads only.
   */
  usesLeft(tx: OrgTransaction, kind: MeteredUseKind): Promise<number | null>;

  /**
   * Holds what a text or reply will cost before it is sent, all of it or none. Refused `suspended`,
   * `plan_required`, `allowance_used`, or for a free use `fair_use`; a use on the organization's own account, or free by
   * its kind, holds nothing and is allowed. The same source again keeps one hold; one already counted is
   * allowed and holds nothing. A hold lapses after BILLING_CREDITS.HOLD_MS.
   */
  holdUse(tx: OrgTransaction, use: MeteredUse): Promise<AllowanceUseCheck>;

  /**
   * Charges and records a use once it is final, and gives its hold back. Counting the same source and
   * kind again with another quantity corrects it: the difference is charged, or goes back to the lots it
   * came from, in the month that counted it. So a text is counted when it is sent, by its length, and
   * corrected when the carrier says how many segments it was, or that it failed (0). Refuses nothing:
   * what was used is recorded.
   */
  countUse(tx: OrgTransaction, use: CountableUse): Promise<CountedUse>;

  /** Gives back what holdUse held for a use that didn't happen. Refuses nothing. */
  releaseUse(tx: OrgTransaction, use: Pick<MeteredUse, 'kind' | 'source'>): Promise<void>;

  /**
   * Opens the next month once the current one has ended (BL-6; QUESTIONS.md Q236) and answers the
   * counters of the month that is then current. The next month starts at the instant the last one ended
   * and ends one calendar month later, counted in UTC, on the same day of the month as the
   * organization's months or on the month's last day when it has no such day; this repeats until the
   * month holds the clock's time, so a job that ran late skips the months nobody used, and brings one
   * month's credits, not several. Free, managed, and a plan paid past the new month's start bring their
   * credits now, and the ended month's unused ones go. A plan whose payment hasn't arrived brings its
   * credits when it does, and keeps the unused ones until then, or until its days of grace are over.
   * A trial brings its credits once, for all its days. Calls in progress keep their holds. Calling it
   * again changes nothing. Refuses nothing.
   */
  rollCycle(tx: OrgTransaction): Promise<BillingCycleCounters>;

  /**
   * The managed account's terms, or null when the organization's account isn't `managed`. Refuses
   * nothing. Called by W1-API for `GET /v1/ops/orgs` and `GET /v1/ops/orgs/{id}` (QUESTIONS.md Q253).
   */
  managedTerms(tx: OrgTransaction): Promise<ManagedTerms | null>;

  /**
   * Changes a managed account's terms and answers them as now in force (10.4 `PATCH
   * /v1/ops/orgs/{id}`). Whatever `changes` leaves out stays; `callLimitSeconds: null` takes the
   * operator's call limit away. The month stays, and its credits move by the difference between the new
   * terms and the old: more are added, and when the terms bring fewer, unused ones of the month go.
   * Turning outbound off refuses later reservations (`outbound_not_in_plan`) and leaves calls in
   * progress alone.
   *
   * Throws `DomainError('conflict')`, changing nothing, when the account isn't `managed`: putting an
   * organization on a managed plan, or taking it off, is `PUT` and `DELETE
   * /v1/ops/billing/accounts/{org}/managed`. Throws `DomainError('invalid_input')`, changing nothing,
   * for an allowance that isn't a whole number of 0 or more, or a call limit that isn't a whole number
   * of 1 or more. Called by W1-API, which checks the permissions first (QUESTIONS.md Q50).
   */
  changeManagedTerms(tx: OrgTransaction, changes: ManagedTermsChanges): Promise<ManagedTerms>;
}
