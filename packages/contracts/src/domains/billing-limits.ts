// An organization's voice minutes and its account state's effect, at the moments 14.5 names: call
// setup, the dialer, during a call, and when a call's usage is final, with counters kept by 14.4
// "What counts" (W1-LIM). The implementation emits the allowance and cap events
// (`billing.allowance_80`, `billing.allowance_exhausted`, `billing.cap_reached`) through W1-EVT and
// emails billing managers (14.5); this contract doesn't model either.

import { z } from 'zod';
import type { CallId, CallTaskId, Direction, OrgTransaction, PaidBy } from '../common.ts';
import type { OutboundPurpose } from '../tools.ts';
import type { BillingAccountState } from '../vendors/billing-provider.ts';
import { MayCallReasonSchema } from './rules.ts';

/**
 * What outbound may do now, from the account's state and plan (14.5 table; 14.3 plan `outbound`):
 * - `off`: no outbound (Free; a managed account set off; Free limits after a canceled plan's cycle).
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
 * | `canceled`, until the cycle ends | `plan` | as `active` | the plan's |
 * | `canceled`, after | `free` | false | `off` |
 *
 * Suspension is the operator's, apart from the state: a suspended organization takes no calls in
 * or out, whatever the rest says.
 */
export interface BillingAccountEffect {
  state: BillingAccountState;
  /** Suspended by the operator (10.4 `POST /v1/ops/orgs/{id}/suspend`; IN-7). */
  suspended: boolean;
  /** Whose allowances apply now: the plan's, the Free plan's, or the operator's (managed; 14.7). */
  limits: 'plan' | 'free' | 'managed';
  /**
   * Whether calls may go past the allowance, into overage up to the cap: "the plan allows overage"
   * (14.5 "Call setup"; BL-8). One flag for both directions: checkInbound, reserveOutbound and clock
   * all read it.
   */
  overageAllowed: boolean;
  outbound: BillingOutboundAccess;
  /** `past_due`: when its 7 days of grace end and Free limits apply (14.5); null in every other state. */
  graceEndsAt: Date | null;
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
       * answers `outbound_minutes_cap` until `billing.closeCycle` rolls the cycle over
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

/** A text's segments as the carrier settled them (14.4 "Text segments"; CarrierEvent text status). */
export interface CountableTextSegments {
  /** The carrier's ID for the text. A later count for the same text replaces the earlier one. */
  carrierMessageId: string;
  segments: number;
  /** Who paid the carrier for the text: the organization's own carrier account (`org`) or ours (7.5; BL-7). */
  paidBy: PaidBy;
}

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
 * Cycle roll-over is `billing.closeCycle`'s (14.8: "the next cycle's row"; BL-6), not BillingLimits':
 * these methods read and count into the cycle row they find, also past its end until closeCycle has
 * run (OutboundReservation.nextAttemptAt; QUESTIONS.md Q159).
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
   * changes nothing. Refuses nothing. Called by W1-LIM's own job when a call has ended, after the
   * runner or the dialer finished it (9.1 step 8; 9.2).
   */
  countCall(tx: OrgTransaction, usage: CountableCallUsage): Promise<CountedCallUsage>;

  /**
   * Counts a text's settled segments (14.4): the first count adds them, and a later count for the
   * same `carrierMessageId` moves the counter by the difference. Own-key segments (`paidBy: org`) go
   * to `ownKeyTextSegments`, never the allowance (BL-7). Refuses nothing. Called by the carrier
   * webhook's text-status handler (10.1 `sms`; CarrierEvent).
   */
  countTextSegments(tx: OrgTransaction, input: CountableTextSegments): Promise<void>;
}
