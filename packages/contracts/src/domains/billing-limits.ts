// An organization's voice minutes and its account state's effect, at the moments 14.5 names: call
// setup, the dialer, during a call, before a text or a transfer, and when a call's usage is final, with counters kept by 14.4
// "What counts" (W1-LIM). The implementation emits the allowance and cap events
// (`billing.allowance_80`, `billing.allowance_exhausted`, `billing.cap_reached`) through W1-EVT and
// emails billing managers (14.5); this contract doesn't model either. The billing managers are the
// kit's `billing_managers` (KitOrganizationSchema.billing_managers in tokens.ts; QUESTIONS.md Q209),
// with addresses from the people lookup (PeopleDirectory, domains/people.ts; QUESTIONS.md Q243); when
// the list is empty, the operator is alerted instead.

import { z } from 'zod';
import type { CallId, CallTaskId, Direction, OrgTransaction, PaidBy } from '../common.ts';
import type { OutboundPurpose } from '../tools.ts';
import type { BillingAccountState } from '../vendors/billing-provider.ts';
import { MayCallReasonSchema } from './rules.ts';

/**
 * What outbound may do now, from the account's state and plan (14.5 table; 14.3 plan `outbound`):
 * - `off`: no outbound (Free; a managed account set off; Free limits after a canceled plan's paid period).
 * - `paused`: `past_due`, until the invoice is paid (14.5 "Paused at once").
 * - `callbacks_and_reminders`: only the purposes in BILLING_CALLBACKS_AND_REMINDERS_PURPOSES (Starter).
 * - `all`: every purpose (Pro "also campaigns", Enterprise).
 */
export type BillingOutboundAccess = 'off' | 'paused' | 'callbacks_and_reminders' | 'all';

/**
 * The purposes a plan with outbound `callbacks_and_reminders` allows (14.3): callbacks, and reminders
 * and confirmations of the person's own booking (11.1). Follow-ups, reschedule tasks and campaigns
 * need `all`. mayCall's feature check and BillingLimits.reserveOutbound both read this list.
 */
export const BILLING_CALLBACKS_AND_REMINDERS_PURPOSES: readonly OutboundPurpose[] = [
  'callback',
  'reminder',
  'confirmation',
];

/**
 * The account state's effect now (14.5 table), in the organization's current cycle:
 *
 * | `state` | `limits` | `overageAllowed` | `outbound` |
 * | --- | --- | --- | --- |
 * | `free` | `free` | false | `off` |
 * | `managed` | `managed` | as the operator set it; false unless set ("within operator-set allowances") | as set |
 * | `active` | `plan` | true when the plan has overage prices (14.3: Free refuses) | the plan's |
 * | `past_due`, first 7 days | `plan` | as `active` | `paused` |
 * | `past_due`, after 7 days | `free` | false | `paused` |
 * | `canceled`, until `paidUntil` | `plan` | as `active` | the plan's |
 * | `canceled`, from `paidUntil` on | `free` | false | `off` |
 *
 * A canceled account keeps its paid plan until the period the customer paid the provider for ends
 * (`paidUntil`), which on a yearly plan is up to a year away, and never only until the monthly
 * allowance cycle ends: 14.5's "until the cycle ends" is read as the provider's period
 * (BillingProvider `cycle_end`; QUESTIONS.md Q15, Q235). On a monthly plan the two are the same day.
 *
 * Suspension stands apart from the state: a suspended organization takes no calls in or out,
 * whatever the rest says. The operator suspends one, and so does the kit's explicit answer that it
 * is suspended or deleted (6.4; QUESTIONS.md Q255).
 */
