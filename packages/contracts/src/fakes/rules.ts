// The rules engine's reference implementation (11.2; W2-RULES), and a fake of it for the tests of
// its callers (TaskService, W2-DIAL). `referenceMayCall` is the executable specification W2-RULES
// starts from: it passes the whole mayCall contract suite (suites/rules.ts), the table of every
// reason, time zone, DST change, holiday, selling and not selling (20.5 W2-RULES; 16 "Rules
// engine"). Like mayCall itself it is pure: no clock, no I/O, no state. `FakeMayCall` wraps it with
// test controls: refuse the next calls with a given reason, and read back every call it answered.
//
// Time zones come from the runtime's IANA data (Intl), so DST follows each zone's own rules; CI, the
// image and local runs give both runtimes the same tz release (toolchain/ci/README.md "Time zone
// data"). Area codes are mapped to their zones by a table here: all of Canada's geographic area
// codes, and a sample of the United States' (W2-RULES keeps the full table). An area code the table
// doesn't know takes every North American zone, the most conservative window (QUESTIONS.md Q120).

import type { LocalDate, TimeZone } from '../common.ts';
import {
  CALLING_WINDOWS,
  NUMBER_GUARD,
  OUTBOUND_CAPS,
  OUTBOUND_CONSENT,
  OUTBOUND_DIALING,
  OUTBOUND_RETRIES,
} from '../constants.ts';
import { BILLING_CALLBACKS_AND_REMINDERS_PURPOSES } from '../domains/billing-limits.ts';
import type { OrgOpeningHours } from '../domains/knowledge.ts';
import {
  type CallingHours,
  type MayCall,
  type MayCallContact,
  type MayCallCounters,
  type MayCallOrg,
  type MayCallReason,
  MayCallReasonSchema,
  type MayCallResult,
  MayCallStandingReasonSchema,
  type MayCallTask,
  type NumberGuard,
} from '../domains/rules.ts';
import type { Weekday } from '../tools.ts';

const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * The delays `referenceMayCall` adds to now for the caps that free up by themselves (11.2 step 6:
 * "answer now plus a short delay the implementation chooses"). Not design numbers: the reference's
 * own choice, within MayCall step 6's bound of more than zero and at most 15 minutes (QUESTIONS.md
 * Q157).
 */
export const REFERENCE_MAY_CALL_SHORT_DELAYS_MS = {
  /** Calls at once (the organization's, the deployment's, the engine account's): about one call's setup. */
  CALLS_AT_ONCE: MINUTE_MS,
  /** The trunk's calls-per-second pace (12 "Toll fraud"; 13.2): the next second. */
  TRUNK_PACING: SECOND_MS,
} as const;

/** 11.2 step 2 "900/976": the premium-rate area codes, and the premium-rate exchanges (NXX) of every area code. */
const BLOCKED_AREA_CODES: ReadonlySet<string> = new Set(NUMBER_GUARD.BLOCKED_AREA_CODES);
const BLOCKED_EXCHANGES: ReadonlySet<string> = new Set(NUMBER_GUARD.BLOCKED_EXCHANGES);

/**
 * NANP area codes outside Canada and the United States, refused as international (11.2 step 2: "a
 * North American (NANP) number ... international numbers are refused"): the Caribbean and Atlantic
 * countries, and the US territories (Puerto Rico, the US Virgin Islands, Guam, the Northern Mariana
 * Islands and American Samoa), the most conservative reading (QUESTIONS.md Q155).
 */
