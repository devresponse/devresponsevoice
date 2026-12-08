// The mayCall contract (11.2; W2-RULES): the table W2-RULES must pass, "table tests for every reason,
// time zone, DST and holiday, selling and not selling" (20.5 W2-RULES; 16 "Rules engine").
// referenceMayCall passes it (test/rules.test.ts), and so must W2-RULES's mayCall:
//
//   mayCallContract('W2-RULES', { create: () => ({ subject: mayCall, driver: {} }) });
//
// Each test changes one thing in a scenario that is otherwise allowed, and states the rule it checks
// with its section. Every answer is also checked against MayCallResult's invariants: mayCall changes
// none of its arguments, answers the same arguments the same way, gives a next time to try that is
// after now and never after `notAfter`, and null for the reasons that hold until the data changes.
//
// Time zones: CI, the image and local runs give both runtimes IANA tz 2026e (toolchain/ci/README.md
// "Time zone data"), but no expectation here depends on that release. Older data, such as Bun 1.4.4's
// own, disagrees with 2026e from 2026-11-01 in America/Vancouver, Edmonton, Winnipeg, Yellowknife and
// Inuvik, which 2026e keeps on daylight time. So every instant a test reads in those zones, directly
// or through an area code's zones (250, 807, 867, a toll-free number), is before 2026-11-01. Toronto,
// New York, Regina and every other zone the tests read agree on both from 2025 to 2027.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { E164 } from '../common.ts';
import { OUTBOUND_CAPS, OUTBOUND_DIALING } from '../constants.ts';
import type { OrgOpeningInterval } from '../domains/knowledge.ts';
import {
  type MayCall,
  type MayCallContact,
  type MayCallCounters,
  type MayCallOrg,
  type MayCallReason,
  MayCallReasonSchema,
  type MayCallResult,
  MayCallStandingReasonSchema,
  type MayCallTask,
  type OrgOutboundCaps,
} from '../domains/rules.ts';
import type { OutboundPurpose, Weekday } from '../tools.ts';
import type { CreateInstance, SuiteInstance } from './instance.ts';
import { CLOCK_CHANGE_OPENING_CASES } from './knowledge.ts';

/**
 * mayCall is pure (11.2): everything it decides from is an argument, so the suite needs nothing
 * beyond the function. The driver is empty; it is there so every suite has the same shape (README
 * "Contract suites").
 */
export type MayCallDriver = Record<string, never>;

/** How mayCallContract reaches the mayCall under test. */
export interface MayCallContractOptions {
  /** The function under test, for each test. */
  create: CreateInstance<MayCall, MayCallDriver>;
}

type Instance = SuiteInstance<MayCall, MayCallDriver>;

/** Everything mayCall takes, as the dialer gathers it (11.2). */
interface Scenario {
  task: MayCallTask;
  contact: MayCallContact | null;
  org: MayCallOrg;
  now: Date;
  counters: MayCallCounters;
}

/** One change to the allowed baseline. */
interface Changes {
  /** The time now, as an ISO instant. */
  now?: string;
  /** The number, set on the task and the contact together (the number guard compares them). */
  phone?: E164;
  task?: Partial<MayCallTask>;
  /** Null: the task's contact is gone. */
  contact?: Partial<MayCallContact> | null;
  org?: Partial<MayCallOrg>;
  caps?: Partial<OrgOutboundCaps>;
  counters?: Partial<MayCallCounters>;
}

const TORONTO = 'America/Toronto';
const VANCOUVER = 'America/Vancouver';
const WINNIPEG = 'America/Winnipeg';
const NEW_YORK = 'America/New_York';
const REGINA = 'America/Regina';
const ST_JOHNS = 'America/St_Johns';
const HONOLULU = 'Pacific/Honolulu';

// Numbers in the 555-0100 to 555-0199 range, reserved for fiction, never real ones (AGENTS.md).
/** 514, Montreal: Eastern time, Canada. */
const MONTREAL: E164 = '+15145550101';
/** 212, New York: Eastern time, United States. */
const MANHATTAN: E164 = '+12125550101';
/** 807, northwestern Ontario: Eastern and Central time. */
const THUNDER_BAY: E164 = '+18075550101';
/** 800, toll-free: no zone of its own. */
const TOLL_FREE: E164 = '+18005550101';

/**
 * Every NANP area code outside Canada and the United States in NANPA's assignments as of December
 * 2026: the Caribbean and Atlantic countries, and the US territories (QUESTIONS.md Q155). A number in
 * any of them is international, so W2-RULES's own table must refuse all of them; a code NANPA adds
 * later is W2-RULES's to add.
 */
const NANP_OUTSIDE_CANADA_AND_US: readonly string[] =
  '242 246 264 268 284 340 345 441 473 649 658 664 670 671 684 721 758 767 784 787 809 829 849 868 869 876 939'.split(
    ' ',
  );

/** Wednesday 14 January 2026, 10:00 in Toronto (EST, UTC-5): inside every window of the baseline. */
const NOW = '2026-01-14T15:00:00Z';
/** When the cycle ends and the minutes reset (BL-6). */
const CYCLE_END = '2026-01-20T17:00:00Z';
/** The baseline cycle's included voice seconds: 150 minutes (MayCallCounters.includedSeconds). */
const INCLUDED_SECONDS = 150 * 60;
/** Outbound's default share of them (11.2 step 6; 14.4). */
const SHARE_SECONDS = INCLUDED_SECONDS * OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO;
/**
 * The most outbound seconds that leave room in the default share for what the dialer reserves
 * (OUTBOUND_DIALING.RESERVED_SECONDS; 14.5).
 */
const LAST_ALLOWED_SECONDS = SHARE_SECONDS - OUTBOUND_DIALING.RESERVED_SECONDS;
/** The longest "short delay" MayCall step 6 allows (QUESTIONS.md Q157). */
const SHORT_DELAY_MAX_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri'];
const EVERY_DAY: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const STANDING: ReadonlySet<MayCallReason> = new Set(MayCallStandingReasonSchema.options);
/** The reasons whose next time to try is always set: caps that free up by themselves, the cycle, 3-in-30, the retry gap. */
const ALWAYS_NEXT: ReadonlySet<MayCallReason> = new Set<MayCallReason>([
  'org_concurrent_cap',
  'outbound_minutes_cap',
  'trunk_pacing',
  'us_3_in_30',
  'deployment_cap',
  'engine_account_cap',
  'retry_too_soon',
]);

const ALLOW: MayCallResult = { allow: true };

