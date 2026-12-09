// The rules engine (11.2; W2-RULES): `mayCall(task, contact, org, now, counters)`, a pure function.
// The dialer runs it before every attempt (9.2 "claim; mayCall → allow"), and TaskService runs it
// when a task is made, to refuse one that can't be called as things stand (10.4: 422 not-callable).
// Everything it decides from is plain data its caller gathers: the task, the contact with what the
// consent domain knows of its number, the organization with its settings, hours and billing access,
// the time, and counters. It does no I/O and has no clock of its own.

import { z } from 'zod';
import type { ContactId, E164, LocalTime, OrgId, TimeZone } from '../common.ts';
import { NUMBER_GUARD } from '../constants.ts';
import type { ConsentStatus } from '../tools.ts';
import type { BillingOutboundAccess } from './billing-limits.ts';
import type { DnclScrub } from './consent.ts';
import type { OrgOpeningHours } from './knowledge.ts';
import type { CallTask } from './tasks.ts';

/**
 * Why mayCall refused (11.2), one or more per check, in the order the checks run. Stored as
 * `call_tasks.last_reason` (8), sent as `call_task.skipped`'s reason and returned by the API as the
 * 422 `reason` (10.4: `do_not_call`), so the strings are part of `/v1`: add, never rename.
 */
export const MayCallReasonSchema = z.enum([
  // 1. Feature (11.2 step 1; 14.5 for the account's outbound access; 14.3 for the plan's purposes).
  /** `orgs.outbound_enabled_at` isn't set: the operator hasn't turned outbound on (10.4 `/v1/ops/orgs`). */
  'outbound_disabled',
  /** The organization hasn't accepted the current outbound terms (L-5; `orgs.outbound_terms_version`). */
  'terms_not_accepted',
  /** The operator suspended the organization (10.4 `POST /v1/ops/orgs/{id}/suspend`; IN-7). */
  'org_suspended',
  /** The account's plan or state has no outbound: Free, a managed account set off, a cycle past its end (14.5). */
  'outbound_not_in_plan',
  /** `past_due`: outbound pauses at once until the invoice is paid (14.5). */
  'outbound_paused',
  /** The plan allows callbacks and reminders only, and this purpose is neither (14.3). */
  'purpose_not_in_plan',

  // 2. Number guard (11.2 step 2).
  /** The number doesn't belong to a contact of this organization, or the task's contact is gone. */
  'not_a_contact',
  /**
   * Not a number of Canada or the United States, so international. That includes numbers that share
   * +1: the NANP's other countries (the Caribbean and Bermuda) and the US territories (Puerto Rico,
   * the US Virgin Islands, Guam, the Northern Mariana Islands, American Samoa) (QUESTIONS.md Q155).
   */
  'not_nanp',
  /** An N11 code, a 900 or 976 number, a short code, or not a valid NANP number. */
  'restricted_number',

  // 3. Blocks (11.2 step 3).
  /** The contact is blocked (`contacts.blocked_at`). */
  'contact_blocked',
  /** The number is on the organization's do-not-call list (L-2). */
  'do_not_call',
  /** The person opted out on some channel, voice or text (ConsentService.optedOut). */
  'opted_out',

  // 4. Consent (11.2 step 4; 11.1; L-1, L-6).
  /**
   * No voice consent is on record for this purpose (a callback's own request counts, 11.1), or the
   * task sells to a US number and the grant on record wasn't given in writing (L-6; QUESTIONS.md Q233).
   */
  'no_consent',
  /** The latest voice record for this purpose is a withdrawal. */
  'consent_withdrawn',
  /** Selling: no National DNCL scrub of the number, or the last is older than 31 days. */
  'dncl_scrub_stale',
  /** Selling: the last scrub found the number on the National DNCL (L-6). */
  'dncl_listed',

  // 5. Window (11.2 step 5; L-3, L-7).
  /** Before the task's own `not_before` (10.4). */
  'not_before',
  /** Outside the callee's local calling window in some possible time zone (L-3), or the organization's narrower one. */
  'outside_calling_hours',
  /** The organization is closed then: outside its opening hours, or on a closure such as a holiday. */
  'org_closed',

  // 6. Caps (11.2 step 6; L-7).
  /** The organization's calls at once (default 2). */
  'org_concurrent_cap',
  /** The organization's calls a day (default 50). */
  'org_daily_cap',
  /**
   * Outbound used its share of the cycle's included voice minutes: the organization's setting, never
   * more than 50% (14.4).
   */
  'outbound_minutes_cap',
  /** The trunk's calls-per-second limit, paced across all organizations. */
  'trunk_pacing',
  /** The task used its 3 attempts. */
  'task_attempts_cap',
  /** A US number without consent for this purpose was called 3 times in the last 30 days (L-7). */
  'us_3_in_30',
  /** Deployment-wide: the total outbound calls at once. */
  'deployment_cap',
  /**
   * Deployment-wide: the voice engine account's outbound calls, this one included, would reach 60% of
   * its limit.
   */
  'engine_account_cap',

  // 7. Retries and expiry (11.2 step 7).
  /** Less than 4 hours since the task's last attempt. */
  'retry_too_soon',
  /**
   * The last attempt left a voicemail in this same calling window (the day's calling hours, whatever
   * the opening hours): never twice in one window.
   */
  'voicemail_same_window',
  /** The task's `not_after` has passed, or the next time to try would be after it. */
  'expired',
]);
export type MayCallReason = z.infer<typeof MayCallReasonSchema>;