const NANP_OUTSIDE_CANADA_AND_US: ReadonlySet<string> = new Set([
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

type ZoneRows = ReadonlyArray<readonly [readonly string[], readonly TimeZone[]]>;

function zoneTable(rows: ZoneRows): ReadonlyMap<string, readonly TimeZone[]> {
  const table = new Map<string, readonly TimeZone[]>();
  for (const [areaCodes, zones] of rows) {
    for (const areaCode of areaCodes) table.set(areaCode, zones);
  }
  return table;
}

/**
 * Every time zone each of Canada's geographic area codes covers (11.2 step 5 "the possible time
 * zones"), overlays included, as of 2026. Where a province spans zones, its area codes take all of
 * them: British Columbia's Mountain-time east, Quebec's Magdalen Islands and Lower North Shore,
 * Saskatchewan's border towns, northwestern Ontario, Labrador and the territories.
 */
const CANADA_AREA_CODE_ZONES = zoneTable([
  [['403', '587', '780', '825', '368'], ['America/Edmonton']],
  [['604'], ['America/Vancouver']],
  [
    ['250', '778', '236', '672', '257'],
    ['America/Vancouver', 'America/Edmonton', 'America/Creston', 'America/Dawson_Creek', 'America/Fort_Nelson'],
  ],
  [['204', '431', '584'], ['America/Winnipeg']],
  [['506', '428'], ['America/Moncton']],
  [
    ['709', '879'],
    ['America/St_Johns', 'America/Goose_Bay'],
  ],
  [['902', '782'], ['America/Halifax']],
  [
    ['416', '647', '437', '942', '905', '289', '365', '742', '519', '226', '548', '382', '613', '343', '753'],
    ['America/Toronto'],
  ],
  [['705', '249', '683'], ['America/Toronto']],
  [['807'], ['America/Toronto', 'America/Winnipeg', 'America/Atikokan']],
  [['514', '438', '263', '450', '579', '354', '819', '873', '468'], ['America/Toronto']],
  [
    ['418', '581', '367'],
    ['America/Toronto', 'America/Halifax', 'America/Blanc-Sablon'],
  ],
  [
    ['306', '639', '474'],
    ['America/Regina', 'America/Edmonton', 'America/Winnipeg'],
  ],
  [
    ['867'],
    [
      'America/Whitehorse',
      'America/Dawson',
      'America/Yellowknife',
      'America/Inuvik',
      'America/Cambridge_Bay',
      'America/Rankin_Inlet',
      'America/Resolute',
      'America/Iqaluit',
      'America/Atikokan',
    ],
  ],
]);

/** A sample of US area codes and their zones; every other US area code takes NORTH_AMERICAN_ZONES. */
const US_AREA_CODE_ZONES = zoneTable([
  [['212', '646', '332', '917', '718', '347', '929', '202', '617', '857', '305', '786'], ['America/New_York']],
  [['312', '773', '872', '214', '469', '972', '713', '281', '832'], ['America/Chicago']],
  [['303', '720'], ['America/Denver']],
  [['602', '480', '623'], ['America/Phoenix']],
  [['928'], ['America/Phoenix', 'America/Denver']],
  [['213', '310', '323', '424', '818', '415', '628', '206', '702', '725'], ['America/Los_Angeles']],
  [
    ['208', '986'],
    ['America/Boise', 'America/Los_Angeles'],
  ],
  [['850'], ['America/New_York', 'America/Chicago']],
  [['907'], ['America/Anchorage', 'America/Adak']],
  [['808'], ['Pacific/Honolulu']],
]);

/**
 * Every offset and DST rule Canada and the United States use, from Newfoundland to Hawaii: the
 * possible zones of a number whose area code has none on record, such as a toll-free number.
 */
const NORTH_AMERICAN_ZONES: readonly TimeZone[] = [
  'America/St_Johns',
  'America/Halifax',
  'America/Blanc-Sablon',
  'America/Toronto',
  'America/Atikokan',
  'America/Winnipeg',
  'America/Regina',
  'America/Edmonton',
  'America/Phoenix',
  'America/Whitehorse',
  'America/Vancouver',
  'America/Anchorage',
  'America/Adak',
  'Pacific/Honolulu',
];

/** The reasons whose next time to try is always null (MayCallResult). */
const NO_NEXT_TIME: ReadonlySet<MayCallReason> = new Set<MayCallReason>([
  ...MayCallStandingReasonSchema.options,
  'task_attempts_cap',
  'expired',
]);

/**
 * The reasons whose next time to try is always set (MayCall steps 6 and 7): the caps that free up by
 * themselves, `outbound_minutes_cap`, `us_3_in_30` and `retry_too_soon`. A time after the task's
 * `notAfter` makes the answer `expired` instead (MayCallResult). Neither this set nor NO_NEXT_TIME
 * holds the window's reasons, `org_daily_cap` or `voicemail_same_window`: their next time is null when
 * the window never opens.
 */
const ALWAYS_NEXT_TIME: ReadonlySet<MayCallReason> = new Set<MayCallReason>([
  'org_concurrent_cap',
  'outbound_minutes_cap',
  'trunk_pacing',
  'us_3_in_30',
  'deployment_cap',
  'engine_account_cap',
  'retry_too_soon',
]);

/** A number the guard let through (11.2 step 2). */
interface CallableNumber {
  callable: true;
  /** Canada or the United States, by area code: only US numbers are under L-7. */
  country: 'CA' | 'US';
  /** Every zone of the area code (11.2 step 5). */
  zones: readonly TimeZone[];
}

type NumberCheck = CallableNumber | { callable: false; reason: 'not_nanp' | 'restricted_number' };

/**
 * mayCall (11.2), the reference: the checks in order, answering with the first that fails and the
 * next time to try, which is never after the task's `notAfter` (answered `expired` instead).
 *
 * 1. Feature: `outboundEnabled`, `outboundTermsAccepted`, not `suspended`, and `billingOutbound`:
 *    `off`, `paused`, or `callbacks_and_reminders` for a purpose outside
 *    BILLING_CALLBACKS_AND_REMINDERS_PURPOSES, a campaign's task or a selling one (14.3: Starter has
 *    callbacks and reminders, Pro "also campaigns").
 * 2. Number guard: the task's own contact, whose number is the task's; `+1` and ten digits; an area
 *    code of Canada or the US; not N11, a blocked area code (900, 976) or exchange (976) of
 *    NUMBER_GUARD, a short code or an invalid NANP number.
 * 3. Blocks: `blocked`, `doNotCall`, `optedOut`.
 * 4. Consent: `contact.consent` is ConsentService.taskConsent's answer for the task's purpose, taken
 *    as given: for a confirmation or a reschedule it already answers by the reminder consent captured
 *    at booking (CONSENT_BASIS). `withdrawn` refuses; no record refuses but for a callback whose
 *    subject is the message it was asked in (11.1), unless it sells. Selling needs a scrub no older
 *    than 31 days that didn't list the number (L-6).
 * 5. Window: not before `notBefore`; L-3's window (L-7's too, selling to a US number) narrowed by the
 *    organization's, in every possible zone; the organization open by its hours and closures. Next:
 *    the first moment all of them allow, null when that never comes.
 * 6. Caps: calls at once; calls today (next: the first moment the window allows on the
 *    organization's next local day); outbound minutes plus the 5 minutes to reserve within
 *    `monthlyMinutesPercent`, never more than 50% (14.4), of `includedSeconds` (next: `cycleEnd`, or
 *    now plus REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE when `cycleEnd` isn't after now); the
 *    trunk's pace; 3 attempts (next: null); US 3-in-30 without granted consent, a call exactly 30
 *    days old no longer counting (next: when the oldest of the latest 3 turns 30 days old, so only 2
 *    remain); deployment calls at once; the engine account's outbound, this call counted, below 60%
 *    of its limit (Q156). Calls at once and pacing answer now plus REFERENCE_MAY_CALL_SHORT_DELAYS_MS.
 * 7. Retries: 4 hours after `lastAttemptAt` (next: then); after a voicemail, not in the same calling
 *    window (next: the first moment the window allows after that one closes); `notAfter` not passed.
 */
export const referenceMayCall: MayCall = (task, contact, org, now, counters) => {
  const at = now.getTime();
  const answer = (reason: MayCallReason, next: number | null): MayCallResult => refusal(task, reason, next);

  // 1. Feature (11.2 step 1; L-5; 14.5; 14.3).
  const feature = featureRefusal(task, org);
  if (feature !== null) return answer(feature, null);

  // 2. Number guard (11.2 step 2).
  if (contact === null || contact.id !== task.contactId || contact.phone !== task.phone) {
    return answer('not_a_contact', null);
  }
  const number = checkNumber(task.phone);
  if (!number.callable) return answer(number.reason, null);

  // 3. Blocks (11.2 step 3; L-2).
  if (contact.blocked) return answer('contact_blocked', null);
  if (contact.doNotCall) return answer('do_not_call', null);
  if (contact.optedOut) return answer('opted_out', null);

  // 4. Consent (11.2 step 4; 11.1; L-1, L-6).
  const consent = consentRefusal(task, contact, number, at);
  if (consent !== null) return answer(consent, null);

  // 5. Window (11.2 step 5; L-3, L-7).
  const window = new CallWindow(task, contact, org, number);
  const notBefore = task.notBefore.getTime();
  const windowReason: MayCallReason | null =
    at < notBefore
      ? 'not_before'
      : !window.inCallingHours(at)
        ? 'outside_calling_hours'
        : !window.isOpen(at)
          ? 'org_closed'
          : null;
  if (windowReason !== null) return answer(windowReason, window.firstAllowedAt(Math.max(at, notBefore)));

  // 6. Caps (11.2 step 6; L-7; 14.4; 13.2).
  const cap = capRefusal(task, contact, org, counters, number, window, at);
  if (cap !== null) return answer(cap.reason, cap.next);

  // 7. Retries and expiry (11.2 step 7).
  if (task.lastAttemptAt !== null) {
    const last = task.lastAttemptAt.getTime();
    if (at < last + OUTBOUND_RETRIES.MIN_GAP_MS) return answer('retry_too_soon', last + OUTBOUND_RETRIES.MIN_GAP_MS);
    // OUTBOUND_RETRIES.ATTEMPTS_PER_WINDOW_AFTER_VOICEMAIL is 1: a voicemail closes its window to the task.
    if (task.lastAttemptOutcome === 'voicemail') {
      const block = window.callingBlockAt(last);
      if (block !== null && at < block[1]) return answer('voicemail_same_window', window.firstAllowedAt(block[1]));
    }
  }
  if (task.notAfter !== null && at > task.notAfter.getTime()) return answer('expired', null);
  return { allow: true };
};

/** A refusal with its next time to try, which is never after `notAfter`: then the task has expired. */
function refusal(task: MayCallTask, reason: MayCallReason, next: number | null): MayCallResult {
  if (next !== null && task.notAfter !== null && next > task.notAfter.getTime()) {
    return { allow: false, reason: 'expired', nextAttemptAt: null };
  }
  return { allow: false, reason, nextAttemptAt: next === null ? null : new Date(next) };
}

function featureRefusal(task: MayCallTask, org: MayCallOrg): MayCallReason | null {
  if (!org.outboundEnabled) return 'outbound_disabled';
  if (!org.outboundTermsAccepted) return 'terms_not_accepted';
  if (org.suspended) return 'org_suspended';
  if (org.billingOutbound === 'off') return 'outbound_not_in_plan';
  if (org.billingOutbound === 'paused') return 'outbound_paused';
  if (
    org.billingOutbound === 'callbacks_and_reminders' &&
    (!BILLING_CALLBACKS_AND_REMINDERS_PURPOSES.includes(task.purpose) || task.campaignId !== null || task.selling)
  ) {
    return 'purpose_not_in_plan';
  }
  return null;
}

/** The number guard `referenceMayCall` applies in step 2, by itself (NumberGuard). */
export const referenceNumberGuard: NumberGuard = (phone) => {
  const number = checkNumber(phone);
  return number.callable ? null : number.reason;
};

/** 11.2 step 2: NANP, then Canada or the US, then a dialable, non-premium number. */
function checkNumber(phone: string): NumberCheck {
  const prefix = `+${NUMBER_GUARD.NANP_COUNTRY_CODE}`;
  if (!phone.startsWith(prefix)) return { callable: false, reason: 'not_nanp' };
  const digits = phone.slice(prefix.length);
  // A short code, or too few or too many digits for NPA-NXX-XXXX.
  if (!/^\d{10}$/.test(digits)) return { callable: false, reason: 'restricted_number' };
  const areaCode = digits.slice(0, 3);
  const exchange = digits.slice(3, 6);
  if (NANP_OUTSIDE_CANADA_AND_US.has(areaCode)) return { callable: false, reason: 'not_nanp' };
  const valid = /^[2-9]\d\d$/;
  if (!valid.test(areaCode) || !valid.test(exchange)) return { callable: false, reason: 'restricted_number' };
  if (isN11(areaCode) || isN11(exchange)) return { callable: false, reason: 'restricted_number' };
  if (BLOCKED_AREA_CODES.has(areaCode) || BLOCKED_EXCHANGES.has(exchange)) {
    return { callable: false, reason: 'restricted_number' };
  }
  const canadian = CANADA_AREA_CODE_ZONES.get(areaCode);
  if (canadian !== undefined) return { callable: true, country: 'CA', zones: canadian };
  return { callable: true, country: 'US', zones: US_AREA_CODE_ZONES.get(areaCode) ?? NORTH_AMERICAN_ZONES };
}

/** 211, 311 ... 911: three-digit service codes, never an area code or an exchange. */
function isN11(code: string): boolean {
  return code[1] === '1' && code[2] === '1';
}

/**
 * 11.2 step 4, on ConsentService.taskConsent's answer as given (MayCallContact.consent): it already
 * read the task's consent basis (CONSENT_BASIS), so every purpose is decided the same way here.
 */
function consentRefusal(
  task: MayCallTask,
  contact: MayCallContact,
  number: CallableNumber,
  at: number,
): MayCallReason | null {
  if (contact.consent === 'withdrawn') return 'consent_withdrawn';
  if (contact.consent === null) {
    // 11.1: a callback's consent basis is the person's request, stored as the task's subject. It
    // covers the callback, never telemarketing (L-6): a selling task needs a grant.
    const requested = task.purpose === 'callback' && task.subject?.kind === 'message' && !task.selling;
    if (!requested) return 'no_consent';
  }
  // L-6: selling to a US number needs prior express written consent, so a spoken grant isn't enough.
  if (task.selling && number.country === 'US' && !contact.consentInWriting) return 'no_consent';
  if (task.selling) {
    const scrub = contact.dnclScrub;
    if (scrub === null || at - scrub.checkedAt.getTime() > OUTBOUND_CONSENT.DNCL_SCRUB_MAX_AGE_DAYS * DAY_MS) {
      return 'dncl_scrub_stale';
    }
    if (scrub.listed) return 'dncl_listed';
  }
  return null;
}

function capRefusal(
  task: MayCallTask,
  contact: MayCallContact,
  org: MayCallOrg,
  counters: MayCallCounters,
  number: CallableNumber,
  window: CallWindow,
  at: number,
): { reason: MayCallReason; next: number | null } | null {
  const callsAtOnce = at + REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE;
  if (counters.orgCallsInProgress >= org.caps.concurrentCalls)
    return { reason: 'org_concurrent_cap', next: callsAtOnce };
  if (counters.orgCallsToday >= org.caps.callsPerDay) {
    const zone = org.openingHours.timeZone;
    const tomorrow = instantOf(addDays(localDateOf(at, zone), 1), '00:00', zone);
    return { reason: 'org_daily_cap', next: window.firstAllowedAt(tomorrow) };
  }
  // 14.4: outbound may use at most 50% of the allowance, whatever the organization set (Q119).
  const percent = Math.min(org.caps.monthlyMinutesPercent, OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO * 100);
  if ((counters.orgOutboundSeconds + OUTBOUND_DIALING.RESERVED_SECONDS) * 100 > percent * counters.includedSeconds) {
    // A cycle that has ended but not rolled over yet (Q159) is tried again shortly, never in the past (Q157).
    const cycleEnd = counters.cycleEnd.getTime();
    return { reason: 'outbound_minutes_cap', next: cycleEnd > at ? cycleEnd : callsAtOnce };
  }
  if (counters.trunkCallsLastSecond >= counters.trunkCallsPerSecond) {
    return { reason: 'trunk_pacing', next: at + REFERENCE_MAY_CALL_SHORT_DELAYS_MS.TRUNK_PACING };
  }
  if (task.attempts >= OUTBOUND_CAPS.ATTEMPTS_PER_TASK) return { reason: 'task_attempts_cap', next: null };
  if (number.country === 'US' && contact.consent !== 'granted') {
    const window30 = OUTBOUND_CAPS.US_RESIDENTIAL_WINDOW_DAYS * DAY_MS;
    const recent = counters.recentCallsToNumber
      .map((call) => call.getTime())
      .filter((call) => at - call < window30)
      .sort((a, b) => a - b);
    const limit = OUTBOUND_CAPS.US_RESIDENTIAL_CALLS_WITHOUT_CONSENT;
    // Calls drop out of the 30 days oldest first: the next try is when only limit - 1 remain.
    const freeing = recent[recent.length - limit];
    if (freeing !== undefined) return { reason: 'us_3_in_30', next: freeing + window30 };
  }
  if (counters.deploymentCallsInProgress >= counters.deploymentMaxCalls) {
    return { reason: 'deployment_cap', next: callsAtOnce };
  }
  // "Kept below 60%": with this call placed, the account's outbound calls stay under 60% of its limit (Q156).
  const engineShare = OUTBOUND_CAPS.DEPLOYMENT_SHARE_OF_ENGINE_LIMIT_RATIO * counters.engineAccountCallLimit;
  if (counters.engineAccountOutboundCalls + 1 >= engineShare - 1e-9) {
    return { reason: 'engine_account_cap', next: callsAtOnce };
  }
  return null;
}

// The window (11.2 step 5) ----------------------------------------------------------------------------

/** A half-open span of instants, [start, end), in milliseconds. */
type Span = readonly [number, number];

/** The spans a constraint allows within [from, to), sorted and merged. */
type Constraint = (from: number, to: number) => Span[];

/** How far ahead the window looks for its next opening: a year past the last closure covers every DST state. */
const HORIZON_MS = 371 * DAY_MS;
const SCAN_CHUNK_MS = 8 * DAY_MS;

const WEEKDAYS: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** A task's window: its `notBefore`, the callee's calling hours in each possible zone, and the organization's hours. */
class CallWindow {
  readonly #notBefore: number;
  readonly #callingHours: Constraint[];
  readonly #open: Constraint;
  readonly #never: boolean;
  readonly #closuresEnd: number;

  constructor(task: MayCallTask, contact: MayCallContact, org: MayCallOrg, number: CallableNumber) {
    this.#notBefore = task.notBefore.getTime();
    const usSelling = task.selling && number.country === 'US';
    const selling: CallingHours | undefined = usSelling
      ? { start: CALLING_WINDOWS.US_SELLING_START, end: CALLING_WINDOWS.US_SELLING_END }
      : undefined;
    // L-3, then L-7 for US selling, then the organization's own window, which can only narrow it.
    const weekday = narrow(
      { start: CALLING_WINDOWS.WEEKDAY_START, end: CALLING_WINDOWS.WEEKDAY_END },
      selling,
      org.callingWindow === null ? undefined : org.callingWindow.weekdays,
    );
    const weekend = narrow(
      { start: CALLING_WINDOWS.WEEKEND_START, end: CALLING_WINDOWS.WEEKEND_END },
      selling,
      org.callingWindow === null ? undefined : org.callingWindow.weekends,
    );
    const zones = contact.timeZone === null ? number.zones : [contact.timeZone];
    this.#callingHours = zones.map((zone) =>
      zoneConstraint(zone, (date) => {
        const day = weekdayOf(date);
        const hours = day === 'sat' || day === 'sun' ? weekend : weekday;
        return hours === null ? [] : [[hours.start, hours.end]];
      }),
    );
    this.#open = openingConstraint(org.openingHours);
    this.#never = (weekday === null && weekend === null) || org.openingHours.weekly.length === 0;
    const lastClosure = org.openingHours.closures.reduce<LocalDate | null>(
      (last, closure) => (last === null || closure.endDate > last ? closure.endDate : last),
      null,
    );
    this.#closuresEnd =
      lastClosure === null ? 0 : instantOf(addDays(lastClosure, 1), '00:00', org.openingHours.timeZone);
  }

  /** Whether the callee's calling hours allow the instant in every possible zone. */
  inCallingHours(at: number): boolean {
    return intersectAll(this.#callingHours, at, at + 1).length > 0;
  }

  /** Whether the organization is open at the instant, closures included. */
  isOpen(at: number): boolean {
    return this.#open(at, at + 1).length > 0;
  }

  /**
   * The calling-hours span containing the instant (one per day): a "window" for the voicemail rule,
   * which the opening hours don't split (QUESTIONS.md Q122).
   */
  callingBlockAt(at: number): Span | null {
    return intersectAll(this.#callingHours, at - DAY_MS, at + DAY_MS).find(([s, e]) => s <= at && at < e) ?? null;
  }

  /** The first instant at or after `from` that every part of the window allows; null when none ever does. */
  firstAllowedAt(from: number): number | null {
    if (this.#never) return null;
    const constraints: Constraint[] = [
      (start, end) => (this.#notBefore < end ? [[Math.max(start, this.#notBefore), end]] : []),
      this.#open,
      ...this.#callingHours,
    ];
    const horizon = Math.max(from, this.#closuresEnd) + HORIZON_MS;
    for (let start = from; start < horizon; start += SCAN_CHUNK_MS) {
      const allowed = intersectAll(constraints, start, Math.min(start + SCAN_CHUNK_MS, horizon));
      const first = allowed[0];
      if (first !== undefined) return first[0];
    }
    return null;
  }
}

/** Narrows a window by each limit: undefined leaves it, null closes it, a window intersects it. */
function narrow(base: CallingHours, ...limits: ReadonlyArray<CallingHours | null | undefined>): CallingHours | null {
  let { start, end } = base;
  for (const limit of limits) {
    if (limit === undefined) continue;
    if (limit === null) return null;
    if (limit.start > start) start = limit.start;
    if (limit.end < end) end = limit.end;
  }
  return start < end ? { start, end } : null;
}

/** A constraint from each local date's wall-clock spans in a zone. */
function zoneConstraint(
  zone: TimeZone,
  daily: (date: LocalDate) => ReadonlyArray<readonly [string, string]>,
): Constraint {
  return (from, to) => {
    const spans: Span[] = [];
    const last = localDateOf(to, zone);
    for (let date = addDays(localDateOf(from, zone), -1); date <= last; date = addDays(date, 1)) {
      for (const [start, end] of daily(date)) {
        const s = Math.max(instantOf(date, start, zone), from);
        const e = Math.min(instantOf(date, end, zone), to);
        if (s < e) spans.push([s, e]);
      }
    }
    return merge(spans);
  };
}

/** The organization's weekly hours in its own zone, with no hours on a closure's days (IN-2; Q22). */
function openingConstraint(hours: OrgOpeningHours): Constraint {
  return zoneConstraint(hours.timeZone, (date) => {
    if (hours.closures.some((closure) => closure.startDate <= date && date <= closure.endDate)) return [];
    const day = weekdayOf(date);
    return hours.weekly
      .filter((interval) => interval.day === day)
      .map((interval) => [interval.opens, interval.closes] as const);
  });
}

/**
 * Whether the organization is open at the instant, by OrgOpeningInterval's and OrgClosure's rules
 * (domains/knowledge.ts; QUESTIONS.md Q153): the reading `referenceMayCall` applies in step 5, a day
 * the clocks skip or repeat a time included. FakeKnowledgeService answers getOrgHours' `open_now`
 * with it, so the two reference implementations can't disagree.
 */
export function referenceOpenAt(hours: OrgOpeningHours, at: Date): boolean {
  const instant = at.getTime();
  return openingConstraint(hours)(instant, instant + 1).length > 0;
}

/** The spans every constraint allows within [from, to). Stops early once nothing is left. */
function intersectAll(constraints: readonly Constraint[], from: number, to: number): Span[] {
  let allowed: Span[] = [[from, to]];
  for (const constraint of constraints) {
    if (allowed.length === 0) break;
    allowed = intersect(allowed, constraint(from, to));
  }
  return allowed;
}

function intersect(a: readonly Span[], b: readonly Span[]): Span[] {
  const out: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i];
    const y = b[j];
    if (x === undefined || y === undefined) break;
    const start = Math.max(x[0], y[0]);
    const end = Math.min(x[1], y[1]);
    if (start < end) out.push([start, end]);
    if (x[1] < y[1]) i += 1;
    else j += 1;
  }
  return out;
}

function merge(spans: Span[]): Span[] {
  spans.sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [start, end] of spans) {
    const last = out[out.length - 1];
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

// Wall-clock time in a zone ---------------------------------------------------------------------------

const wallClockFormats = new Map<TimeZone, Intl.DateTimeFormat>();

function wallClockFormat(zone: TimeZone): Intl.DateTimeFormat {
  let format = wallClockFormats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    wallClockFormats.set(zone, format);
  }
  return format;
}

/** What a clock in the zone reads at the instant (whole seconds), written as if it were UTC. */
function wallMsOf(instant: number, zone: TimeZone): number {
  const fields = new Map<string, number>();
  for (const part of wallClockFormat(zone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') fields.set(part.type, Number(part.value));
  }
  const field = (name: string): number => fields.get(name) ?? 0;
  return Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'));
}

function offsetMsAt(instant: number, zone: TimeZone): number {
  const whole = Math.floor(instant / SECOND_MS) * SECOND_MS;
  return wallMsOf(whole, zone) - whole;
}

/** A wall-clock date and time as if it were UTC; `24:00` is the next day's midnight. */
function wallMsFromParts(date: LocalDate, time: string): number {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute);
}

/**
 * The instant a clock in the zone reads that date and time: the earlier one when the clocks go back
 * and the time happens twice, and the time moved forward by the gap when the clocks skip it.
 */
function instantOf(date: LocalDate, time: string, zone: TimeZone): number {
  const wall = wallMsFromParts(date, time);
  const offsets = new Set([wall - DAY_MS, wall, wall + DAY_MS].map((probe) => offsetMsAt(probe, zone)));
  const instants = [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => wallMsOf(instant, zone) === wall)
    .sort((a, b) => a - b);
  return instants[0] ?? wall - offsetMsAt(wall - DAY_MS, zone);
}

function localDateOf(instant: number, zone: TimeZone): LocalDate {
  return new Date(wallMsOf(instant, zone)).toISOString().slice(0, 10);
}

function addDays(date: LocalDate, days: number): LocalDate {
  return new Date(wallMsFromParts(date, '00:00') + days * DAY_MS).toISOString().slice(0, 10);
}

function weekdayOf(date: LocalDate): Weekday {
  return WEEKDAYS[new Date(wallMsFromParts(date, '00:00')).getUTCDay()] ?? 'sun';
}

// The fake ----------------------------------------------------------------------------------------------

/** How FakeMayCall.refuseNext refuses. */
export interface FakeMayCallRefusalOptions {
  /**
   * The next time to try to answer with: null for the standing reasons, `task_attempts_cap` and
   * `expired`; a Date for the caps that free up by themselves, `outbound_minutes_cap`, `us_3_in_30` and
   * `retry_too_soon` (MayCallResult; MayCall steps 6 and 7); either for the others, whose next time is
   * null when the window never opens. Default null where null is allowed. A time after the task's
   * `notAfter` answers `expired` with null, as mayCall would. Any other time is answered as given, even
   * one not after the call's `now`, which mayCall never answers: keeping it after `now` is up to the test.
   */
  nextAttemptAt?: Date | null;
  /** How many calls in a row to refuse; default 1. `Infinity` refuses until clearRefusals. */
  times?: number;
}

/** One call FakeMayCall answered, with its arguments as they were then (copies). */
export interface FakeMayCallInvocation {
  task: MayCallTask;
  contact: MayCallContact | null;
  org: MayCallOrg;
  now: Date;
  counters: MayCallCounters;
  result: MayCallResult;
  /**
   * True when a refusal scripted with refuseNext answered instead of the rules, including one answered
   * `expired` because its next time was after the task's `notAfter`.
   */
  scripted: boolean;
}

interface ScriptedRefusal {
  reason: MayCallReason;
  nextAttemptAt: number | null;
  remaining: number;
}

/**
 * A MayCall for the tests of its callers (TaskService, W2-DIAL; 11.2). `mayCall` answers as
 * referenceMayCall does, unless a refusal was scripted: refusals answer the next calls in the order
 * they were scripted, each for its number of calls. A scripted next time after the task's `notAfter`
 * answers `expired` with null, as mayCall would (MayCallResult); any other is answered as given
 * (FakeMayCallRefusalOptions.nextAttemptAt).
 *
 * Test controls: `refuseNext`, `clearRefusals`, `calls`.
 */
export class FakeMayCall {
  readonly #refusals: ScriptedRefusal[] = [];
  readonly #calls: FakeMayCallInvocation[] = [];

  /** The function to pass wherever a MayCall is taken. */
  readonly mayCall: MayCall = (task, contact, org, now, counters) => {
    const scripted = this.#refusals[0];
    let result: MayCallResult;
    if (scripted === undefined) {
      result = referenceMayCall(task, contact, org, now, counters);
    } else {
      result = refusal(task, scripted.reason, scripted.nextAttemptAt);
      scripted.remaining -= 1;
      if (scripted.remaining <= 0) this.#refusals.shift();
    }
    this.#calls.push(structuredClone({ task, contact, org, now, counters, result, scripted: scripted !== undefined }));
    return result;
  };

  /**
   * Test control, for the tests of TaskService and W2-DIAL: refuses the next calls with `reason`
   * instead of running the rules, after any refusals scripted earlier. Throws a TypeError, the
   * caller's bug (QUESTIONS.md Q24), for an unknown reason, a `times` that isn't a positive whole
   * number or Infinity, an invalid date, a next time on a reason whose next time is always null, or
   * none on a reason whose next time is always set (FakeMayCallRefusalOptions.nextAttemptAt).
   */
  refuseNext(reason: MayCallReason, options: FakeMayCallRefusalOptions = {}): void {
    if (!MayCallReasonSchema.safeParse(reason).success) throw new TypeError(`unknown mayCall reason: ${reason}`);
    const times = options.times ?? 1;
    if (!(times === Number.POSITIVE_INFINITY || (Number.isInteger(times) && times >= 1))) {
      throw new TypeError('times must be a positive whole number or Infinity');
    }
    const next = options.nextAttemptAt ?? null;
    if (next !== null && Number.isNaN(next.getTime())) throw new TypeError('nextAttemptAt must be a valid date');
    if (next !== null && NO_NEXT_TIME.has(reason)) {
      throw new TypeError(`${reason} always answers a null next time (MayCallResult)`);
    }
    if (next === null && ALWAYS_NEXT_TIME.has(reason)) {
      throw new TypeError(`${reason} always answers a next time: pass nextAttemptAt (MayCall steps 6 and 7)`);
    }
    this.#refusals.push({ reason, nextAttemptAt: next === null ? null : next.getTime(), remaining: times });
  }

  /** Test control: forgets every refusal not yet used, so the rules answer again. */
  clearRefusals(): void {
    this.#refusals.length = 0;
  }

  /** Test control: every call answered, oldest first, with its arguments and answer (copies). */
  calls(): FakeMayCallInvocation[] {
    return this.#calls.map((call) => structuredClone(call));
  }
}