export function mayCallContract(subject: string, options: MayCallContractOptions): void {
  /** One test with a fresh instance, disposed of after it. */
  const test = (title: string, body: (instance: Instance) => void | Promise<void>): void => {
    it(title, async () => {
      const instance = await options.create();
      try {
        await body(instance);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  /** Asserts mayCall's answer for the baseline with these changes. */
  const expectAnswer = (instance: Instance, changes: Changes, expected: MayCallResult): void => {
    expect(decide(instance, scenario(changes))).toEqual(expected);
  };

  describe(`mayCall contract: ${subject}`, () => {
    test('allows a task that passes every check (11.2)', (instance) => {
      expectAnswer(instance, {}, ALLOW);
    });

    test('decides from its arguments alone: one organization at its caps never changes another\'s answer (12; AGENTS.md "Tenant isolation")', (instance) => {
      const a = scenario();
      const b = scenario({ org: { id: 'org_b' }, counters: { orgCallsToday: OUTBOUND_CAPS.ORG_CALLS_PER_DAY } });
      for (let round = 0; round < 2; round += 1) {
        expect(decide(instance, a)).toEqual(ALLOW);
        expect(decide(instance, b)).toEqual(refused('org_daily_cap', '2026-01-15T14:00:00Z'));
      }
    });

    describe('1. Feature (11.2 step 1)', () => {
      test('outbound_disabled until the operator turns outbound on (11.2 step 1; 10.4 /v1/ops/orgs)', (instance) => {
        expectAnswer(instance, { org: { outboundEnabled: false } }, refused('outbound_disabled', null));
      });

      test('terms_not_accepted until the organization accepts the outbound terms (L-5)', (instance) => {
        expectAnswer(instance, { org: { outboundTermsAccepted: false } }, refused('terms_not_accepted', null));
      });

      test('org_suspended while the operator suspends the organization (IN-7; 10.4)', (instance) => {
        expectAnswer(instance, { org: { suspended: true } }, refused('org_suspended', null));
      });

      test("outbound_not_in_plan when the account's outbound is off (14.5: Free, a managed account set off, a canceled plan's cycle ended)", (instance) => {
        expectAnswer(instance, { org: { billingOutbound: 'off' } }, refused('outbound_not_in_plan', null));
      });

      test('outbound_paused while the account is past due (14.5 "Paused at once")', (instance) => {
        expectAnswer(instance, { org: { billingOutbound: 'paused' } }, refused('outbound_paused', null));
      });

      test('a plan with callbacks and reminders calls back, reminds and confirms (14.3 Starter)', (instance) => {
        const org = { billingOutbound: 'callbacks_and_reminders' } as const;
        expectAnswer(instance, { org, task: callbackTask(), contact: { consent: null } }, ALLOW);
        expectAnswer(instance, { org, task: { purpose: 'reminder' } }, ALLOW);
        expectAnswer(instance, { org, task: { purpose: 'confirmation' } }, ALLOW);
      });

      test('purpose_not_in_plan for follow-ups, reschedules, surveys and selling on a plan with callbacks and reminders (14.3)', (instance) => {
        const purposes: OutboundPurpose[] = ['follow_up', 'reschedule', 'survey', 'selling'];
        for (const purpose of purposes) {
          expectAnswer(
            instance,
            { org: { billingOutbound: 'callbacks_and_reminders' }, task: { purpose, selling: purpose === 'selling' } },
            refused('purpose_not_in_plan', null),
          );
        }
      });

      test("purpose_not_in_plan for a campaign's task on a plan with callbacks and reminders, whatever its purpose (14.3: campaigns are Pro's)", (instance) => {
        expectAnswer(
          instance,
          { org: { billingOutbound: 'callbacks_and_reminders' }, task: { purpose: 'reminder', campaignId: 'cmp_1' } },
          refused('purpose_not_in_plan', null),
        );
      });

      test('a plan with all outbound allows every purpose (14.3 Pro, Enterprise)', (instance) => {
        expectAnswer(instance, { task: callbackTask(), contact: { consent: null } }, ALLOW);
        for (const purpose of ['reminder', 'confirmation', 'follow_up', 'reschedule', 'survey'] as const) {
          expectAnswer(instance, { task: { purpose } }, ALLOW);
        }
        expectAnswer(instance, sellingTask(), ALLOW);
      });

      test('the feature checks run in 11.2 order, the first failing one answering (11.2 step 1)', (instance) => {
        const failing: Array<[MayCallReason, Partial<MayCallOrg>]> = [
          ['outbound_disabled', { outboundEnabled: false }],
          ['terms_not_accepted', { outboundTermsAccepted: false }],
          ['org_suspended', { suspended: true }],
          ['outbound_not_in_plan', { billingOutbound: 'off' }],
        ];
        failing.forEach(([reason], index) => {
          const org = Object.assign({}, ...failing.slice(index).map(([, change]) => change)) as Partial<MayCallOrg>;
          expectAnswer(instance, { org }, refused(reason, null));
        });
        expectAnswer(
          instance,
          { org: { suspended: true, billingOutbound: 'paused' }, task: { purpose: 'follow_up' } },
          refused('org_suspended', null),
        );
      });

      test('the feature check runs before the number guard (11.2 steps 1 and 2)', (instance) => {
        expectAnswer(instance, { org: { outboundEnabled: false }, contact: null }, refused('outbound_disabled', null));
      });
    });

    describe('2. Number guard (11.2 step 2)', () => {
      test("not_a_contact when the task's contact is gone (11.2 step 2)", (instance) => {
        expectAnswer(instance, { contact: null }, refused('not_a_contact', null));
      });

      test("not_a_contact when the contact's number is no longer the task's (11.2 step 2: the number belongs to a contact)", (instance) => {
        expectAnswer(instance, { contact: { phone: '+15145550102' } }, refused('not_a_contact', null));
      });

      test("not_a_contact for a contact that isn't the task's (11.2 step 2)", (instance) => {
        expectAnswer(instance, { contact: { id: 'con_2' } }, refused('not_a_contact', null));
      });

      test('not_nanp for international numbers (11.2 step 2)', (instance) => {
        // Numbers reserved for drama in the UK and Australia.
        for (const phone of ['+442079460018', '+61491570156']) {
          expectAnswer(instance, { phone }, refused('not_nanp', null));
        }
      });

      test('not_nanp for NANP numbers outside Canada and the United States, in every such area code: international calls (11.2 step 2; QUESTIONS.md Q155)', (instance) => {
        // The Caribbean and Atlantic countries, and the US territories: Puerto Rico, the US Virgin
        // Islands, Guam, the Northern Mariana Islands and American Samoa.
        for (const areaCode of NANP_OUTSIDE_CANADA_AND_US) {
          expectAnswer(instance, { phone: `+1${areaCode}5550101` }, refused('not_nanp', null));
        }
      });

      test('restricted_number for 900 and 976 as area codes, and for the 976 premium exchange inside an ordinary Canadian or US area code (11.2 step 2 "900/976"; NUMBER_GUARD)', (instance) => {
        const premium: E164[] = [
          '+19005550101', // the 900 area code (NUMBER_GUARD.BLOCKED_AREA_CODES)
          '+19765550101', // 976 as an area code
          // No 976-exchange number is in the fictional range: these two are only ever passed to mayCall,
          // which refuses them before any dialling (QUESTIONS.md Q155).
          '+15149760101', // the 976 exchange in Montreal's 514 (NUMBER_GUARD.BLOCKED_EXCHANGES)
          '+12129760101', // the 976 exchange in New York's 212
        ];
        for (const phone of premium) expectAnswer(instance, { phone }, refused('restricted_number', null));
      });

      test('restricted_number for N11 codes, short codes and numbers that are not valid NANP numbers (11.2 step 2)', (instance) => {
        const restricted: E164[] = [
          '+14115550101', // an N11 code as the area code
          '+15149110101', // an N11 code as the exchange
          '+124273', // a five-digit short code
          '+1242733', // a six-digit short code
          '+1514555010', // nine digits
          '+151455501011', // eleven digits
          '+11145550101', // an area code starting with 1
          '+10145550101', // an area code starting with 0
          '+15141550101', // an exchange starting with 1
          '+15140550101', // an exchange starting with 0
        ];
        for (const phone of restricted) expectAnswer(instance, { phone }, refused('restricted_number', null));
      });

      test('numbers of Canada and the United States pass the guard, toll-free included (11.2 step 2)', (instance) => {
        for (const phone of [MONTREAL, '+16045550101', '+14165550101', MANHATTAN, THUNDER_BAY, TOLL_FREE]) {
          expectAnswer(instance, { phone, contact: { timeZone: TORONTO } }, ALLOW);
        }
      });

      test('the number guard checks the contact, then NANP, then restrictions (11.2 step 2)', (instance) => {
        const s = scenario({ phone: '+442079460018' });
        expect(decide(instance, { ...s, contact: null })).toEqual(refused('not_a_contact', null));
        // Jamaica's 876 with an N11 exchange, or one starting with 1, which are never assigned: not_nanp
        // answers before restricted_number (QUESTIONS.md Q155).
        for (const phone of ['+18769110101', '+18761550101']) {
          expectAnswer(instance, { phone }, refused('not_nanp', null));
        }
      });
    });

    describe('3. Blocks (11.2 step 3)', () => {
      test('contact_blocked for a blocked contact (11.2 step 3; 8 `contacts.blocked_at`)', (instance) => {
        expectAnswer(instance, { contact: { blocked: true } }, refused('contact_blocked', null));
      });

      test("do_not_call for a number on the organization's do-not-call list (11.2 step 3; L-2)", (instance) => {
        expectAnswer(instance, { contact: { doNotCall: true } }, refused('do_not_call', null));
      });

      test('opted_out after an opt-out on any channel (11.2 step 3)', (instance) => {
        expectAnswer(instance, { contact: { optedOut: true } }, refused('opted_out', null));
      });

      test('the blocks run in 11.2 order: blocked, do-not-call, opted out (11.2 step 3)', (instance) => {
        expectAnswer(
          instance,
          { contact: { blocked: true, doNotCall: true, optedOut: true } },
          refused('contact_blocked', null),
        );
        expectAnswer(instance, { contact: { doNotCall: true, optedOut: true } }, refused('do_not_call', null));
      });

      test('the blocks run after the number guard and before consent (11.2 steps 2 to 4)', (instance) => {
        expectAnswer(
          instance,
          { phone: '+19005550101', contact: { blocked: true } },
          refused('restricted_number', null),
        );
        expectAnswer(instance, { contact: { doNotCall: true, consent: null } }, refused('do_not_call', null));
      });
    });

    describe('4. Consent (11.2 step 4)', () => {
      test('no_consent when ConsentService.taskConsent found no voice consent for the purpose, every purpose but a callback asked for in a message (11.2 step 4; L-1)', (instance) => {
        const purposes: OutboundPurpose[] = ['reminder', 'confirmation', 'follow_up', 'reschedule', 'survey'];
        for (const purpose of purposes) {
          expectAnswer(instance, { task: { purpose }, contact: { consent: null } }, refused('no_consent', null));
        }
        expectAnswer(instance, { ...sellingTask(), contact: { consent: null } }, refused('no_consent', null));
      });

      test('consent_withdrawn when the latest record for the purpose or its basis is a withdrawal, whatever the purpose (11.2 step 4; L-2)', (instance) => {
        const purposes: OutboundPurpose[] = ['reminder', 'confirmation', 'follow_up', 'reschedule', 'survey'];
        for (const purpose of purposes) {
          expectAnswer(
            instance,
            { task: { purpose }, contact: { consent: 'withdrawn' } },
            refused('consent_withdrawn', null),
          );
        }
        expectAnswer(
          instance,
          { ...sellingTask(), contact: { ...sellingTask().contact, consent: 'withdrawn' } },
          refused('consent_withdrawn', null),
        );
      });

      test("consent is taskConsent's answer, taken as given: a confirmation and a reschedule standing on the reminder consent captured at booking pass like a reminder (11.1; MayCallContact.consent; CONSENT_BASIS)", (instance) => {
        for (const purpose of ['reminder', 'confirmation', 'reschedule'] as const) {
          expectAnswer(instance, { task: { purpose }, contact: { consent: 'granted' } }, ALLOW);
        }
      });

      test("a callback needs no record: the person's request, its subject, is its consent basis (11.1)", (instance) => {
        expectAnswer(instance, { task: callbackTask(), contact: { consent: null } }, ALLOW);
      });

      test('a callback without its message as subject needs a record, and passes with one (11.1)', (instance) => {
        expectAnswer(
          instance,
          { task: { purpose: 'callback', subject: null }, contact: { consent: null } },
          refused('no_consent', null),
        );
        expectAnswer(
          instance,
          { task: { purpose: 'callback', subject: { kind: 'appointment', id: 'apt_1' } }, contact: { consent: null } },
          refused('no_consent', null),
        );
        expectAnswer(
          instance,
          { task: { purpose: 'callback', subject: null }, contact: { consent: 'granted' } },
          ALLOW,
        );
      });

      test("a withdrawal wins over a callback's request (11.2 step 4; L-2)", (instance) => {
        expectAnswer(
          instance,
          { task: callbackTask(), contact: { consent: 'withdrawn' } },
          refused('consent_withdrawn', null),
        );
      });

      test("a callback that sells needs express consent: the person's request covers the callback, never telemarketing (11.1; L-6)", (instance) => {
        // A task of a campaign marked selling (MayCallTask.selling), asked for in a message.
        const fresh = { checkedAt: new Date('2026-01-10T00:00:00Z'), listed: false };
        const sellingCallback = { ...callbackTask(), campaignId: 'cmp_1', selling: true };
        expectAnswer(
          instance,
          { task: sellingCallback, contact: { consent: null, dnclScrub: fresh } },
          refused('no_consent', null),
        );
        expectAnswer(instance, { task: sellingCallback, contact: { consent: 'granted', dnclScrub: fresh } }, ALLOW);
      });

      test('selling: dncl_scrub_stale when the number was never scrubbed against the National DNCL (L-6)', (instance) => {
        expectAnswer(instance, { ...sellingTask(), contact: { dnclScrub: null } }, refused('dncl_scrub_stale', null));
      });

      test('selling: a scrub older than 31 days is stale, one exactly 31 days old is not (11.2 step 4; OUTBOUND_CONSENT)', (instance) => {
        expectAnswer(
          instance,
          { ...sellingTask(), contact: { dnclScrub: { checkedAt: new Date('2025-12-14T14:59:59Z'), listed: false } } },
          refused('dncl_scrub_stale', null),
        );
        expectAnswer(
          instance,
          { ...sellingTask(), contact: { dnclScrub: { checkedAt: new Date('2025-12-14T15:00:00Z'), listed: false } } },
          ALLOW,
        );
      });

      test('selling: dncl_listed when the last scrub found the number on the National DNCL (L-6)', (instance) => {
        expectAnswer(
          instance,
          { ...sellingTask(), contact: { dnclScrub: { checkedAt: new Date('2026-01-13T00:00:00Z'), listed: true } } },
          refused('dncl_listed', null),
        );
      });

      test('selling: a stale scrub answers before its listing, and consent before the scrub (11.2 step 4)', (instance) => {
        expectAnswer(
          instance,
          { ...sellingTask(), contact: { dnclScrub: { checkedAt: new Date('2025-11-01T00:00:00Z'), listed: true } } },
          refused('dncl_scrub_stale', null),
        );
        expectAnswer(
          instance,
          { ...sellingTask(), contact: { consent: 'withdrawn', dnclScrub: null } },
          refused('consent_withdrawn', null),
        );
      });

      test("a campaign's task marked selling needs the scrub whatever its purpose (L-6; 8 `campaigns.selling`)", (instance) => {
        expectAnswer(
          instance,
          { task: { purpose: 'survey', campaignId: 'cmp_1', selling: true }, contact: { dnclScrub: null } },
          refused('dncl_scrub_stale', null),
        );
      });

      test("not selling: the National DNCL isn't read, so no scrub or a listed number doesn't refuse (11.2 step 4)", (instance) => {
        expectAnswer(instance, { contact: { dnclScrub: null } }, ALLOW);
        expectAnswer(
          instance,
          { contact: { dnclScrub: { checkedAt: new Date('2025-01-01T00:00:00Z'), listed: true } } },
          ALLOW,
        );
      });

      test('selling with express consent and a fresh scrub that did not list the number is allowed (L-6)', (instance) => {
        expectAnswer(instance, sellingTask(), ALLOW);
      });
    });

    describe('4. Consent in writing for US selling (L-6)', () => {
      test('selling to a US number needs the grant in writing: a spoken grant answers no_consent, and a written one allows (L-6 "prior express written consent (US)"; QUESTIONS.md Q233)', (instance) => {
        const selling = sellingTask();
        const us = { phone: MANHATTAN, task: selling.task };
        const spoken = { ...selling.contact, timeZone: NEW_YORK, consentInWriting: false };
        expectAnswer(instance, { ...us, contact: spoken }, refused('no_consent', null));
        expectAnswer(instance, { ...us, contact: { ...spoken, consentInWriting: true } }, ALLOW);
        // A toll-free or unknown area code is read as US, the stricter reading (QUESTIONS.md Q120).
        expectAnswer(instance, { phone: TOLL_FREE, task: selling.task, contact: spoken }, refused('no_consent', null));
      });

      test('writing is asked for US selling only: a Canadian number is sold to on any grant, and a call that does not sell needs none in writing (L-6; 11.1)', (instance) => {
        const selling = sellingTask();
        expectAnswer(instance, { task: selling.task, contact: { ...selling.contact, consentInWriting: false } }, ALLOW);
        expectAnswer(
          instance,
          { phone: MANHATTAN, contact: { timeZone: NEW_YORK, consent: 'granted', consentInWriting: false } },
          ALLOW,
        );
      });

      test('for US selling a missing writing is checked before the scrub, and a withdrawal before both (11.2 step 4)', (instance) => {
        const selling = sellingTask();
        const us = { phone: MANHATTAN, task: selling.task };
        expectAnswer(
          instance,
          { ...us, contact: { timeZone: NEW_YORK, consent: 'granted', consentInWriting: false, dnclScrub: null } },
          refused('no_consent', null),
        );
        expectAnswer(
          instance,
          { ...us, contact: { timeZone: NEW_YORK, consent: 'withdrawn', consentInWriting: false, dnclScrub: null } },
          refused('consent_withdrawn', null),
        );
      });
    });

    describe('5. Window (11.2 step 5)', () => {
      test("not_before until the task's own start, which is then the next time to try (10.4 `not_before`)", (instance) => {
        expectAnswer(
          instance,
          { task: { notBefore: new Date('2026-01-14T16:00:00Z') } },
          refused('not_before', '2026-01-14T16:00:00Z'),
        );
      });

      test("not_before's next time is the window's first opening after the start (11.2 step 5)", (instance) => {
        // The task starts Wednesday at 22:00 in Toronto: the window opens Thursday at 9:00.
        expectAnswer(
          instance,
          { task: { notBefore: new Date('2026-01-15T03:00:00Z') } },
          refused('not_before', '2026-01-15T14:00:00Z'),
        );
      });

      test("weekdays open at 9:00 in the callee's zone (L-3)", (instance) => {
        expectAnswer(
          instance,
          { now: '2026-01-14T13:59:00Z' },
          refused('outside_calling_hours', '2026-01-14T14:00:00Z'),
        );
        expectAnswer(instance, { now: '2026-01-14T14:00:00Z' }, ALLOW);
      });

      test('weekdays close at 20:30, and the next try is the next morning at 9:00 (L-3)', (instance) => {
        expectAnswer(instance, { now: '2026-01-15T01:29:00Z' }, ALLOW);
        expectAnswer(
          instance,
          { now: '2026-01-15T01:30:00Z' },
          refused('outside_calling_hours', '2026-01-15T14:00:00Z'),
        );
      });

      test('weekends run from 10:00 to 18:00 (L-3)', (instance) => {
        expectAnswer(
          instance,
          { now: '2026-01-17T14:59:00Z' },
          refused('outside_calling_hours', '2026-01-17T15:00:00Z'),
        );
        expectAnswer(instance, { now: '2026-01-17T15:00:00Z' }, ALLOW);
        expectAnswer(instance, { now: '2026-01-17T22:59:00Z' }, ALLOW);
        expectAnswer(
          instance,
          { now: '2026-01-17T23:00:00Z' },
          refused('outside_calling_hours', '2026-01-18T15:00:00Z'),
        );
      });

      test("after Friday's window the next try is Saturday at 10:00, and after Sunday's it is Monday at 9:00 (L-3)", (instance) => {
        expectAnswer(
          instance,
          { now: '2026-01-17T01:45:00Z' },
          refused('outside_calling_hours', '2026-01-17T15:00:00Z'),
        );
        expectAnswer(
          instance,
          { now: '2026-01-19T00:00:00Z' },
          refused('outside_calling_hours', '2026-01-19T14:00:00Z'),
        );
      });

      test("the window is the callee's local time, not the organization's (L-3)", (instance) => {
        // 10:00 in Toronto is 7:00 in Vancouver: the window opens at 9:00 there, 17:00 UTC.
        expectAnswer(
          instance,
          { contact: { timeZone: VANCOUVER } },
          refused('outside_calling_hours', '2026-01-14T17:00:00Z'),
        );
      });

      test("the organization's window narrows L-3's (L-3: an organization may narrow it)", (instance) => {
        const org = {
          callingWindow: { weekdays: { start: '10:00', end: '16:00' }, weekends: { start: '10:00', end: '18:00' } },
        };
        expectAnswer(
          instance,
          { org, now: '2026-01-14T14:30:00Z' },
          refused('outside_calling_hours', '2026-01-14T15:00:00Z'),
        );
        expectAnswer(instance, { org, now: '2026-01-14T20:59:00Z' }, ALLOW);
        expectAnswer(
          instance,
          { org, now: '2026-01-14T21:00:00Z' },
          refused('outside_calling_hours', '2026-01-15T15:00:00Z'),
        );
      });

      test("the organization's window never widens L-3's (L-3: never widen it)", (instance) => {
        const org = {
          callingWindow: { weekdays: { start: '07:00', end: '23:00' }, weekends: { start: '08:00', end: '22:00' } },
        };
        expectAnswer(
          instance,
          { org, now: '2026-01-14T13:30:00Z' },
          refused('outside_calling_hours', '2026-01-14T14:00:00Z'),
        );
        expectAnswer(
          instance,
          { org, now: '2026-01-15T01:30:00Z' },
          refused('outside_calling_hours', '2026-01-15T14:00:00Z'),
        );
        expectAnswer(
          instance,
          { org, now: '2026-01-17T14:30:00Z' },
          refused('outside_calling_hours', '2026-01-17T15:00:00Z'),
        );
        expectAnswer(
          instance,
          { org, now: '2026-01-17T23:00:00Z' },
          refused('outside_calling_hours', '2026-01-18T15:00:00Z'),
        );
      });

      test('an organization with no weekend window calls on weekdays only, and one with neither never calls (10.4 "outbound window")', (instance) => {
        const weekdaysOnly = { callingWindow: { weekdays: { start: '09:00', end: '20:30' }, weekends: null } };
        expectAnswer(
          instance,
          { org: weekdaysOnly, now: '2026-01-17T17:00:00Z' },
          refused('outside_calling_hours', '2026-01-19T14:00:00Z'),
        );
        const weekendsOnly = { callingWindow: { weekdays: null, weekends: { start: '10:00', end: '18:00' } } };
        expectAnswer(instance, { org: weekendsOnly }, refused('outside_calling_hours', '2026-01-17T15:00:00Z'));
        expectAnswer(
          instance,
          { org: { callingWindow: { weekdays: null, weekends: null } } },
          refused('outside_calling_hours', null),
        );
      });

      test("without the contact's zone, the window is the intersection of every zone of the area code (11.2 step 5)", (instance) => {
        // 807 spans Eastern and Central time: 10:00 to 20:30 Eastern on weekdays.
        const unknown = { phone: THUNDER_BAY, contact: { timeZone: null } } as const;
        expectAnswer(
          instance,
          { ...unknown, now: '2026-01-14T14:30:00Z' },
          refused('outside_calling_hours', '2026-01-14T15:00:00Z'),
        );
        expectAnswer(instance, { ...unknown, now: '2026-01-15T01:15:00Z' }, ALLOW);
        expectAnswer(
          instance,
          { ...unknown, now: '2026-01-15T01:30:00Z' },
          refused('outside_calling_hours', '2026-01-15T15:00:00Z'),
        );
      });

      test("the contact's own zone, when known, is the only possible zone (11.2 step 5; 8 `contacts.timezone`)", (instance) => {
        const central = { phone: THUNDER_BAY, contact: { timeZone: WINNIPEG } } as const;
        expectAnswer(
          instance,
          { ...central, now: '2026-01-14T14:30:00Z' },
          refused('outside_calling_hours', '2026-01-14T15:00:00Z'),
        );
        // 21:00 Eastern is 20:00 Central: inside the window in Winnipeg.
        expectAnswer(instance, { ...central, now: '2026-01-15T02:00:00Z' }, ALLOW);
      });

      test('a number whose area code has no zone, such as a toll-free one, may ring anywhere from Newfoundland to Hawaii (11.2 step 5)', (instance) => {
        // Weekdays: from 9:00 in Honolulu (19:00 UTC) to 20:30 in St. John's (00:00 UTC).
        const anywhere = { phone: TOLL_FREE, contact: { timeZone: null } } as const;
        expectAnswer(
          instance,
          { ...anywhere, now: '2026-01-14T18:59:00Z' },
          refused('outside_calling_hours', '2026-01-14T19:00:00Z'),
        );
        expectAnswer(instance, { ...anywhere, now: '2026-01-14T23:59:00Z' }, ALLOW);
        expectAnswer(
          instance,
          { ...anywhere, now: '2026-01-15T00:00:00Z' },
          refused('outside_calling_hours', '2026-01-15T19:00:00Z'),
        );
      });

      test("org_closed outside the organization's opening hours, in its own zone (11.2 step 5: narrowed by its opening hours)", (instance) => {
        expectAnswer(
          instance,
          { org: { openingHours: officeHours() }, now: '2026-01-14T22:30:00Z' },
          refused('org_closed', '2026-01-15T14:00:00Z'),
        );
      });

      test('org_closed over a lunch break, until the organization opens again (IN-2 opening hours)', (instance) => {
        const weekly = [...hours(WEEKDAYS, '09:00', '12:00'), ...hours(WEEKDAYS, '13:00', '17:00')];
        expectAnswer(
          instance,
          { org: { openingHours: { timeZone: TORONTO, weekly, closures: [] } }, now: '2026-01-14T17:30:00Z' },
          refused('org_closed', '2026-01-14T18:00:00Z'),
        );
      });

      for (const clockChange of CLOCK_CHANGE_OPENING_CASES) {
        test(`opening hours on a day the ${clockChange.what}: mayCall agrees with getOrgHours (OrgOpeningInterval; QUESTIONS.md Q153)`, (instance) => {
          const result = decide(instance, scenario({ org: { openingHours: clockChange.hours }, now: clockChange.at }));
          expect(result.allow ? 'open' : result.reason).toBe(clockChange.open ? 'open' : 'org_closed');
        });
      }

      test('an organization with no opening hours is never open (11.2 step 5; KnowledgeService.openingHours)', (instance) => {
        expectAnswer(
          instance,
          { org: { openingHours: { timeZone: TORONTO, weekly: [], closures: [] } } },
          refused('org_closed', null),
        );
      });

      test('a holiday closure keeps the organization closed, and the next try is its next opening (11.2 step 5; 8 `org_facts` closure)', (instance) => {
        // Closed for Christmas and Boxing Day 2025 (Thursday and Friday), open on Saturdays.
        const closures = [{ startDate: '2025-12-25', endDate: '2025-12-26', note: 'Christmas' }];
        expectAnswer(
          instance,
          { org: { openingHours: officeHours(closures) }, now: '2025-12-25T16:00:00Z' },
          refused('org_closed', '2025-12-27T15:00:00Z'),
        );
      });

      test('a closure over several days, across the new year, is skipped as a whole (11.2 step 5)', (instance) => {
        const closures = [{ startDate: '2025-12-24', endDate: '2026-01-02', note: null }];
        expectAnswer(
          instance,
          { org: { openingHours: officeHours(closures) }, now: '2025-12-24T16:00:00Z' },
          refused('org_closed', '2026-01-03T15:00:00Z'),
        );
      });

      test('a closure closes the 00:00 entry that continues the evening before, and the day after keeps all its hours (11.2 step 5; OrgClosure; QUESTIONS.md Q153)', (instance) => {
        // Friday 18:00 to 24:00 and Saturday 00:00 to 02:00 in St. John's, and a callee in Honolulu, where
        // Friday 23:30 and Saturday 01:30 in St. John's are Friday 17:00 and 19:00, inside the calling window.
        const fridayNight = [...hours(['fri'], '18:00', '24:00'), ...hours(['sat'], '00:00', '02:00')];
        const closedOn = (date: string): Changes => ({
          org: {
            openingHours: {
              timeZone: ST_JOHNS,
              weekly: fridayNight,
              closures: [{ startDate: date, endDate: date, note: null }],
            },
          },
          contact: { timeZone: HONOLULU },
        });
        const fridayAt2330 = '2026-01-17T03:00:00Z';
        const saturdayAt0130 = '2026-01-17T05:00:00Z';
        // Closed on Saturday: Friday's own hours stay open to 24:00; Saturday 01:30 waits for next Friday 18:00.
        expectAnswer(instance, { ...closedOn('2026-01-17'), now: fridayAt2330 }, ALLOW);
        expectAnswer(
          instance,
          { ...closedOn('2026-01-17'), now: saturdayAt0130 },
          refused('org_closed', '2026-01-23T21:30:00Z'),
        );
        // Closed on Friday: Friday 23:30 waits for Saturday 00:00, and Saturday 01:30 is open.
        expectAnswer(
          instance,
          { ...closedOn('2026-01-16'), now: fridayAt2330 },
          refused('org_closed', '2026-01-17T03:30:00Z'),
        );
        expectAnswer(instance, { ...closedOn('2026-01-16'), now: saturdayAt0130 }, ALLOW);
      });

      test("the organization's hours in its zone and the callee's window in theirs both hold (11.2 step 5: the intersection)", (instance) => {
        // Toronto office hours (9:00 to 17:00) and a callee in Vancouver: 12:00 to 17:00 Toronto time.
        expectAnswer(
          instance,
          { org: { openingHours: officeHours() }, contact: { timeZone: VANCOUVER }, now: '2026-01-14T22:30:00Z' },
          refused('org_closed', '2026-01-15T17:00:00Z'),
        );
      });

      test('the window checks run in 11.2 order: not_before, then the calling hours, then the opening hours (11.2 step 5)', (instance) => {
        expectAnswer(
          instance,
          { task: { notBefore: new Date('2026-01-14T16:00:00Z') }, now: '2026-01-14T13:30:00Z' },
          refused('not_before', '2026-01-14T16:00:00Z'),
        );
        expectAnswer(
          instance,
          { org: { openingHours: officeHours() }, now: '2026-01-14T13:30:00Z' },
          refused('outside_calling_hours', '2026-01-14T14:00:00Z'),
        );
      });

      test('DST in Toronto: on the day the clocks go forward, the window opens at 10:00 EDT (L-3; 11.2 step 5 "DST included")', (instance) => {
        // Sunday 8 March 2026: 13:30 UTC is 9:30 EDT, not 8:30 EST.
        expectAnswer(
          instance,
          { now: '2026-03-08T13:30:00Z' },
          refused('outside_calling_hours', '2026-03-08T14:00:00Z'),
        );
        expectAnswer(instance, { now: '2026-03-08T14:30:00Z' }, ALLOW);
      });

      test('DST in Toronto: on the day the clocks go back, the window opens at 10:00 EST (L-3; 11.2 step 5)', (instance) => {
        // Sunday 1 November 2026: 14:30 UTC is 9:30 EST, not 10:30 EDT.
        expectAnswer(
          instance,
          { now: '2026-11-01T14:30:00Z' },
          refused('outside_calling_hours', '2026-11-01T15:00:00Z'),
        );
        expectAnswer(instance, { now: '2026-11-01T15:30:00Z' }, ALLOW);
      });

      test('DST in Toronto: the next time to try across a change is wall-clock time on the new offset (11.2 step 5)', (instance) => {
        // Saturday 18:30 EST, then Sunday 10:00 EDT; Saturday 18:30 EDT, then Sunday 10:00 EST.
        expectAnswer(
          instance,
          { now: '2026-03-07T23:30:00Z' },
          refused('outside_calling_hours', '2026-03-08T14:00:00Z'),
        );
        expectAnswer(
          instance,
          { now: '2026-10-31T22:30:00Z' },
          refused('outside_calling_hours', '2026-11-01T15:00:00Z'),
        );
      });

      test('DST in Vancouver: when the clocks go forward, 10:00 PDT, and across the change (L-3; 11.2 step 5)', (instance) => {
        const vancouver = { contact: { timeZone: VANCOUVER } };
        expectAnswer(
          instance,
          { ...vancouver, now: '2026-03-08T16:30:00Z' },
          refused('outside_calling_hours', '2026-03-08T17:00:00Z'),
        );
        expectAnswer(instance, { ...vancouver, now: '2026-03-08T17:30:00Z' }, ALLOW);
        // Saturday 18:30 PST, then Sunday 10:00 PDT.
        expectAnswer(
          instance,
          { ...vancouver, now: '2026-03-08T02:30:00Z' },
          refused('outside_calling_hours', '2026-03-08T17:00:00Z'),
        );
      });

      test('DST in Vancouver: when the clocks go back, 10:00 PST, and across the change (L-3; 11.2 step 5)', (instance) => {
        // Sunday 2 November 2025.
        const vancouver = { contact: { timeZone: VANCOUVER } };
        expectAnswer(
          instance,
          { ...vancouver, now: '2025-11-02T17:30:00Z' },
          refused('outside_calling_hours', '2025-11-02T18:00:00Z'),
        );
        expectAnswer(instance, { ...vancouver, now: '2025-11-02T18:30:00Z' }, ALLOW);
        // Saturday 18:30 PDT, then Sunday 10:00 PST.
        expectAnswer(
          instance,
          { ...vancouver, now: '2025-11-02T01:30:00Z' },
          refused('outside_calling_hours', '2025-11-02T18:00:00Z'),
        );
      });

      test('DST: a Toronto organization and a Vancouver callee after both clocks went forward (11.2 step 5)', (instance) => {
        const changes = { org: { openingHours: officeHours() }, contact: { timeZone: VANCOUVER } };
        // Monday 9 March 2026: 9:00 PDT is 16:00 UTC; the office closes at 17:00 EDT, 21:00 UTC.
        expectAnswer(
          instance,
          { ...changes, now: '2026-03-09T15:30:00Z' },
          refused('outside_calling_hours', '2026-03-09T16:00:00Z'),
        );
        expectAnswer(
          instance,
          { ...changes, now: '2026-03-09T21:00:00Z' },
          refused('org_closed', '2026-03-10T16:00:00Z'),
        );
      });

      test('a zone without DST keeps its offset all year: Saskatchewan (11.2 step 5)', (instance) => {
        const regina = { contact: { timeZone: REGINA } };
        expectAnswer(
          instance,
          { ...regina, now: '2026-03-09T14:30:00Z' },
          refused('outside_calling_hours', '2026-03-09T15:00:00Z'),
        );
        expectAnswer(
          instance,
          { ...regina, now: '2026-07-06T14:30:00Z' },
          refused('outside_calling_hours', '2026-07-06T15:00:00Z'),
        );
        // Winnipeg, on daylight time in July, is already at 9:30.
        expectAnswer(instance, { contact: { timeZone: WINNIPEG }, now: '2026-07-06T14:30:00Z' }, ALLOW);
      });

      test("US selling: L-7's 8:00 to 21:00 never widens L-3's window (L-7; L-3)", (instance) => {
        const us = { ...sellingTask(), phone: MANHATTAN };
        const selling = { ...us, contact: { ...us.contact, timeZone: NEW_YORK } };
        expectAnswer(
          instance,
          { ...selling, now: '2026-01-14T13:30:00Z' },
          refused('outside_calling_hours', '2026-01-14T14:00:00Z'),
        );
        expectAnswer(
          instance,
          { ...selling, now: '2026-01-15T01:45:00Z' },
          refused('outside_calling_hours', '2026-01-15T14:00:00Z'),
        );
        expectAnswer(
          instance,
          { ...selling, now: '2026-01-17T14:00:00Z' },
          refused('outside_calling_hours', '2026-01-17T15:00:00Z'),
        );
        expectAnswer(
          instance,
          { ...selling, now: '2026-01-17T23:30:00Z' },
          refused('outside_calling_hours', '2026-01-18T15:00:00Z'),
        );
        expectAnswer(instance, { ...selling, now: '2026-01-14T15:00:00Z' }, ALLOW);
      });

      test('a window that next opens after `not_after` answers expired (11.2 step 7; MayCallResult)', (instance) => {
        expectAnswer(
          instance,
          { now: '2026-01-15T02:00:00Z', task: { notAfter: new Date('2026-01-15T04:00:00Z') } },
          refused('expired', null),
        );
      });

      test('a window that opens exactly at `not_after` answers that time: never after it (MayCallResult)', (instance) => {
        expectAnswer(
          instance,
          { now: '2026-01-15T02:00:00Z', task: { notAfter: new Date('2026-01-15T14:00:00Z') } },
          refused('outside_calling_hours', '2026-01-15T14:00:00Z'),
        );
      });
    });

    describe('6. Caps (11.2 step 6)', () => {
      test('org_concurrent_cap at the organization\'s calls at once, retried shortly (11.2 step 6; 18 "Outbound defaults")', (instance) => {
        expectAnswer(instance, { counters: { orgCallsInProgress: OUTBOUND_CAPS.ORG_CALLS_AT_ONCE - 1 } }, ALLOW);
        expectShortDelay(
          instance,
          { counters: { orgCallsInProgress: OUTBOUND_CAPS.ORG_CALLS_AT_ONCE } },
          'org_concurrent_cap',
        );
      });

      test("the organization's own calls-at-once setting is the cap (11.2 step 6; OrgOutboundCaps)", (instance) => {
        expectShortDelay(
          instance,
          { caps: { concurrentCalls: 1 }, counters: { orgCallsInProgress: 1 } },
          'org_concurrent_cap',
        );
      });

      test("org_daily_cap at the calls a day, retried in the next day's window (11.2 step 6)", (instance) => {
        expectAnswer(instance, { counters: { orgCallsToday: OUTBOUND_CAPS.ORG_CALLS_PER_DAY - 1 } }, ALLOW);
        expectAnswer(
          instance,
          { counters: { orgCallsToday: OUTBOUND_CAPS.ORG_CALLS_PER_DAY } },
          refused('org_daily_cap', '2026-01-15T14:00:00Z'),
        );
      });

      test("org_daily_cap's next day is the organization's, and its window the callee's: Friday's cap opens on Saturday (11.2 step 6)", (instance) => {
        const atCap = { orgCallsToday: OUTBOUND_CAPS.ORG_CALLS_PER_DAY };
        expectAnswer(
          instance,
          { contact: { timeZone: VANCOUVER }, now: '2026-01-14T18:00:00Z', counters: atCap },
          refused('org_daily_cap', '2026-01-15T17:00:00Z'),
        );
        expectAnswer(
          instance,
          { now: '2026-01-16T15:00:00Z', counters: atCap },
          refused('org_daily_cap', '2026-01-17T15:00:00Z'),
        );
      });

      test("outbound_minutes_cap when outbound's seconds and the 5 minutes to reserve pass the share of included minutes, until the cycle ends (11.2 step 6; 14.4)", (instance) => {
        // The most is outbound's share of the included seconds, less what the dialer reserves.
        expectAnswer(instance, { counters: { orgOutboundSeconds: LAST_ALLOWED_SECONDS } }, ALLOW);
        expectAnswer(
          instance,
          { counters: { orgOutboundSeconds: LAST_ALLOWED_SECONDS + 1 } },
          refused('outbound_minutes_cap', CYCLE_END),
        );
      });

      test("the organization's narrower share applies (11.2 step 6; OrgOutboundCaps.monthlyMinutesPercent)", (instance) => {
        const lastAllowed = (INCLUDED_SECONDS * 30) / 100 - OUTBOUND_DIALING.RESERVED_SECONDS;
        expectAnswer(
          instance,
          { caps: { monthlyMinutesPercent: 30 }, counters: { orgOutboundSeconds: lastAllowed } },
          ALLOW,
        );
        expectAnswer(
          instance,
          { caps: { monthlyMinutesPercent: 30 }, counters: { orgOutboundSeconds: lastAllowed + 1 } },
          refused('outbound_minutes_cap', CYCLE_END),
        );
      });

      test('a share set above 50% never lets outbound use more than half the allowance (14.4)', (instance) => {
        expectAnswer(
          instance,
          { caps: { monthlyMinutesPercent: 80 }, counters: { orgOutboundSeconds: LAST_ALLOWED_SECONDS + 1 } },
          refused('outbound_minutes_cap', CYCLE_END),
        );
      });

      test('no included minutes leaves outbound none (11.2 step 6)', (instance) => {
        expectAnswer(instance, { counters: { includedSeconds: 0 } }, refused('outbound_minutes_cap', CYCLE_END));
      });

      test("outbound_minutes_cap after the cycle's end, before the cycle rolls over, is retried shortly, never at the past cycle end, while a cycle end after now is the next time however soon it comes (QUESTIONS.md Q157, Q159; MayCall step 6; MayCallResult)", (instance) => {
        const over = LAST_ALLOWED_SECONDS + 1;
        expectShortDelay(
          instance,
          { counters: { orgOutboundSeconds: over, cycleEnd: new Date('2026-01-14T12:00:00Z') } },
          'outbound_minutes_cap',
        );
        expectShortDelay(
          instance,
          { counters: { orgOutboundSeconds: over, cycleEnd: new Date(NOW) } },
          'outbound_minutes_cap',
        );
        // A second after now is after now: the cycle end itself, never a later short delay.
        expectAnswer(
          instance,
          { counters: { orgOutboundSeconds: over, cycleEnd: new Date('2026-01-14T15:00:01Z') } },
          refused('outbound_minutes_cap', '2026-01-14T15:00:01Z'),
        );
      });

      test('trunk_pacing at the trunk\'s calls-per-second limit, retried shortly (11.2 step 6; 12 "Toll fraud")', (instance) => {
        expectShortDelay(
          instance,
          { counters: { trunkCallsLastSecond: OUTBOUND_CAPS.TRUNK_CALLS_PER_SECOND } },
          'trunk_pacing',
        );
        expectAnswer(instance, { counters: { trunkCallsPerSecond: 5, trunkCallsLastSecond: 4 } }, ALLOW);
        expectShortDelay(instance, { counters: { trunkCallsPerSecond: 5, trunkCallsLastSecond: 5 } }, 'trunk_pacing');
      });

      test('task_attempts_cap after 3 attempts, with no next time (11.2 step 6 "3 attempts per task")', (instance) => {
        const earlier = { lastAttemptAt: new Date('2026-01-13T19:00:00Z'), lastAttemptOutcome: 'no_answer' } as const;
        expectAnswer(instance, { task: { ...earlier, attempts: OUTBOUND_CAPS.ATTEMPTS_PER_TASK - 1 } }, ALLOW);
        expectAnswer(
          instance,
          { task: { ...earlier, attempts: OUTBOUND_CAPS.ATTEMPTS_PER_TASK } },
          refused('task_attempts_cap', null),
        );
      });

      test('us_3_in_30: a US number without consent called 3 times in 30 days, until the oldest is 30 days old (L-7)', (instance) => {
        const calls = ['2025-12-20T15:00:00Z', '2026-01-05T15:00:00Z', '2026-01-12T15:00:00Z'].map(
          (iso) => new Date(iso),
        );
        expectAnswer(instance, usCallback(calls.slice(1)), ALLOW);
        expectAnswer(instance, usCallback(calls), refused('us_3_in_30', '2026-01-19T15:00:00Z'));
        // At that time, Monday 10:00 in New York, the oldest no longer counts.
        expectAnswer(instance, { ...usCallback(calls), now: '2026-01-19T15:00:00Z' }, ALLOW);
      });

      test('us_3_in_30: a call exactly 30 days old no longer counts (L-7)', (instance) => {
        const calls = ['2025-12-15T15:00:00Z', '2026-01-05T15:00:00Z', '2026-01-12T15:00:00Z'].map(
          (iso) => new Date(iso),
        );
        expectAnswer(instance, usCallback(calls), ALLOW);
      });

      test('us_3_in_30 applies to a toll-free number, which counts as a US number by its area code, whatever zone the contact has, or with none on record (L-7; MayCall step 6; QUESTIONS.md Q120)', (instance) => {
        const calls = ['2025-12-20T15:00:00Z', '2026-01-05T15:00:00Z', '2026-01-12T15:00:00Z'].map(
          (iso) => new Date(iso),
        );
        const capped = refused('us_3_in_30', '2026-01-19T15:00:00Z');
        for (const timeZone of [NEW_YORK, TORONTO]) {
          expectAnswer(
            instance,
            { ...usCallback(calls), phone: TOLL_FREE, contact: { consent: null, timeZone } },
            capped,
          );
        }
        // With no zone on record it may ring anywhere from Newfoundland to Hawaii (11.2 step 5): 23:00 UTC
        // on a weekday is inside the window in every one of those zones, now and at the next time.
        const lateCalls = ['2025-12-22T23:00:00Z', '2026-01-05T23:00:00Z', '2026-01-12T23:00:00Z'].map(
          (iso) => new Date(iso),
        );
        expectAnswer(
          instance,
          {
            ...usCallback(lateCalls),
            phone: TOLL_FREE,
            contact: { consent: null, timeZone: null },
            now: '2026-01-14T23:00:00Z',
          },
          refused('us_3_in_30', '2026-01-21T23:00:00Z'),
        );
      });

      test('us_3_in_30: with more than 3 calls, the next try is when the oldest of the latest 3 turns 30 days old, so only 2 remain (L-7)', (instance) => {
        const calls = ['2025-12-20T15:00:00Z', '2025-12-28T15:00:00Z', '2026-01-05T15:00:00Z', '2026-01-12T15:00:00Z'];
        expectAnswer(
          instance,
          usCallback(calls.map((iso) => new Date(iso))),
          refused('us_3_in_30', '2026-01-27T15:00:00Z'),
        );
        // The calls come in no set order (MayCallCounters.recentCallsToNumber): the same answer.
        const shuffled = [calls[2], calls[0], calls[3], calls[1]] as string[];
        expectAnswer(
          instance,
          usCallback(shuffled.map((iso) => new Date(iso))),
          refused('us_3_in_30', '2026-01-27T15:00:00Z'),
        );
      });

      test("3-in-30 doesn't apply with consent for the purpose, the booking's reminder consent included, or to Canadian numbers (L-7; CONSENT_BASIS)", (instance) => {
        const calls = ['2025-12-20', '2025-12-28', '2026-01-05', '2026-01-10', '2026-01-12'].map(
          (date) => new Date(`${date}T15:00:00Z`),
        );
        for (const purpose of ['reminder', 'confirmation', 'reschedule'] as const) {
          expectAnswer(
            instance,
            {
              phone: MANHATTAN,
              task: { purpose },
              contact: { consent: 'granted', timeZone: NEW_YORK },
              counters: { recentCallsToNumber: calls },
            },
            ALLOW,
          );
        }
        expectAnswer(
          instance,
          { task: callbackTask(), contact: { consent: null }, counters: { recentCallsToNumber: calls } },
          ALLOW,
        );
      });

      test('deployment_cap at the deployment\'s outbound calls at once, retried shortly (11.2 step 6 "Deployment-wide")', (instance) => {
        expectAnswer(instance, { counters: { deploymentCallsInProgress: 99, deploymentMaxCalls: 100 } }, ALLOW);
        expectShortDelay(
          instance,
          { counters: { deploymentCallsInProgress: 100, deploymentMaxCalls: 100 } },
          'deployment_cap',
        );
      });

      test("engine_account_cap keeps the engine account's outbound below 60% of its limit, this call included (11.2 step 6; 13.2)", (instance) => {
        // A limit of 50: 29 outbound calls is 58%; a 30th would be 60%.
        expectAnswer(instance, { counters: { engineAccountOutboundCalls: 28, engineAccountCallLimit: 50 } }, ALLOW);
        expectShortDelay(
          instance,
          { counters: { engineAccountOutboundCalls: 29, engineAccountCallLimit: 50 } },
          'engine_account_cap',
        );
      });

      test('the caps run in 11.2 order, the first failing one answering (11.2 step 6)', (instance) => {
        const failing: Array<[MayCallReason, Partial<MayCallCounters>, Partial<MayCallTask>]> = [
          ['org_concurrent_cap', { orgCallsInProgress: OUTBOUND_CAPS.ORG_CALLS_AT_ONCE }, {}],
          ['org_daily_cap', { orgCallsToday: OUTBOUND_CAPS.ORG_CALLS_PER_DAY }, {}],
          ['outbound_minutes_cap', { orgOutboundSeconds: INCLUDED_SECONDS }, {}],
          ['trunk_pacing', { trunkCallsLastSecond: OUTBOUND_CAPS.TRUNK_CALLS_PER_SECOND }, {}],
          ['task_attempts_cap', {}, { attempts: OUTBOUND_CAPS.ATTEMPTS_PER_TASK }],
          [
            'us_3_in_30',
            { recentCallsToNumber: dailyCallsBefore(OUTBOUND_CAPS.US_RESIDENTIAL_CALLS_WITHOUT_CONSENT) },
            {},
          ],
          ['deployment_cap', { deploymentCallsInProgress: 100 }, {}],
          ['engine_account_cap', { engineAccountOutboundCalls: 50 }, {}],
        ];
        failing.forEach(([reason], index) => {
          const rest = failing.slice(index);
          const base = usCallback([]);
          const result = decide(
            instance,
            scenario({
              ...base,
              counters: Object.assign({}, ...rest.map(([, counters]) => counters)) as Partial<MayCallCounters>,
              task: Object.assign({ ...base.task }, ...rest.map(([, , task]) => task)) as Partial<MayCallTask>,
            }),
          );
          expect(result.allow ? null : result.reason).toBe(reason);
        });
      });

      test('the window runs before the caps (11.2 steps 5 and 6)', (instance) => {
        expectAnswer(
          instance,
          { now: '2026-01-14T13:30:00Z', counters: { orgCallsInProgress: OUTBOUND_CAPS.ORG_CALLS_AT_ONCE } },
          refused('outside_calling_hours', '2026-01-14T14:00:00Z'),
        );
      });

      test('a short delay that would pass `not_after` answers expired (MayCallResult)', (instance) => {
        expectAnswer(
          instance,
          { task: { notAfter: new Date(NOW) }, counters: { orgCallsInProgress: OUTBOUND_CAPS.ORG_CALLS_AT_ONCE } },
          refused('expired', null),
        );
      });
    });

    describe('7. Retries and expiry (11.2 step 7)', () => {
      test('retry_too_soon less than 4 hours after the last attempt, retried 4 hours after it (11.2 step 7)', (instance) => {
        const now = '2026-01-14T19:00:00Z';
        const attempt = (at: string) =>
          ({ attempts: 1, lastAttemptAt: new Date(at), lastAttemptOutcome: 'no_answer' }) as const;
        expectAnswer(
          instance,
          { now, task: attempt('2026-01-14T15:01:00Z') },
          refused('retry_too_soon', '2026-01-14T19:01:00Z'),
        );
        expectAnswer(instance, { now, task: attempt('2026-01-14T15:00:00Z') }, ALLOW);
      });

      test('voicemail_same_window after a voicemail in the same window, retried in the next window (11.2 step 7)', (instance) => {
        // A voicemail at 9:30 on Wednesday; 14:00 is the same window, Thursday 9:00 the next.
        expectAnswer(
          instance,
          { now: '2026-01-14T19:00:00Z', task: voicemailAt('2026-01-14T14:30:00Z') },
          refused('voicemail_same_window', '2026-01-15T14:00:00Z'),
        );
      });

      test("after Friday's voicemail the next window is Saturday's (11.2 step 7; L-3)", (instance) => {
        expectAnswer(
          instance,
          { now: '2026-01-16T19:00:00Z', task: voicemailAt('2026-01-16T14:30:00Z') },
          refused('voicemail_same_window', '2026-01-17T15:00:00Z'),
        );
      });

      test("a voicemail in an earlier window doesn't refuse (11.2 step 7)", (instance) => {
        expectAnswer(instance, { task: voicemailAt('2026-01-13T21:00:00Z') }, ALLOW);
      });

      test('only a voicemail closes its window: no answer and busy are retried in it (11.2 step 7)', (instance) => {
        for (const outcome of ['no_answer', 'busy'] as const) {
          expectAnswer(
            instance,
            {
              now: '2026-01-14T19:00:00Z',
              task: { attempts: 1, lastAttemptAt: new Date('2026-01-14T14:30:00Z'), lastAttemptOutcome: outcome },
            },
            ALLOW,
          );
        }
      });

      test("the window a voicemail closes is the day's calling window: a lunch break doesn't open a new one (11.2 step 7)", (instance) => {
        const weekly = [...hours(WEEKDAYS, '09:00', '12:00'), ...hours(WEEKDAYS, '13:00', '17:00')];
        expectAnswer(
          instance,
          {
            now: '2026-01-14T19:00:00Z',
            task: voicemailAt('2026-01-14T14:30:00Z'),
            org: { openingHours: { timeZone: TORONTO, weekly, closures: [] } },
          },
          refused('voicemail_same_window', '2026-01-15T14:00:00Z'),
        );
      });

      test('retry_too_soon answers before voicemail_same_window (11.2 step 7)', (instance) => {
        expectAnswer(
          instance,
          { now: '2026-01-14T19:00:00Z', task: voicemailAt('2026-01-14T17:00:00Z') },
          refused('retry_too_soon', '2026-01-14T21:00:00Z'),
        );
      });

      test('expired once `not_after` has passed (11.2 step 7: "the task expires at `not_after`")', (instance) => {
        expectAnswer(instance, { task: { notAfter: new Date('2026-01-14T14:59:00Z') } }, refused('expired', null));
      });

      test('at `not_after` itself the task can still be called (11.2 step 7)', (instance) => {
        expectAnswer(instance, { task: { notAfter: new Date(NOW) } }, ALLOW);
      });

      test('a retry that would fall after `not_after` answers expired (11.2 step 7; MayCallResult)', (instance) => {
        expectAnswer(
          instance,
          {
            now: '2026-01-14T19:00:00Z',
            task: {
              attempts: 1,
              lastAttemptAt: new Date('2026-01-14T17:00:00Z'),
              lastAttemptOutcome: 'no_answer',
              notAfter: new Date('2026-01-14T20:00:00Z'),
            },
          },
          refused('expired', null),
        );
        expectAnswer(
          instance,
          {
            now: '2026-01-14T19:00:00Z',
            task: { ...voicemailAt('2026-01-14T14:30:00Z'), notAfter: new Date('2026-01-15T03:00:00Z') },
          },
          refused('expired', null),
        );
      });

      test('the caps run before the retries (11.2 steps 6 and 7)', (instance) => {
        expectAnswer(
          instance,
          {
            task: {
              attempts: OUTBOUND_CAPS.ATTEMPTS_PER_TASK,
              lastAttemptAt: new Date('2026-01-14T14:00:00Z'),
              lastAttemptOutcome: 'voicemail',
            },
          },
          refused('task_attempts_cap', null),
        );
      });
    });
  });

  /** Asserts a refusal whose next time to try is a short delay after now (11.2 step 6). */
  function expectShortDelay(instance: Instance, changes: Changes, reason: MayCallReason): void {
    const s = scenario(changes);
    const result = decide(instance, s);
    expect(result.allow ? null : result.reason).toBe(reason);
    const next = result.allow ? null : result.nextAttemptAt;
    expect(next).toBeInstanceOf(Date);
    if (next instanceof Date) {
      expect(next.getTime()).toBeGreaterThan(s.now.getTime());
      expect(next.getTime()).toBeLessThanOrEqual(s.now.getTime() + SHORT_DELAY_MAX_MS);
    }
  }
}

/**
 * mayCall's answer, after checking that it changed none of its arguments, answers a copy of them the
 * same way, and keeps MayCallResult's invariants.
 */
function decide(instance: Instance, s: Scenario): MayCallResult {
  const before = structuredClone(s);
  const result = instance.subject(s.task, s.contact, s.org, s.now, s.counters);
  expect(s).toEqual(before);
  const copy = structuredClone(before);
  expect(instance.subject(copy.task, copy.contact, copy.org, copy.now, copy.counters)).toEqual(result);
  if (result.allow) {
    expect(result).toEqual(ALLOW);
    return result;
  }
  expect(MayCallReasonSchema.safeParse(result.reason).success).toBe(true);
  const next = result.nextAttemptAt;
  if (STANDING.has(result.reason) || result.reason === 'task_attempts_cap' || result.reason === 'expired') {
    expect(next).toBeNull();
  }
  if (ALWAYS_NEXT.has(result.reason)) expect(next).toBeInstanceOf(Date);
  if (next !== null) {
    expect(next).toBeInstanceOf(Date);
    expect(next.getTime()).toBeGreaterThan(s.now.getTime());
    if (s.task.notAfter !== null) expect(next.getTime()).toBeLessThanOrEqual(s.task.notAfter.getTime());
  }
  return result;
}

function refused(reason: MayCallReason, next: string | null): MayCallResult {
  return { allow: false, reason, nextAttemptAt: next === null ? null : new Date(next) };
}

/**
 * The baseline: a reminder for a consented contact in Montreal, from an enabled organization in
 * Toronto that is always open, with no cap reached, on a Wednesday at 10:00 Toronto time.
 */
function baseline(): Scenario {
  return {
    task: {
      id: 'task_1',
      contactId: 'con_1',
      phone: MONTREAL,
      purpose: 'reminder',
      subject: { kind: 'appointment', id: 'apt_1' },
      campaignId: null,
      attempts: 0,
      lastAttemptAt: null,
      lastAttemptOutcome: null,
      notBefore: new Date('2025-01-01T00:00:00Z'),
      notAfter: null,
      selling: false,
    },
    contact: {
      id: 'con_1',
      phone: MONTREAL,
      timeZone: TORONTO,
      blocked: false,
      doNotCall: false,
      optedOut: false,
      consent: 'granted',
      consentInWriting: false,
      dnclScrub: null,
    },
    org: {
      id: 'org_a',
      outboundEnabled: true,
      outboundTermsAccepted: true,
      suspended: false,
      billingOutbound: 'all',
      callingWindow: null,
      openingHours: { timeZone: TORONTO, weekly: hours(EVERY_DAY, '00:00', '24:00'), closures: [] },
      caps: {
        concurrentCalls: OUTBOUND_CAPS.ORG_CALLS_AT_ONCE,
        callsPerDay: OUTBOUND_CAPS.ORG_CALLS_PER_DAY,
        monthlyMinutesPercent: OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO * 100,
      },
    },
    now: new Date(NOW),
    counters: {
      orgCallsInProgress: 0,
      orgCallsToday: 0,
      orgOutboundSeconds: 0,
      includedSeconds: INCLUDED_SECONDS,
      cycleEnd: new Date(CYCLE_END),
      recentCallsToNumber: [],
      trunkCallsLastSecond: 0,
      trunkCallsPerSecond: OUTBOUND_CAPS.TRUNK_CALLS_PER_SECOND,
      deploymentCallsInProgress: 0,
      deploymentMaxCalls: 100,
      engineAccountOutboundCalls: 0,
      engineAccountCallLimit: 50,
    },
  };
}

/** The baseline with these changes. */
function scenario(changes: Changes = {}): Scenario {
  const s = baseline();
  if (changes.now !== undefined) s.now = new Date(changes.now);
  if (changes.task !== undefined) s.task = { ...s.task, ...changes.task };
  if (changes.org !== undefined) s.org = { ...s.org, ...changes.org };
  if (changes.caps !== undefined) s.org = { ...s.org, caps: { ...s.org.caps, ...changes.caps } };
  if (changes.counters !== undefined) s.counters = { ...s.counters, ...changes.counters };
  if (changes.contact === null) s.contact = null;
  else if (changes.contact !== undefined && s.contact !== null) s.contact = { ...s.contact, ...changes.contact };
  if (changes.phone !== undefined) {
    s.task = { ...s.task, phone: changes.phone };
    if (s.contact !== null) s.contact = { ...s.contact, phone: changes.phone };
  }
  return s;
}

function hours(days: readonly Weekday[], opens: string, closes: string): OrgOpeningInterval[] {
  return days.map((day) => ({ day, opens, closes }));
}

/** A Toronto office: weekdays 9:00 to 17:00 and Saturdays 10:00 to 16:00, with these closures. */
function officeHours(closures: MayCallOrg['openingHours']['closures'] = []): MayCallOrg['openingHours'] {
  return {
    timeZone: TORONTO,
    weekly: [...hours(WEEKDAYS, '09:00', '17:00'), ...hours(['sat'], '10:00', '16:00')],
    closures,
  };
}

/** A callback the person asked for in a message (11.1). */
function callbackTask(): Partial<MayCallTask> {
  return { purpose: 'callback', subject: { kind: 'message', id: 'msg_1' } };
}

/**
 * A selling task with express consent, given in writing, and a scrub from 4 days ago that didn't list
 * the number (L-6).
 */
function sellingTask(): { task: Partial<MayCallTask>; contact: Partial<MayCallContact> } {
  return {
    task: { purpose: 'selling', subject: null, campaignId: 'cmp_1', selling: true },
    contact: {
      consent: 'granted',
      consentInWriting: true,
      dnclScrub: { checkedAt: new Date('2026-01-10T00:00:00Z'), listed: false },
    },
  };
}

/**
 * A callback to a New York number with no consent record, called at these times in the last 30 days
 * (L-7): the person's request is its basis (11.1), but no consent for 3-in-30, the conservative reading.
 */
function usCallback(recentCallsToNumber: Date[]): Changes {
  return {
    phone: MANHATTAN,
    task: callbackTask(),
    contact: { consent: null, timeZone: NEW_YORK },
    counters: { recentCallsToNumber },
  };
}

/**
 * One call to the number on each of the `count` days before NOW, at NOW's time: all inside L-7's
 * window while `count` is below OUTBOUND_CAPS.US_RESIDENTIAL_WINDOW_DAYS.
 */
function dailyCallsBefore(count: number): Date[] {
  return Array.from({ length: count }, (_, day) => new Date(Date.parse(NOW) - (day + 1) * DAY_MS));
}

/** A task whose last attempt left a voicemail at that instant. */
function voicemailAt(iso: string): Partial<MayCallTask> {
  return { attempts: 1, lastAttemptAt: new Date(iso), lastAttemptOutcome: 'voicemail' };
}