export interface BillingAccountEffect {
  state: BillingAccountState;
  /**
   * Suspended in Voice (IN-7): by the operator (10.4 `POST /v1/ops/orgs/{id}/suspend`), or by the
   * kit, whose last explicit answer was `suspended` or `deleted` (6.4). Read from the organization's
   * own `orgs` row (`operator_suspended_at`, `kit_status`), which W1-API writes (QUESTIONS.md Q255).
   */
  suspended: boolean;
  /** Whose allowances apply now: the plan's, the Free plan's, or the operator's (managed; 14.7). */
  limits: 'plan' | 'free' | 'managed';
  /**
   * The longest one call may last (IN-6), in seconds, from whichever allowances apply now (`limits`):
   * the paid plan's (CatalogPlan `call_limit_seconds`), the Free plan's, or the one the operator set on
   * a managed account; PLAN_CALL_LIMIT_SECONDS, 30 minutes, wherever none was set. Call setup and the
   * dialer pass it as SessionPlan.maxDurationSeconds and to callTokenExpiresAt (6.3), and the runner
   * warns the caller before the engine ends the call (Yuri, 8 December 2026, review item 47;
   * QUESTIONS.md Q196).
   */
  callLimitSeconds: number;
  /**
   * Whether calls may go past the allowance, into overage up to the cap: "the plan allows overage"
   * (14.5 "Call setup"; BL-8). One flag for both directions: checkInbound, reserveOutbound and clock
   * all read it.
   */
  overageAllowed: boolean;
  outbound: BillingOutboundAccess;
  /** `past_due`: when its 7 days of grace end and Free limits apply (14.5); null in every other state. */
  graceEndsAt: Date | null;
  /**
   * `canceled`: when the paid period ends and Free limits apply, the `endsAt` of the provider's
   * `subscription.canceled` event, as stored in BillingAccount.paidUntil (BillingEvent; 14.7
   * `billing_accounts`); null in every other state.
   * It is not the allowance cycle's end, which on a yearly plan comes every month (QUESTIONS.md Q235).
   */
  paidUntil: Date | null;
  /** The allowance cycle: monthly from the subscription date, also on yearly plans (BL-6). */
  cycleStart: Date;
  cycleEnd: Date;
}

/**
 * The current cycle's counters (8 `billing_periods`; 14.4), voice in seconds. W1-LIM moves them only
 * through countCall and countTextSegments; the reservations and readings of calls in progress are
 * held apart until each call is counted (14.5).
 */
export interface BillingCycleCounters {
  cycleStart: Date;
  cycleEnd: Date;
  /** The cycle's included voice seconds: the allowance's minutes × 60, from `BillingAccountEffect.limits`. */
  includedSeconds: number;
  /** Seconds counted against the allowance, inbound and outbound together (14.4). */
  allowanceSeconds: number;
  /** Seconds past the allowance; rated per cycle (14.4 "Overage minutes"). */
  overageSeconds: number;
  /** Own-key seconds (`paid_by: org`), on the platform-rate meter, never the allowance (BL-7). */
  ownKeySeconds: number;
  /**
   * Every counted outbound second this cycle, whoever paid: what outbound's 50% share is measured
   * by (14.4; 11.2 step 6).
   */
  outboundSeconds: number;
  /** What outbound calls in progress hold: each one's reservation, or its connected seconds when larger (14.5). */
  heldOutboundSeconds: number;
  /** Text segments counted against the allowance (14.4). */
  textSegments: number;
  /** Text segments sent on the organization's own carrier account (BL-7), counted apart from the allowance. */
  ownKeyTextSegments: number;
  /** Transfer attempts that connected (14.4). */
  transfers: number;
}

/** Call setup's check (14.5 "Call setup (inbound)"). */
export interface InboundLimitInput {
  /**
   * Who pays for the call's voice engine: the credential call setup resolved (7.5). Own-key seconds
   * don't draw on the allowance (BL-7).
   */
  paidBy: PaidBy;
}

/**
 * Why an inbound call can't be answered; call setup answers 503 and the carrier passes the call to
 * the organization's safety net (IN-7, IN-10; 20.5 W1-SETUP).
 * - `suspended`: the operator suspended the organization.
 * - `out_of_minutes`: the allowance is used up and the account may not go past it.
 * - `cap_reached`: past the allowance, and the overage reached the organization's spending cap (BL-8).
 */
export const InboundLimitReasonSchema = z.enum(['suspended', 'out_of_minutes', 'cap_reached']);
export type InboundLimitReason = z.infer<typeof InboundLimitReasonSchema>;