/**
 * The reasons of mayCall's first four checks (feature, number guard, blocks, consent). They depend
 * on neither the time nor the counters, and hold until someone changes the data, so they mean "can't
 * be called as things stand". TaskService.create refuses a new task with one of them (10.4: 422
 * not-callable, `reason`), and TaskService.createCallback holds a callback for staff on one
 * (QUESTIONS.md Q18).
 */
export const MayCallStandingReasonSchema = MayCallReasonSchema.extract([
  'outbound_disabled',
  'terms_not_accepted',
  'org_suspended',
  'outbound_not_in_plan',
  'outbound_paused',
  'purpose_not_in_plan',
  'not_a_contact',
  'not_nanp',
  'restricted_number',
  'contact_blocked',
  'do_not_call',
  'opted_out',
  'no_consent',
  'consent_withdrawn',
  'dncl_scrub_stale',
  'dncl_listed',
]);
export type MayCallStandingReason = z.infer<typeof MayCallStandingReasonSchema>;

/**
 * mayCall's number guard by itself (MayCall step 2 from `+1` on, without the contact check): null for
 * a Canadian or US number that may be dialled, or the reason mayCall would give. It reads only the
 * number. W2-RULES exports the one its mayCall applies, and whatever else sends calls or texts to a
 * number a caller chose is given it: CallerVerification asks it before texting a code (12 "Toll
 * fraud"; QUESTIONS.md Q239). `referenceNumberGuard` below is the reference one.
 */
export type NumberGuard = (phone: E164) => Extract<MayCallReason, 'not_nanp' | 'restricted_number'> | null;

/**
 * NANP area codes outside Canada and the United States, refused as international (11.2 step 2: "a
 * North American (NANP) number ... international numbers are refused"): the Caribbean and Atlantic
 * countries, and the US territories (Puerto Rico, the US Virgin Islands, Guam, the Northern Mariana
 * Islands and American Samoa), the most conservative reading (QUESTIONS.md Q155).
 */