/** Call setup's answer (14.5 "Call setup (inbound)"): a refusal is an answer, not an error. */
export type InboundLimitCheck =
  | {
      allowed: true;
      /**
       * What the call may use before nothing is left, as `clock` would answer at 0 s: the allowance
       * left, plus what the cap still allows at the overage rate where overage is allowed. Null when
       * nothing limits the call (own key; overage with no cap).
       */
      secondsLeft: number | null;
    }
  | { allowed: false; reason: InboundLimitReason };

/** The dialer's reservation before it dials (14.5 "Dialer (outbound)"; 9.2 "reserve minutes"). */
export interface OutboundReservationInput {
  /**
   * The call the dialer is about to place. Its ID is made before the call row is written (9.2), and
   * the reservation is held under it until countCall settles it.
   */
  callId: CallId;
  taskId: CallTaskId;
  purpose: OutboundPurpose;
  /** Who pays for the call's voice engine (7.5; DialTask.credentials.engine). */
  paidBy: PaidBy;
}

/**
 * Why the reservation was refused (14.5; 14.3; 14.4), listed in the order reserveOutbound checks
 * them. The first five are mayCall's strings. Under the organization's lock the reservation checks
 * again the account's side of those rules: suspension, `outbound`, the purpose against
 * BILLING_CALLBACKS_AND_REMINDERS_PURPOSES, and 14.4's 50% share, since a concurrent call may have
 * taken the minutes since mayCall ran. It sees the task's purpose but not its campaign, selling or
 * not (MayCallTask `campaignId`, `selling`), nor the organization's own lower share
 * (`OrgOutboundCaps.monthlyMinutesPercent`): only mayCall checks those (QUESTIONS.md Q117). The
 * dialer stores the reason on the task (TaskService.finishAttempt), so it shares mayCall's
 * vocabulary (CallTaskReasonSchema).
 */
export const OutboundReservationRefusalSchema = z.enum([
  ...MayCallReasonSchema.extract([
    'org_suspended',
    'outbound_not_in_plan',
    'outbound_paused',
    'purpose_not_in_plan',
    'outbound_minutes_cap',
  ]).options,
  /** Less than 5 minutes left: the allowance is used up and the account may not go past it. */
  'no_minutes_left',
  /** Less than 5 minutes left within the organization's spending cap on overage (BL-8). */
  'spending_cap_reached',
]);
export type OutboundReservationRefusal = z.infer<typeof OutboundReservationRefusalSchema>;

/** The dialer's reservation, or why there is none (14.5 "Dialer (outbound)"). */
export type OutboundReservation =
  | {
      reserved: true;
      /** 5 minutes (300 s), held for the call until countCall settles it (14.5). */
      seconds: number;
    }
  | {
      reserved: false;
      reason: OutboundReservationRefusal;
      /**
       * When to try again: a time after now, or null. For the minutes reasons
       * (`outbound_minutes_cap`, `no_minutes_left`, `spending_cap_reached`): the cycle's end while it
       * is after now, else now plus a short delay, more than zero and at most 15 minutes, as mayCall
       * answers `outbound_minutes_cap` until `BillingLimits.rollCycle` rolls the cycle over
       * (MayCallCounters.cycleEnd; QUESTIONS.md Q126, Q157, Q159). Null for the others, which hold
       * until something changes. For `org_suspended` and `outbound_paused` the dialer then finishes
       * the attempt with the time it will check again (CallTaskAttemptResult.nextAttemptAt;
       * QUESTIONS.md Q193).
       */
      nextAttemptAt: Date | null;
    };

/** One reading of a call's clock (14.5 "During a call"). */
export interface CallClockInput {
  callId: CallId;
  direction: Direction;
  /** Who pays for the call's voice engine (7.5). */
  paidBy: PaidBy;
  /** Connected seconds so far, from the engine's usage updates (VoiceEvent `usage`; 10.2 `session.usage.updated`). */
  connectedSeconds: number;
}

/** What the clock answers (14.5 "During a call"). */
export interface CallClockReading {
  /**
   * How many more seconds the call may run before nothing is left for it. At 0, the runner warns and
   * wraps up within 60 s (14.5). Null when nothing limits the call: an own-key inbound call, or
   * inbound overage with no cap.
   */
  secondsLeft: number | null;
}