export const NANP_OUTSIDE_CANADA_AND_US: ReadonlySet<string> = new Set([
  '242', // Bahamas
  '246', // Barbados
  '264', // Anguilla
  '268', // Antigua and Barbuda
  '284', // British Virgin Islands
  '340', // US Virgin Islands
  '345', // Cayman Islands
  '441', // Bermuda
  '473', // Grenada
  '649', // Turks and Caicos Islands
  '658', // Jamaica
  '664', // Montserrat
  '670', // Northern Mariana Islands
  '671', // Guam
  '684', // American Samoa
  '721', // Sint Maarten
  '758', // Saint Lucia
  '767', // Dominica
  '784', // Saint Vincent and the Grenadines
  '787', // Puerto Rico
  '809', // Dominican Republic
  '829', // Dominican Republic
  '849', // Dominican Republic
  '868', // Trinidad and Tobago
  '869', // Saint Kitts and Nevis
  '876', // Jamaica
  '939', // Puerto Rico
]);

/** 11.2 step 2 "900/976": the premium-rate area codes, and the premium-rate exchanges (NXX) of every area code. */
const BLOCKED_AREA_CODES: ReadonlySet<string> = new Set(NUMBER_GUARD.BLOCKED_AREA_CODES);
const BLOCKED_EXCHANGES: ReadonlySet<string> = new Set(NUMBER_GUARD.BLOCKED_EXCHANGES);

/**
 * The reference NumberGuard (11.2 step 2, from `+1` on): NANP, then Canada or the US, then a
 * dialable, non-premium number. `referenceMayCall` (fakes) applies it, and the server gives it to
 * CallerVerification until W2-RULES exports the guard its mayCall applies (appointments QUESTIONS.md
 * Q16). It reads only the number.
 */
export const referenceNumberGuard: NumberGuard = (phone) => {
  const prefix = `+${NUMBER_GUARD.NANP_COUNTRY_CODE}`;
  if (!phone.startsWith(prefix)) return 'not_nanp';
  const digits = phone.slice(prefix.length);
  // A short code, or too few or too many digits for NPA-NXX-XXXX.
  if (!/^\d{10}$/.test(digits)) return 'restricted_number';
  const areaCode = digits.slice(0, 3);
  const exchange = digits.slice(3, 6);
  if (NANP_OUTSIDE_CANADA_AND_US.has(areaCode)) return 'not_nanp';
  const valid = /^[2-9]\d\d$/;
  if (!valid.test(areaCode) || !valid.test(exchange)) return 'restricted_number';
  if (isN11(areaCode) || isN11(exchange)) return 'restricted_number';
  if (BLOCKED_AREA_CODES.has(areaCode) || BLOCKED_EXCHANGES.has(exchange)) return 'restricted_number';
  return null;
};

/** 211, 311 ... 911: three-digit service codes, never an area code or an exchange. */
function isN11(code: string): boolean {
  return code[1] === '1' && code[2] === '1';
}

/**
 * The task as mayCall reads it (11.2): the call task's own fields (tasks.ts), plus whether it
 * sells. The dialer passes the task it claimed (TaskService.startAttempt), so `attempts` counts the
 * calls placed before this one.
 */
export type MayCallTask = Pick<
  CallTask,
  | 'id'
  | 'contactId'
  | 'phone'
  | 'purpose'
  | 'subject'
  | 'campaignId'
  | 'attempts'
  | 'lastAttemptAt'
  | 'lastAttemptOutcome'
  | 'notBefore'
  | 'notAfter'
> & {
  /** True for purpose `selling`, and for every task of a campaign marked selling (8 `campaigns.selling`; L-6). */
  selling: boolean;
};

/**
 * The task's contact and what the consent domain knows of its number (8 `contacts`; ConsentService).
 * Pass null when the task's contact no longer exists: mayCall answers `not_a_contact`.
 */
export interface MayCallContact {
  id: ContactId;
  /** The contact's number (`contacts.e164`); the number guard compares it with the task's. */
  phone: E164;
  /**
   * `contacts.timezone`; null when unknown, and mayCall then uses every time zone of the number's
   * area code (11.2 step 5). Copy ContactRecord.timeZone as it is; never default it to the
   * organization's zone.
   */
  timeZone: TimeZone | null;
  /** `contacts.blocked_at` is set. */
  blocked: boolean;
  /** ConsentService.doNotCall found a live entry for the number (L-2). */
  doNotCall: boolean;
  /** ConsentService.optedOut: an opt-out on any channel (11.2 step 3). */
  optedOut: boolean;
  /**
   * ConsentService.taskConsent for this number and the task's purpose (11.2 step 4; CONSENT_BASIS:
   * a confirmation or reschedule stands on the reminder consent captured at booking); null when none
   * is recorded.
   */
  consent: ConsentStatus | null;
  /**
   * ConsentService.taskConsentInWriting for this number and the task's purpose: the grant in `consent`
   * was given in writing. Read for selling to a US number only (L-6: "prior express written consent
   * (US)"; QUESTIONS.md Q233). Pass false when `consent` isn't `granted`.
   */
  consentInWriting: boolean;
  /**
   * ConsentService.dnclScrub: the number's last National DNCL scrub; null when never scrubbed. Read
   * for selling only.
   */
  dnclScrub: DnclScrub | null;
}

/** A daily calling period in the callee's local time (L-3): from `start` to `end`, the same day. */
export interface CallingHours {
  start: LocalTime;
  end: LocalTime;
}

/**
 * The organization's own outbound window (10.4 `/v1/org` "outbound window"), in the callee's local
 * time like L-3's. It can only narrow L-3's window (weekdays 9:00–20:30, weekends 10:00–18:00): mayCall
 * intersects the two, so a wider setting changes nothing.
 */
export interface OrgCallingWindow {
  /** Monday to Friday; null: no calls on weekdays. */
  weekdays: CallingHours | null;
  /** Saturday and Sunday; null: no calls on weekends. */
  weekends: CallingHours | null;
}

/**
 * The organization's outbound caps in force: its settings, which default to the design's (11.2 step
 * 6; 18 "Outbound defaults"). A setting may only lower the defaults (the `/v1/org` route refuses
 * more); mayCall uses `concurrentCalls` and `callsPerDay` as given (QUESTIONS.md Q119).
 */
export interface OrgOutboundCaps {
  /** Calls at once (default 2). */
  concurrentCalls: number;
  /** Calls placed per day, the organization's local day (default 50). */
  callsPerDay: number;
  /**
   * The share of the cycle's included voice minutes outbound may use, in percent (default 50). It can
   * only lower 14.4's 50% (OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO): mayCall uses the smaller
   * of the two, so a higher setting changes nothing (QUESTIONS.md Q119).
   */
  monthlyMinutesPercent: number;
}

/** The organization as mayCall reads it (8 `orgs`; BillingLimits.effect; KnowledgeService.openingHours). */
export interface MayCallOrg {
  id: OrgId;
  /** `orgs.outbound_enabled_at` is set (11.2 step 1). */
  outboundEnabled: boolean;
  /** `orgs.outbound_terms_version` is the current terms version (L-5). */
  outboundTermsAccepted: boolean;
  /** BillingAccountEffect.suspended. */
  suspended: boolean;
  /** BillingAccountEffect.outbound: what the account's state and plan allow (14.5, 14.3). */
  billingOutbound: BillingOutboundAccess;
  /** The organization's narrower window; null when it set none, so L-3's applies alone. */
  callingWindow: OrgCallingWindow | null;
  /** Its opening hours and closures, in its own time zone: calls happen only while it is open (11.2 step 5). */
  openingHours: OrgOpeningHours;
  caps: OrgOutboundCaps;
}

/**
 * Counts the dialer gathers just before mayCall (11.2 step 6; L-7). Organization counts come from
 * the organization's data; trunk, deployment and engine-account counts span organizations, and the
 * dialer reads them before it opens the organization's transaction.
 */