/** A call's final usage (14.4 "What counts"; 8 `calls`, `usage`). */
export interface CountableCallUsage {
  callId: CallId;
  direction: Direction;
  /** Who paid for the call's voice engine (8 `usage.paid_by`; 7.5). */
  paidBy: PaidBy;
  /**
   * Connected to a person or a machine. False for an outbound call nobody answered: it rang out, was
   * busy, or failed before ringing. A voicemail left counts as answered (14.4).
   */
  answered: boolean;
  /** Rejected at call setup as blocked or spam (IN-7). */
  rejected: boolean;
  /** Connected time, rounded up to the whole second (8 `calls.billed_seconds`; 14.4). */
  billedSeconds: number;
  /** Transfer attempts that connected (14.4: one each). */
  transfersConnected: number;
}

/** What countCall counted for one call (14.4 "What counts"). */
export interface CountedCallUsage {
  callId: CallId;
  /** Seconds added to the allowance's counter. */
  allowanceSeconds: number;
  /** Seconds past the allowance. */
  overageSeconds: number;
  /** Seconds on the platform-rate meter (BL-7). */
  ownKeySeconds: number;
  /** Connected transfers counted. */
  transfers: number;
  /** Why the call's seconds were free (14.4); null when they were counted. */
  free: 'rejected' | 'unanswered' | 'under_10_seconds' | null;
}

/**
 * One more unit of something the plan allows a number of per cycle (14.3: "Text segments", "Call
 * transfers"), asked before it is used:
 * - `text_segment`: a text Voice is about to send, such as a verification code. `paidBy` says whose
 *   carrier account sends it (7.5): own-key segments never draw on the allowance (BL-7).
 * - `transfer`: a transfer the agent is about to make. A connected transfer counts against the
 *   allowance whoever pays the carrier (14.4; BillingLimits.countCall).
 */
export type AllowanceUseInput = { kind: 'text_segment'; paidBy: PaidBy } | { kind: 'transfer' };

/**
 * Why a text or a transfer may not happen now (14.3 Free "Refused"; BL-8):
 * - `suspended`: the operator suspended the organization.
 * - `allowance_used`: the cycle's allowance of it is used up and the account may not go past it.
 * - `cap_reached`: past the allowance, and the cycle's overage leaves no room for one more within the
 *   organization's spending cap.
 */
export const AllowanceUseRefusalSchema = z.enum(['suspended', 'allowance_used', 'cap_reached']);
export type AllowanceUseRefusal = z.infer<typeof AllowanceUseRefusalSchema>;

/** checkUse's answer: a refusal is an answer, not an error. */
export type AllowanceUseCheck = { allowed: true } | { allowed: false; reason: AllowanceUseRefusal };

/** A text's segments as the carrier settled them (14.4 "Text segments"; CarrierEvent text status). */
export interface CountableTextSegments {
  /** The carrier's ID for the text. A later count for the same text replaces the earlier one. */
  carrierMessageId: string;
  segments: number;
  /** Who paid the carrier for the text: the organization's own carrier account (`org`) or ours (7.5; BL-7). */
  paidBy: PaidBy;
}

/**
 * A managed account's allowances per cycle, as the operator sets them (14.7 `billing_accounts`
 * "managed allowances"; 14.3 Enterprise "Set by the operator"), and as `/v1/ops/orgs/{id}` and
 * `/v1/ops/billing/accounts/{org}/managed` show them (`ManagedAllowancesSchema`). Whole numbers, none
 * negative.
 */
export interface ManagedAllowances {
  voiceMinutes: number;
  textSegments: number;
  transfers: number;
  /**
   * How many numbers the organization may hold (14.3 "Phone numbers"). The limits don't count numbers:
   * whoever provisions a number reads it.
   */
  phoneNumbers: number;
}

/** What the operator sets on a managed account (14.7; 10.4 `/v1/ops/orgs/{id}`; QUESTIONS.md Q253). */
export interface ManagedTerms {
  allowances: ManagedAllowances;
  /**
   * The longest one call may last, in seconds, as the operator set it; null when none is set, so
   * PLAN_CALL_LIMIT_SECONDS applies (BillingAccountEffect.callLimitSeconds; QUESTIONS.md Q196).
   */
  callLimitSeconds: number | null;
  /**
   * The operator's outbound switch (10.4 "outbound on or off"): true while BillingAccountEffect.outbound
   * is `all` or `callbacks_and_reminders`, false while it is `off`. Turned on, a managed account gets
   * `all` (14.3 Enterprise "All") unless it already had outbound.
   */
  outboundAllowed: boolean;
}

/** What changeManagedTerms changes: whatever is left out stays as it is. */
export type ManagedTermsChanges = Partial<ManagedTerms>;

/**
 * Limits and counters (W1-LIM; 14.4, 14.5). Every method runs in the organization's transaction and
 * reads and moves only that organization's account, cycle and calls: another organization's counters
 * never change (12). Methods answer by the account as it is when they run, with the service's clock.
 * The numbers are in constants.ts: OUTBOUND_DIALING.RESERVED_SECONDS,
 * OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO, BILLING_METERING, BILLING_LIMITS and
 * CALL_TIMING.NO_MINUTES_WRAP_UP_MS.
 *
 * The spending cap (BL-8) is on all of the cycle's overage: text segments and transfers past their
 * allowance spend it too, at the account's unit prices (14.3). It allows voice in whole overage
 * minutes only, as 14.4 rates them: what the cap still allows is the whole minutes its remaining
 * amount pays for at the per-minute price, less the overage seconds already counted.
 *
 * Cycle roll-over is `rollCycle`, which W1-LIM's own job runs for every organization from release 1,
 * because managed plans have cycles from phase 1 (14.5) while `billing.closeCycle` (14.8), which
 * rates an ended cycle, is only built in wave 4 (QUESTIONS.md Q159, Q236). The other methods never
 * roll a cycle themselves: they read and count into the cycle row they find, also past its end until
 * rollCycle has run (OutboundReservation.nextAttemptAt).
 *
 * An organization the operator has just enabled has no account yet: every method treats it as `free`
 * (14.5), with its first cycle starting when the service first reads it, as FakeBillingLimits does.
 * Nobody else opens accounts: the operator puts an organization on a managed plan with W1-LIM's own
 * `PUT /v1/ops/billing/accounts/{org}/managed` (14.6), and the provider's webhooks move paid plans
 * (QUESTIONS.md Q253).
 */
export interface BillingLimits {
  /**
   * The account state's effect now (BillingAccountEffect: 14.5 table). Refuses nothing.
   * Called by W2-DIAL for mayCall's feature check (11.2 step 1) and by TaskService.createCallback,
   * which holds a callback for staff when the organization can't call out on its own (QUESTIONS.md Q18).
   */
  effect(tx: OrgTransaction): Promise<BillingAccountEffect>;

  /** The current cycle's counters. Refuses nothing. Called by W2-DIAL for mayCall's minutes cap (11.2 step 6). */
  counters(tx: OrgTransaction): Promise<BillingCycleCounters>;

  /**
   * Call setup's check (14.5): allowed while allowance is left, or past it when `overageAllowed` and
   * the overage is below the cap. An own-key call (`paidBy: org`) draws on no allowance and is
   * allowed whatever is left (BL-7). A suspended organization is refused first. A refusal is an
   * answer, not an error. Called by W1-SETUP at call setup (9.1 step 3), which sends a refused call
   * to the safety net (IN-7, IN-10).
   */
  checkInbound(tx: OrgTransaction, input: InboundLimitInput): Promise<InboundLimitCheck>;