export interface MayCallCounters {
  /** The organization's outbound calls in progress now. */
  orgCallsInProgress: number;
  /** Outbound calls the organization placed today, its local day. */
  orgCallsToday: number;
  /**
   * Outbound seconds this cycle, every payer, plus what calls in progress hold (BillingCycleCounters
   * `outboundSeconds` + `heldOutboundSeconds`).
   */
  orgOutboundSeconds: number;
  /** The cycle's included voice seconds: included minutes × 60 (BillingCycleCounters `includedSeconds`). */
  includedSeconds: number;
  /**
   * When the cycle ends and the minutes reset (BL-6): the next time to try after
   * `outbound_minutes_cap` while it is after now. From the cycle's end until `BillingLimits.rollCycle` rolls
   * the cycle over it isn't, and mayCall then answers a short delay (MayCall step 6; QUESTIONS.md
   * Q157, Q159).
   */
  cycleEnd: Date;
  /**
   * When this organization called the task's number in the 30 days before now, any task, in no set
   * order (L-7 3-in-30).
   */
  recentCallsToNumber: Date[];
  /** Calls started in the last second on the trunk this call will use, across all organizations. */
  trunkCallsLastSecond: number;
  /** The carrier's calls-per-second limit for that trunk. */
  trunkCallsPerSecond: number;
  /** Outbound calls in progress across the deployment. */
  deploymentCallsInProgress: number;
  /** The deployment's configured maximum of outbound calls at once. */
  deploymentMaxCalls: number;
  /** Outbound calls in progress on the voice engine account this call will use. */
  engineAccountOutboundCalls: number;
  /**
   * That account's limit of calls at once. Outbound stays below 60% of it with this call counted
   * (OUTBOUND_CAPS.DEPLOYMENT_SHARE_OF_ENGINE_LIMIT_RATIO): `engine_account_cap` once
   * `engineAccountOutboundCalls` + 1 reaches 60% of the limit, so with a limit of 50, 28 calls in
   * progress allow and 29 refuse (QUESTIONS.md Q156).
   */
  engineAccountCallLimit: number;
}

/**
 * mayCall's answer (11.2): allow, or the first failing check's reason with the next time to try.
 * `nextAttemptAt` is null when the task can't be called as things stand (a feature, number guard,
 * block or consent reason, `task_attempts_cap`, `expired`, or a window that never opens). It is never
 * after the task's `not_after`: when it would be, the answer is `expired` with null. Every next time
 * to try is after `now`. Each check answers the time its own step names, which is never then moved
 * into the window, so `retry_too_soon`, `outbound_minutes_cap`, `us_3_in_30` and the short delays may
 * name a time outside it: the window answers when the dialer tries then (QUESTIONS.md Q157).
 */
export type MayCallResult = { allow: true } | { allow: false; reason: MayCallReason; nextAttemptAt: Date | null };