  /**
   * Reserves 5 minutes for an outbound call before it is dialed (14.5; 9.2), from what outbound may
   * still use: within outbound's 50% share of the included minutes, counting every payer's outbound
   * seconds and every reservation held (14.4; 11.2 step 6), and, unless `paidBy` is `org`, within
   * what's left of the allowance plus, where the plan allows overage (`overageAllowed`), what the cap
   * still allows. Less than 5 minutes left is a refusal: no partial reservation. Also refused when
   * suspended, when `outbound` is `off` or `paused`, or when the purpose isn't allowed. The checks run
   * in this order, the first that fails answering: suspended (`org_suspended`), `outbound` `off`
   * (`outbound_not_in_plan`), `paused` (`outbound_paused`), the purpose (`purpose_not_in_plan`),
   * outbound's share (`outbound_minutes_cap`), then the allowance and the cap (`no_minutes_left`, or
   * `spending_cap_reached` where overage is allowed), as mayCall runs steps 1 and 6. A refusal says
   * when to try again (OutboundReservation.nextAttemptAt). One reservation per call: reserving again
   * for the same `callId` answers the same reservation.
   *
   * It makes these checks and takes the reservation under the organization's lock (QUESTIONS.md
   * Q117, Q127), because W2-DIAL's workers reserve in parallel and another call may have taken the
   * minutes since mayCall ran. Reservations made at the same time are decided one after the other, on
   * one balance: two calls never both take the last 5 minutes, and two reservations for one `callId`
   * hold its 5 minutes once.
   *
   * Called by W2-DIAL right after mayCall allowed the attempt; on a refusal the dialer finishes the
   * attempt with the reason (TaskService.finishAttempt, `skipped`).
   */
  reserveOutbound(tx: OrgTransaction, input: OutboundReservationInput): Promise<OutboundReservation>;

  /**
   * The running clock (14.5 "During a call"): records the call's connected seconds and answers how
   * many more it may run. Concurrent calls draw on one balance: what's left counts the latest reading
   * of each of the organization's calls in progress and each outbound reservation. An outbound call's
   * reservation is topped up as the call uses it ("minute top-ups", 10.2), from what outbound may
   * still use as reserveOutbound counts it. Readings never move the counters; countCall does. A call
   * already counted answers 0. While the organization is suspended every call answers 0, own key
   * included, and its reading is still recorded: a suspended organization takes no calls in or out
   * (BillingAccountEffect), so the runner wraps up the calls in progress. Refuses nothing. Called by
   * W1-RUN on each usage update; at 0 the runner warns and wraps up within 60 s.
   */
  clock(tx: OrgTransaction, input: CallClockInput): Promise<CallClockReading>;

  /**
   * Counts a call's final usage into the cycle (14.4 "What counts") and settles its reservation and
   * readings (14.5). Free: a call rejected as blocked or spam, an outbound call nobody answered, and
   * any call under 10 s (`free` says which). An own-key call's seconds go to the platform-rate meter
   * and never the allowance (BL-7). Other seconds go to the allowance, which inbound and outbound
   * share, while it lasts, with outbound drawing at most 50% of it, measured by the cycle's
   * `outboundSeconds` of every payer, own key included; the rest is overage. Each connected transfer
   * counts once. Once per call: counting the same `callId` again answers the first result and
   * changes nothing. Refuses nothing. Called once a call has ended, in the transaction that records
   * its end: by the runner (W1-RUN) for every call it followed, and by the dialer (W2-DIAL) for an
   * outbound call no runner took, such as one nobody answered (9.1 step 8; 9.2; QUESTIONS.md Q261).
   */
  countCall(tx: OrgTransaction, usage: CountableCallUsage): Promise<CountedCallUsage>;

  /**
   * Whether one more text segment or transfer may be used now (14.3; BL-8; QUESTIONS.md Q237), by the
   * cycle's counted usage. Checked in this order:
   * 1. A suspended organization is refused: `suspended`.
   * 2. A text on the organization's own carrier account (`paidBy: org`) is allowed (BL-7).
   * 3. Allowed while the cycle's count (`textSegments`, `transfers`) is below the allowance that
   *    applies (`BillingAccountEffect.limits`: the plan's, the operator's, or the Free plan's).
   * 4. Past the allowance, refused `allowance_used` where the account may not go past it
   *    (`overageAllowed` false: Free, a managed account without the operator's switch, Free limits
   *    after a grace period or a paid period).
   * 5. With overage, allowed when there is no cap or the plan has no unit prices. Otherwise the
   *    cycle's overage so far is priced as 14.4 rates it (overage seconds in whole minutes, rounded
   *    up, and each text segment and transfer past its allowance, at the account's unit prices), and
   *    one more unit must fit in what the cap leaves; if not, `cap_reached`.
   *
   * It reads and holds nothing: usage is counted by countCall and countTextSegments when it is
   * settled, so a text not yet settled or a transfer on a call still in progress isn't seen. Refuses
   * nothing: a refusal is an answer. Called by CallCommands.transferCall before it queues a transfer,
   * and by CallerVerification before it texts a code; both refuse the tool call with `unavailable`,
   * so the agent offers to take a message (IN-4) or another way to verify.
   */
  checkUse(tx: OrgTransaction, input: AllowanceUseInput): Promise<AllowanceUseCheck>;

  /**
   * Rolls the allowance cycle over (BL-6; QUESTIONS.md Q236) and answers the counters of the cycle
   * that is then current. While the cycle found hasn't ended by the service's clock, it changes
   * nothing. Once it has, the next cycle starts at the instant the last one ended and ends one
   * calendar month later, counted in UTC, on the same day of the month as the organization's cycles
   * or on the month's last day when it has no such day; this repeats until the cycle holds the
   * clock's time, so a job that ran late skips the cycles nobody used. The new cycle's counters are
   * all zero. The ended cycle's row and its counters are kept as they were, for `billing.closeCycle`
   * to rate (14.8). Calls in progress keep their readings and reservations, and countCall counts
   * each into the cycle that is current when it runs. Calling it again changes nothing. Refuses
   * nothing. Called by W1-LIM's own job for every organization, on a schedule short enough that an
   * ended cycle is rolled within minutes.
   */
  rollCycle(tx: OrgTransaction): Promise<BillingCycleCounters>;

  /**
   * Counts a text's settled segments (14.4): the first count adds them, and a later count for the
   * same `carrierMessageId` moves the counter by the difference. Own-key segments (`paidBy: org`) go
   * to `ownKeyTextSegments`, never the allowance (BL-7). Refuses nothing. Called by the carrier
   * webhook's text-status handler (10.1 `sms`; CarrierEvent).
   */
  countTextSegments(tx: OrgTransaction, input: CountableTextSegments): Promise<void>;

  /**
   * The managed account's terms (14.7), or null when the organization's account isn't `managed`.
   * Refuses nothing. Called by W1-API for `GET /v1/ops/orgs` and `GET /v1/ops/orgs/{id}`
   * (`allowances`, `outbound_allowed`; QUESTIONS.md Q253).
   */
  managedTerms(tx: OrgTransaction): Promise<ManagedTerms | null>;

  /**
   * Changes a managed account's terms and answers them as now in force (10.4 `PATCH
   * /v1/ops/orgs/{id}`: allowances, outbound on or off). Whatever `changes` leaves out stays;
   * `callLimitSeconds: null` takes the operator's call limit away. The cycle and its counters stay: new
   * allowances apply from the next check on, to what the cycle has already counted, so an allowance
   * lowered below what was used leaves none of it. Turning outbound off refuses later reservations
   * (`outbound_not_in_plan`) and leaves calls in progress and the reservations they hold alone; it
   * cancels nothing. The overage flag (BillingAccountEffect.overageAllowed; QUESTIONS.md Q128) isn't
   * among the terms and stays.
   *
   * Throws `DomainError('conflict')`, changing nothing, when the account isn't `managed`: putting an
   * organization on a managed plan, or taking it off, is W1-LIM's `PUT` and `DELETE
   * /v1/ops/billing/accounts/{org}/managed` (14.6). Throws `DomainError('invalid_input')`, changing
   * nothing, for an allowance that isn't a whole number of 0 or more, or a call limit that isn't a
   * whole number of 1 or more. Called by W1-API, which checks the permissions first (QUESTIONS.md Q50).
   */
  changeManagedTerms(tx: OrgTransaction, changes: ManagedTermsChanges): Promise<ManagedTerms>;
}