/**
 * The rules engine (11.2), pure and deterministic: the same arguments give the same answer. It runs
 * the checks in order and answers with the first that fails.
 *
 * 1. **Feature:** `outboundEnabled`, `outboundTermsAccepted`, not `suspended`, and `billingOutbound`
 *    allows the purpose: `off`, `paused`, or `callbacks_and_reminders` with a purpose outside
 *    BILLING_CALLBACKS_AND_REMINDERS_PURPOSES refuse. A campaign's task (`campaignId` set) and a
 *    selling task need `all`, whatever their purpose (14.3: campaigns are Pro's).
 * 2. **Number guard**, in this order: the task's own contact (`contact.id` is `task.contactId`) with
 *    the task's number, else `not_a_contact`; `+1`, else `not_nanp`; exactly ten digits after it,
 *    else `restricted_number` (a short code such as +124273, whatever its first digits); then an area
 *    code of another NANP country or of a US territory answers `not_nanp` (see `not_nanp`), before the
 *    restrictions, so +18769110101 is `not_nanp` though its exchange is N11, while every other area
 *    code passes this check, toll-free and unknown ones included; then N11, an area code or exchange
 *    starting with 0 or 1, a blocked area code or a blocked exchange (NUMBER_GUARD: 900/976) answer
 *    `restricted_number`.
 * 3. **Blocks:** `blocked`, `doNotCall`, `optedOut`.
 * 4. **Consent** (11.1): `consent` is `granted` for the purpose. A callback with none recorded passes
 *    when its subject is a message, because the person's request is its basis (TaskService.create
 *    makes sure the message asked for a callback to the task's number; QUESTIONS.md Q160); that never
 *    covers selling, which needs a grant (L-6). Selling to a US number (step 6 says which numbers
 *    are US) needs that grant in writing: with `consentInWriting` false the answer is `no_consent`,
 *    so a yes spoken on a call never carries a selling call to the US, while a Canadian number is
 *    called on any grant (L-6: "prior express written consent (US)"; QUESTIONS.md Q233). Selling also
 *    needs a scrub no older than 31 days that didn't list the number.
 * 5. **Window:** not before `notBefore`; inside L-3's window (and L-7's for selling to a US number)
 *    narrowed by `callingWindow` in every possible time zone of the callee (the contact's, else every
 *    zone of the area code; an area code with no zone of its own, such as toll-free, or one the
 *    implementation's table doesn't know, takes every zone of Canada and the 50 states, from
 *    Newfoundland to Hawaii; QUESTIONS.md Q120), DST included; and while the organization is open by
 *    `openingHours`, closures included. The next time to try is the next moment all of them allow.
 * 6. **Caps:** `orgCallsInProgress` below `caps.concurrentCalls`; `orgCallsToday` below
 *    `caps.callsPerDay` (next: the next day's window); `orgOutboundSeconds` plus the 5 minutes the
 *    dialer will reserve within the smaller of `caps.monthlyMinutesPercent` and 50% (14.4) of
 *    `includedSeconds` (next: `cycleEnd`, or now plus a short delay, as below, when `cycleEnd` isn't
 *    after now, the cycle not yet rolled over); the trunk's pace; `attempts` below 3 (next: null);
 *    for a US number (one that passed step 2 with an area code that isn't Canada's, toll-free and
 *    unknown area codes included; QUESTIONS.md Q120) whose `consent` isn't `granted` (QUESTIONS.md
 *    Q123), fewer than 3 `recentCallsToNumber` in the 30 days before now, where a call exactly 30
 *    days old no longer counts (next: when the oldest of the latest 3 turns 30 days old);
 *    `deploymentCallsInProgress` below `deploymentMaxCalls`; `engineAccountOutboundCalls` plus this
 *    call below 60% of `engineAccountCallLimit` (a limit of 50: 28 in progress pass, 29 refuse).
 *    Caps that free up by themselves (the organization's, the deployment's and the engine account's
 *    calls at once, and the trunk's pace) answer now plus a short delay the implementation chooses,
 *    more than zero and at most 15 minutes (QUESTIONS.md Q157).
 * 7. **Retries:** at least 4 hours after `lastAttemptAt` (next: `lastAttemptAt` plus 4 hours); after
 *    a `voicemail` attempt, not in the same window: the stretch of calling hours that contains
 *    `lastAttemptAt` (L-3's window, and L-7's for US selling, narrowed by `callingWindow` and
 *    intersected over every possible zone, as in step 5). The opening hours and closures don't split
 *    it, so a lunch break doesn't start a new window (next: the first moment step 5 allows at or
 *    after that stretch ends; QUESTIONS.md Q122); `notAfter` not passed.
 *
 * Every number from the design lives in constants.ts (README rule 7): NUMBER_GUARD, OUTBOUND_CONSENT,
 * CALLING_WINDOWS, OUTBOUND_CAPS (defaults of `caps`), OUTBOUND_RETRIES and
 * OUTBOUND_DIALING.RESERVED_SECONDS. Step 6's 15-minute bound on a short delay is this contract's own,
 * not the design's (QUESTIONS.md Q157). Called by W2-DIAL before each attempt and by TaskService when
 * a task is made; implemented by W2-RULES.
 */
export type MayCall = (
  task: MayCallTask,
  contact: MayCallContact | null,
  org: MayCallOrg,
  now: Date,
  counters: MayCallCounters,
) => MayCallResult;
