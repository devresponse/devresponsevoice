// The KnowledgeService contract (W1-KNOW; 10.3 getOrgHours, getServices, searchKnowledge,
// noteUnansweredQuestion; 7.6; IN-2). W1-KNOW's service passes it against its test database and the
// search index and embedder fakes, and so does FakeKnowledgeService. The driver sets the clock, seeds
// facts and search answers, and reads back what the interface can't show. Every call runs in a
// transaction the driver opens as the organization (TransactionDriver), and every tool output is checked
// with the tool's output schema (10.3): a searchKnowledge answer over SEARCH_KNOWLEDGE_MAX_TOKENS by the
// contract's one count, `knowledgeTokens`, taken passage by passage and summed, fails. A result over the
// cap is trimmed as QUESTIONS.md Q151 reads 7.6, which the suite checks step by step: whole passages
// while they fit, then the next one cut after its last whole word that fits, then nothing. Dates and
// times are wall-clock in the organization's time zone (QUESTIONS.md Q22).

import { describe, expect } from '@devresponse/voice-testing';
import type { CallContext, CallId, OrgId, TimeZone } from '../common.ts';
import { SEARCH_KNOWLEDGE_MAX_TOKENS } from '../constants.ts';
import { type DomainError, isDomainError } from '../domains/errors.ts';
import type {
  KnowledgeService,
  OfferedService,
  OrgClosure,
  OrgOpeningHours,
  OrgOpeningInterval,
} from '../domains/knowledge.ts';
import {
  type GetOrgHoursOutput,
  GetOrgHoursOutputSchema,
  type GetServicesOutput,
  GetServicesOutputSchema,
  knowledgeTokens,
  type SearchKnowledgeOutput,
  SearchKnowledgeOutputSchema,
  ToolOkOutputSchema,
  type ToolPassage,
} from '../tools.ts';
import {
  type CreateInstance,
  driverMethod,
  type SkipOption,
  type SuiteInstance,
  type TransactionDriver,
  testOrSkip,
} from './instance.ts';

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs driver methods an
 * implementation may not be able to give; one that can't lists the feature in `skip`, and its tests are
 * reported as skipped.
 * - `search-failure`: `failNextSearch`, a search that neither the index nor Postgres answers in time
 *   (7.6 "Failover").
 * - `warm`: `warmedOrgs` and `setIndexCanWarm`: which index spaces were warmed, and an active index
 *   that can't warm (7.6 "Cold spaces"; `SearchIndex.can.warm`).
 * - `warm-failure`: `failNextWarm`, a warm-up the index fails (7.6 "Cold spaces").
 */
export type KnowledgeServiceFeature = 'search-failure' | 'warm' | 'warm-failure';

/** A question noteUnansweredQuestion kept, as the driver reads it back (10.3). */
export interface KnowledgeNotedQuestion {
  question: string;
  /** The call it was asked on. */
  callId: CallId;
}

/**
 * What the suite needs beyond the interface, bound to one service. Optional methods belong to a
 * KnowledgeServiceFeature, or are a hook a harness may need.
 */
export interface KnowledgeServiceDriver extends TransactionDriver {
  /**
   * Sets the service's clock: getOrgHours' `today`, `today_weekday`, `now` and `open_now`, and which
   * closures are still to come (10.3; QUESTIONS.md Q22).
   */
  setNow(at: Date): Promise<void>;
  /**
   * Sets the organization's time zone, weekly hours and closures, replacing earlier ones (8
   * `orgs.timezone`; `org_facts` kinds hours and closure; IN-2). Here `closures` holds every closure
   * set, past ones included, in any order.
   */
  setHours(orgId: OrgId, hours: OrgOpeningHours): Promise<void>;
  /** Adds services after the organization's others, in this order (8 `org_facts` kind service), and answers them with their IDs. */
  addServices(orgId: OrgId, services: Array<Omit<OfferedService, 'id'>>): Promise<OfferedService[]>;
  /**
   * Makes `passages` the organization's matches for `query`, best first, as the active index and
   * Postgres answer it (7.6 "Search"): a real service's driver writes them as chunks of `ready`
   * documents, FAQs or services, and has the index fake rank them so. A `document` passage's document
   * is one of the organization's documents.
   */
  seedSearch(orgId: OrgId, query: string, passages: ToolPassage[]): Promise<void>;
  /** The questions noted in the organization, oldest first, with their calls (10.3 noteUnansweredQuestion). */
  unansweredQuestions(orgId: OrgId): Promise<KnowledgeNotedQuestion[]>;
  /**
   * Optional hook: makes the call in `ctx` exist for its organization, agent and number (8 `calls`),
   * for an implementation whose tables need the call before a noted question can name it. The suite
   * calls it before each tool call, so a call may be started more than once: later starts change
   * nothing.
   */
  startCall?(ctx: CallContext): Promise<void>;
  /**
   * Feature `search-failure`: the organization's next search gets no answer in time from the index or
   * from Postgres (7.6 "Failover").
   */
  failNextSearch?(orgId: OrgId): Promise<void>;
  /** Feature `warm`: the organizations whose index space was warmed, oldest first, once per warm-up (7.6 "Cold spaces"). */
  warmedOrgs?(): Promise<OrgId[]>;
  /** Feature `warm`: sets whether the active index can warm a space (`SearchIndex.can.warm`; 7.6 "Cold spaces"). */
  setIndexCanWarm?(can: boolean): Promise<void>;
  /** Feature `warm-failure`: the index's next warm-up fails (7.6 "Cold spaces"). */
  failNextWarm?(): Promise<void>;
}

/** How knowledgeServiceContract reaches the service under test, and the features it can't support. */
export interface KnowledgeServiceContractOptions extends SkipOption<KnowledgeServiceFeature> {
  /**
   * A fresh service with no facts and no knowledge, whose active index can warm (`SearchIndex.can.warm`),
   * and its driver, for each test; `dispose` runs after the test.
   */
  create: CreateInstance<KnowledgeService, KnowledgeServiceDriver>;
}

type Instance = SuiteInstance<KnowledgeService, KnowledgeServiceDriver>;

const ORG_A = 'org_a';
const ORG_B = 'org_b';
const TORONTO: TimeZone = 'America/Toronto';
const TOKYO: TimeZone = 'Asia/Tokyo';

// Instants, with their wall-clock time in Toronto (UTC−5 in December). 4 December 2026 is a Friday.
/** Friday 4 December 2026, 10:07:42 in Toronto. */
const FRIDAY_MORNING = new Date('2026-12-04T15:07:42Z');
/** Friday 22:30 in Toronto; already Saturday 03:30 in UTC and Saturday 12:30 in Tokyo. */
const FRIDAY_NIGHT = new Date('2026-12-05T03:30:00Z');

const FRIDAY_NINE_TO_FIVE: OrgOpeningInterval = { day: 'fri', opens: '09:00', closes: '17:00' };

const HAIRCUT: Omit<OfferedService, 'id'> = {
  name: 'Haircut',
  description: 'A wash, cut and style.',
  durationMinutes: 45,
  price: { amountMinor: 4000, currency: 'CAD' },
  priceNote: null,
  booking: 'book',
};
const COLOUR_CONSULTATION: Omit<OfferedService, 'id'> = {
  name: 'Colour consultation',
  description: null,
  durationMinutes: null,
  price: null,
  priceNote: 'free',
  booking: 'request',
};
const WEDDING_STYLING: Omit<OfferedService, 'id'> = {
  name: 'Wedding styling',
  description: 'Hair for the wedding party, at the venue.',
  durationMinutes: 180,
  price: null,
  priceNote: 'from $300',
  booking: 'none',
};

const PARKING_QUESTION = 'Is there parking?';
const PARKING_FAQ: ToolPassage = {
  text: 'Is there parking?\nYes: free parking behind the building on weekdays.',
  kind: 'faq',
  document_id: null,
};
const PARKING_DOCUMENT: ToolPassage = {
  text: 'Visitors park in the lot behind the clinic. The lot is free on weekdays and Saturdays.',
  kind: 'document',
  document_id: 'doc_1',
};
const PARKING_SERVICE: ToolPassage = { text: 'Valet parking. From $15.', kind: 'service', document_id: null };

/** Long words: its knowledgeTokens are its code points ÷ 4, more than its words × 4 ÷ 3. */
const LONG_WORDS = 'The clinic has free parking behind the building on weekdays and on Saturdays.';
/** Short words: its knowledgeTokens are its words × 4 ÷ 3, more than its code points ÷ 4. */
const SHORT_WORDS = 'We do it in an hour or so if we can.';
/** A code point outside the Basic Multilingual Plane: one code point, two UTF-16 code units. */
const CAR = '\u{1F697}';

export function knowledgeServiceContract(subject: string, options: KnowledgeServiceContractOptions): void {
  /**
   * One test with a fresh instance, disposed of after it; skipped when its feature is in
   * `options.skip`.
   */
  const test = (
    title: string,
    body: (instance: Instance) => Promise<void>,
    feature: KnowledgeServiceFeature | null = null,
  ): void => {
    testOrSkip(options.skip, feature, title, async () => {
      const instance = await options.create();
      try {
        await body(instance);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`KnowledgeService contract: ${subject}`, () => {
    // getOrgHours and openingHours (10.3; QUESTIONS.md Q22, Q153) -------------------------------------

    test("getOrgHours gives the time zone, today, today's weekday and the time now at the organization (10.3 getOrgHours; QUESTIONS.md Q22)", async (instance) => {
      await instance.driver.setNow(FRIDAY_MORNING);
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        time_zone: TORONTO,
        today: '2026-12-04',
        today_weekday: 'fri',
        now: '10:07',
      });
    });

    test("today, its weekday and now follow the organization's time zone across a date boundary (QUESTIONS.md Q22)", async (instance) => {
      await instance.driver.setNow(FRIDAY_NIGHT);
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO));
      await instance.driver.setHours(ORG_B, hoursIn(TOKYO));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        time_zone: TORONTO,
        today: '2026-12-04',
        today_weekday: 'fri',
        now: '22:30',
      });
      expect(await orgHours(instance, ORG_B)).toMatchObject({
        time_zone: TOKYO,
        today: '2026-12-05',
        today_weekday: 'sat',
        now: '12:30',
      });
    });

    test("now follows daylight saving time in the organization's time zone (QUESTIONS.md Q22)", async (instance) => {
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO));
      await instance.driver.setNow(new Date('2026-03-08T06:59:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        today: '2026-03-08',
        today_weekday: 'sun',
        now: '01:59',
      });
      await instance.driver.setNow(new Date('2026-03-08T07:00:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        today: '2026-03-08',
        today_weekday: 'sun',
        now: '03:00',
      });
    });

    test('open_now is true from opens up to, not including, closes (10.3 getOrgHours; QUESTIONS.md Q153)', async (instance) => {
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, [FRIDAY_NINE_TO_FIVE]));
      const openAt = async (iso: string): Promise<boolean> => {
        await instance.driver.setNow(new Date(iso));
        return (await orgHours(instance, ORG_A)).open_now;
      };
      expect(await openAt('2026-12-04T13:59:00Z')).toBe(false);
      expect(await openAt('2026-12-04T14:00:00Z')).toBe(true);
      expect(await openAt('2026-12-04T21:59:59Z')).toBe(true);
      expect(await openAt('2026-12-04T22:00:00Z')).toBe(false);
    });

    test("open_now reads the organization's own weekday and time, not UTC's (QUESTIONS.md Q22)", async (instance) => {
      await instance.driver.setNow(FRIDAY_NIGHT);
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, [{ day: 'fri', opens: '18:00', closes: '23:00' }]));
      await instance.driver.setHours(ORG_B, hoursIn(TOKYO, [{ day: 'fri', opens: '00:00', closes: '24:00' }]));
      expect((await orgHours(instance, ORG_A)).open_now).toBe(true);
      expect((await orgHours(instance, ORG_B)).open_now).toBe(false);
    });

    test('closes 24:00 is midnight at the end of the day (QUESTIONS.md Q22)', async (instance) => {
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, [{ day: 'fri', opens: '18:00', closes: '24:00' }]));
      await instance.driver.setNow(new Date('2026-12-05T04:59:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        today: '2026-12-04',
        today_weekday: 'fri',
        now: '23:59',
        open_now: true,
      });
      await instance.driver.setNow(new Date('2026-12-05T05:00:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        today: '2026-12-05',
        today_weekday: 'sat',
        now: '00:00',
        open_now: false,
      });
    });

    for (const clockChange of CLOCK_CHANGE_OPENING_CASES) {
      test(`open_now on a day the ${clockChange.what} (OrgOpeningInterval; QUESTIONS.md Q153)`, async (instance) => {
        await instance.driver.setHours(ORG_A, clockChange.hours);
        await instance.driver.setNow(new Date(clockChange.at));
        const hours = await orgHours(instance, ORG_A);
        expect([hours.today_weekday, hours.open_now]).toEqual(['sun', clockChange.open]);
      });
    }

    test("hours past midnight continue in the next day's entry from 00:00 (QUESTIONS.md Q22)", async (instance) => {
      await instance.driver.setHours(
        ORG_A,
        hoursIn(TORONTO, [
          { day: 'fri', opens: '18:00', closes: '24:00' },
          { day: 'sat', opens: '00:00', closes: '02:00' },
        ]),
      );
      await instance.driver.setNow(new Date('2026-12-05T06:30:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({ now: '01:30', open_now: true });
      await instance.driver.setNow(new Date('2026-12-05T07:00:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({ now: '02:00', open_now: false });
    });

    test('a day with two intervals, such as a lunch break, is closed between them (10.3 getOrgHours)', async (instance) => {
      const lunchBreak: OrgOpeningInterval[] = [
        { day: 'mon', opens: '13:00', closes: '17:00' },
        { day: 'mon', opens: '09:00', closes: '12:00' },
      ];
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, lunchBreak));
      await instance.driver.setNow(new Date('2026-12-07T17:30:00Z'));
      const atLunch = await orgHours(instance, ORG_A);
      expect(atLunch).toMatchObject({ today: '2026-12-07', today_weekday: 'mon', now: '12:30', open_now: false });
      expect(sortedIntervals(atLunch.weekly)).toEqual(sortedIntervals(lunchBreak));
      await instance.driver.setNow(new Date('2026-12-07T18:00:00Z'));
      expect((await orgHours(instance, ORG_A)).open_now).toBe(true);
    });

    test('getOrgHours gives every interval of the weekly hours as set (10.3 getOrgHours; IN-2)', async (instance) => {
      const week: OrgOpeningInterval[] = [
        { day: 'sat', opens: '10:00', closes: '16:00' },
        { day: 'mon', opens: '09:00', closes: '17:00' },
        { day: 'tue', opens: '09:00', closes: '12:00' },
        { day: 'tue', opens: '13:00', closes: '20:30' },
        { day: 'fri', opens: '08:00', closes: '24:00' },
      ];
      await instance.driver.setNow(FRIDAY_MORNING);
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, week));
      expect(sortedIntervals((await orgHours(instance, ORG_A)).weekly)).toEqual(sortedIntervals(week));
    });

    test('an organization with no hours is never open (10.3 getOrgHours)', async (instance) => {
      await instance.driver.setNow(FRIDAY_MORNING);
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO));
      expect(await orgHours(instance, ORG_A)).toMatchObject({ weekly: [], open_now: false, closures: [] });
    });

    test('a closure overrides the weekly hours: closed all day (IN-2; 10.3 getOrgHours)', async (instance) => {
      const training: OrgClosure = { startDate: '2026-12-04', endDate: '2026-12-04', note: 'Staff training' };
      await instance.driver.setNow(FRIDAY_MORNING);
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, [FRIDAY_NINE_TO_FIVE], [training]));
      const hours = await orgHours(instance, ORG_A);
      expect(hours.open_now).toBe(false);
      expect(hours.closures).toEqual([{ start_date: '2026-12-04', end_date: '2026-12-04', note: 'Staff training' }]);
    });

    test('a closure of several days closes each of them, from startDate to endDate, both included, and the weekly hours apply again the day after (IN-2; 10.3 getOrgHours)', async (instance) => {
      const longWeekend: OrgClosure = { startDate: '2026-12-05', endDate: '2026-12-07', note: 'Long weekend' };
      const nineToFive = (['fri', 'sat', 'sun', 'mon', 'tue'] as const).map(
        (day): OrgOpeningInterval => ({ day, opens: '09:00', closes: '17:00' }),
      );
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, nineToFive, [longWeekend]));
      // 10:00 in Toronto each day from Friday 4 to Tuesday 8 December: open only before and after the closure.
      const openAt = async (date: string): Promise<boolean> => {
        await instance.driver.setNow(new Date(`${date}T15:00:00Z`));
        const hours = await orgHours(instance, ORG_A);
        expect(hours).toMatchObject({ today: date, now: '10:00' });
        return hours.open_now;
      };
      expect(await openAt('2026-12-04')).toBe(true);
      expect(await openAt('2026-12-05')).toBe(false);
      expect(await openAt('2026-12-06')).toBe(false);
      expect(await openAt('2026-12-07')).toBe(false);
      expect(await openAt('2026-12-08')).toBe(true);
    });

    test('a closure closes its whole local days, the 00:00 entry that continues the evening before included; that evening stays open to 24:00 (QUESTIONS.md Q153)', async (instance) => {
      const saturday: OrgClosure = { startDate: '2026-12-05', endDate: '2026-12-05', note: null };
      const fridayNight: OrgOpeningInterval[] = [
        { day: 'fri', opens: '18:00', closes: '24:00' },
        { day: 'sat', opens: '00:00', closes: '02:00' },
      ];
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, fridayNight, [saturday]));
      // Friday 23:30 in Toronto, already Saturday in UTC: Friday's own hours are open.
      await instance.driver.setNow(new Date('2026-12-05T04:30:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        today: '2026-12-04',
        today_weekday: 'fri',
        now: '23:30',
        open_now: true,
      });
      // Saturday 01:30: the 00:00 entry that continues Friday night is on the closed day.
      await instance.driver.setNow(new Date('2026-12-05T06:30:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        today: '2026-12-05',
        today_weekday: 'sat',
        now: '01:30',
        open_now: false,
      });
    });

    test('the day after a closure keeps all its hours, the 00:00 entry that continues the closed evening included (QUESTIONS.md Q153)', async (instance) => {
      const friday: OrgClosure = { startDate: '2026-12-04', endDate: '2026-12-04', note: null };
      const fridayNight: OrgOpeningInterval[] = [
        { day: 'fri', opens: '18:00', closes: '24:00' },
        { day: 'sat', opens: '00:00', closes: '02:00' },
      ];
      await instance.driver.setHours(ORG_A, hoursIn(TORONTO, fridayNight, [friday]));
      // Friday 23:30 in Toronto, already Saturday in UTC: the closed day.
      await instance.driver.setNow(new Date('2026-12-05T04:30:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        today: '2026-12-04',
        today_weekday: 'fri',
        now: '23:30',
        open_now: false,
      });
      // Saturday 01:30: the closure has ended, so Saturday's 00:00 entry is open.
      await instance.driver.setNow(new Date('2026-12-05T06:30:00Z'));
      expect(await orgHours(instance, ORG_A)).toMatchObject({
        today: '2026-12-05',
        today_weekday: 'sat',
        now: '01:30',
        open_now: true,
      });
    });

    test("closures that ended before the organization's today are left out, and the rest come nearest first (10.3 getOrgHours; QUESTIONS.md Q22)", async (instance) => {
      // Friday 22:30 in Toronto: a closure that ends on 4 December is still today's, though UTC is on the 5th.
      await instance.driver.setNow(FRIDAY_NIGHT);
      await instance.driver.setHours(
        ORG_A,
        hoursIn(
          TORONTO,
          [],
          [
            { startDate: '2026-12-24', endDate: '2026-12-26', note: 'Christmas' },
            { startDate: '2026-12-03', endDate: '2026-12-03', note: 'Ended yesterday' },
            { startDate: '2026-12-31', endDate: '2027-01-01', note: null },
            { startDate: '2026-12-02', endDate: '2026-12-04', note: 'Renovations' },
          ],
        ),
      );
      expect((await orgHours(instance, ORG_A)).closures).toEqual([
        { start_date: '2026-12-02', end_date: '2026-12-04', note: 'Renovations' },
        { start_date: '2026-12-24', end_date: '2026-12-26', note: 'Christmas' },
        { start_date: '2026-12-31', end_date: '2027-01-01', note: null },
      ]);
    });

    test("openingHours gives the time zone, weekly hours and the closures to come by the organization's today, in process (11.2 step 5; W1-SETUP; QUESTIONS.md Q22)", async (instance) => {
      // Friday 22:30 in Toronto: a closure that ends on 4 December is still to come, though UTC is on the 5th.
      await instance.driver.setNow(FRIDAY_NIGHT);
      await instance.driver.setHours(
        ORG_A,
        hoursIn(
          TORONTO,
          [FRIDAY_NINE_TO_FIVE],
          [
            { startDate: '2026-12-24', endDate: '2026-12-26', note: 'Christmas' },
            { startDate: '2026-11-11', endDate: '2026-11-11', note: 'Remembrance Day' },
            { startDate: '2026-12-04', endDate: '2026-12-04', note: 'Inventory' },
          ],
        ),
      );
      const hours = await instance.driver.inTransaction(ORG_A, (tx) => instance.subject.openingHours(tx));
      expect(hours.timeZone).toBe(TORONTO);
      expect(sortedIntervals(hours.weekly)).toEqual([FRIDAY_NINE_TO_FIVE]);
      expect(hours.closures).toEqual([
        { startDate: '2026-12-04', endDate: '2026-12-04', note: 'Inventory' },
        { startDate: '2026-12-24', endDate: '2026-12-26', note: 'Christmas' },
      ]);
    });

    // getServices and findService (10.3; IN-2; W1-APPT) --------------------------------------------

    test("getServices lists every service in the organization's order, with its price in minor units and how it is booked (10.3 getServices; IN-2; QUESTIONS.md Q22)", async (instance) => {
      const [haircut, consultation, wedding] = await instance.driver.addServices(ORG_A, [
        HAIRCUT,
        COLOUR_CONSULTATION,
        WEDDING_STYLING,
      ]);
      expect(haircut).toEqual({ ...HAIRCUT, id: haircut?.id });
      expect(new Set([haircut?.id, consultation?.id, wedding?.id]).size).toBe(3);
      expect(await services(instance, ORG_A)).toEqual({
        services: [
          {
            id: haircut?.id,
            name: 'Haircut',
            description: 'A wash, cut and style.',
            duration_minutes: 45,
            price: { amount_minor: 4000, currency: 'CAD' },
            price_note: null,
            booking: 'book',
          },
          {
            id: consultation?.id,
            name: 'Colour consultation',
            description: null,
            duration_minutes: null,
            price: null,
            price_note: 'free',
            booking: 'request',
          },
          {
            id: wedding?.id,
            name: 'Wedding styling',
            description: 'Hair for the wedding party, at the venue.',
            duration_minutes: 180,
            price: null,
            price_note: 'from $300',
            booking: 'none',
          },
        ],
      });
    });

    test('getServices is empty when the organization offers none (10.3 getServices)', async (instance) => {
      expect(await services(instance, ORG_A)).toEqual({ services: [] });
    });

    test("findService finds a service by its ID (W1-APPT; 10.3 findOpenings's service)", async (instance) => {
      const [haircut, consultation] = await instance.driver.addServices(ORG_A, [HAIRCUT, COLOUR_CONSULTATION]);
      expect(await findService(instance, ORG_A, haircut?.id ?? '')).toEqual(haircut);
      expect(await findService(instance, ORG_A, consultation?.id ?? '')).toEqual(consultation);
    });

    test("findService finds a service by its name, ignoring case and surrounding spaces (W1-APPT; 10.3 findOpenings's service)", async (instance) => {
      const [, consultation] = await instance.driver.addServices(ORG_A, [HAIRCUT, COLOUR_CONSULTATION]);
      expect(await findService(instance, ORG_A, '  colour CONSULTATION ')).toEqual(consultation);
    });

    test('findService answers null for an unknown service and for a name two services share (W1-APPT)', async (instance) => {
      await instance.driver.addServices(ORG_A, [
        HAIRCUT,
        { ...COLOUR_CONSULTATION, name: 'Consultation' },
        { ...WEDDING_STYLING, name: 'consultation' },
      ]);
      expect(await findService(instance, ORG_A, 'Massage')).toBeNull();
      expect(await findService(instance, ORG_A, 'svc_missing')).toBeNull();
      expect(await findService(instance, ORG_A, 'Consultation')).toBeNull();
    });

    // searchKnowledge (7.6; 10.3) ---------------------------------------------------------------------

    test('searchKnowledge returns the matches best first, with their kind and document (7.6 "Search"; 10.3 searchKnowledge)', async (instance) => {
      await instance.driver.seedSearch(ORG_A, PARKING_QUESTION, [PARKING_DOCUMENT, PARKING_FAQ, PARKING_SERVICE]);
      expect(await search(instance, ORG_A, PARKING_QUESTION)).toEqual({
        passages: [PARKING_DOCUMENT, PARKING_FAQ, PARKING_SERVICE],
      });
    });

    test('searchKnowledge returns no passages when nothing matches (10.3 searchKnowledge)', async (instance) => {
      expect(await search(instance, ORG_A, PARKING_QUESTION)).toEqual({ passages: [] });
    });

    test('over the cap, searchKnowledge keeps whole passages best first while they fit, then the first that doesn\'t fit cut after its last whole word that fits, and nothing after it, not even a passage that would fit (7.6 "Search"; QUESTIONS.md Q151)', async (instance) => {
      const hundreds: ToolPassage[] = Array.from({ length: 4 }, (_, index) => ({
        text: textOfTokens(`Passage ${index + 1}.`, LONG_WORDS, 100),
        kind: 'document',
        document_id: `doc_${index + 1}`,
      }));
      // 100 tokens each by knowledgeTokens: three fit whole, and the fourth is cut to fit the 80 tokens left.
      for (const passage of hundreds) expect(knowledgeTokens(passage.text)).toBe(100);
      const oneWord: ToolPassage = { text: 'Yes.', kind: 'document', document_id: 'doc_5' };
      const seeded = [...hundreds, oneWord];
      await instance.driver.seedSearch(ORG_A, PARKING_QUESTION, seeded);
      const { passages } = await search(instance, ORG_A, PARKING_QUESTION);
      expect(passages).toHaveLength(4);
      expect(passages.slice(0, 3)).toEqual(seeded.slice(0, 3));
      const cut = itemAt(passages, 3, 'passage');
      expectCutAfterAWord(cut, itemAt(seeded, 3, 'seeded passage'), 300);
      // The one-word passage would fit in what the cut leaves, so only "nothing after it" leaves it out.
      expect(300 + knowledgeTokens(cut.text) + knowledgeTokens(oneWord.text)).toBeLessThanOrEqual(
        SEARCH_KNOWLEDGE_MAX_TOKENS,
      );
    });

    test('over the cap, each passage counts its own knowledgeTokens, as the output schema sums them: a passage of short words comes back whole, and one of long words after it is cut after its last whole word that fits in what is left (7.6 "Search"; QUESTIONS.md Q22, Q151)', async (instance) => {
      // knowledgeTokens takes the larger of its two rules, so counted as one text the two passages come
      // to fewer tokens than counted one by one: a service that counts the joined result keeps too much.
      const shortWords: ToolPassage = { text: repeated(SHORT_WORDS, 12), kind: 'faq', document_id: null };
      const long: ToolPassage = {
        text: textOfTokens('Parking.', LONG_WORDS, SEARCH_KNOWLEDGE_MAX_TOKENS),
        kind: 'document',
        document_id: 'doc_1',
      };
      await instance.driver.seedSearch(ORG_A, PARKING_QUESTION, [shortWords, long]);
      const { passages } = await search(instance, ORG_A, PARKING_QUESTION);
      expect(passages).toHaveLength(2);
      expect(passages[0]).toEqual(shortWords);
      expectCutAfterAWord(itemAt(passages, 1, 'passage'), long, knowledgeTokens(shortWords.text));
    });

    test('passages that fit SEARCH_KNOWLEDGE_MAX_TOKENS together come back whole, counted as knowledgeTokens counts: by words and by code points, not UTF-16 units (7.6 "Search"; 10.3 searchKnowledge)', async (instance) => {
      // Short words count by their words, and the cars by their code points: two UTF-16 units each.
      const shortWords: ToolPassage = { text: repeated(SHORT_WORDS, 12), kind: 'faq', document_id: null };
      const cars: ToolPassage = { text: `Parking: ${CAR.repeat(800)}`, kind: 'document', document_id: 'doc_1' };
      expect(knowledgeTokens(shortWords.text) + knowledgeTokens(cars.text)).toBeLessThanOrEqual(
        SEARCH_KNOWLEDGE_MAX_TOKENS,
      );
      await instance.driver.seedSearch(ORG_A, PARKING_QUESTION, [shortWords, cars]);
      expect(await search(instance, ORG_A, PARKING_QUESTION)).toEqual({ passages: [shortWords, cars] });
    });

    test('a best match longer than the cap is cut after its last whole word that fits, never dropped (7.6: "The result is trimmed to 380 tokens"; QUESTIONS.md Q151)', async (instance) => {
      const long: ToolPassage = {
        text: textOfTokens('Parking.', LONG_WORDS, 3 * SEARCH_KNOWLEDGE_MAX_TOKENS),
        kind: 'faq',
        document_id: null,
      };
      await instance.driver.seedSearch(ORG_A, PARKING_QUESTION, [long]);
      expectCutAfterAWord(only((await search(instance, ORG_A, PARKING_QUESTION)).passages, 'passage'), long, 0);
    });

    test('a best match of short words, over the cap by its words though not by its characters, is cut after its last whole word that fits by knowledgeTokens (7.6 "Search"; QUESTIONS.md Q22, Q151)', async (instance) => {
      const long: ToolPassage = { text: repeated(SHORT_WORDS, 30), kind: 'document', document_id: 'doc_1' };
      expect(Math.ceil(Array.from(long.text).length / 4)).toBeLessThanOrEqual(SEARCH_KNOWLEDGE_MAX_TOKENS);
      expect(knowledgeTokens(long.text)).toBeGreaterThan(SEARCH_KNOWLEDGE_MAX_TOKENS);
      await instance.driver.seedSearch(ORG_A, PARKING_QUESTION, [long]);
      expectCutAfterAWord(only((await search(instance, ORG_A, PARKING_QUESTION)).passages, 'passage'), long, 0);
    });

    test(
      'searchKnowledge refuses with unavailable when neither the index nor Postgres answers in time (7.6 "Failover"; 10.3 searchKnowledge)',
      async (instance) => {
        const { driver } = instance;
        const failNextSearch = driverMethod(driver, 'failNextSearch');
        await driver.seedSearch(ORG_A, PARKING_QUESTION, [PARKING_FAQ]);
        await failNextSearch(ORG_A);
        expect((await refusal(search(instance, ORG_A, PARKING_QUESTION))).code).toBe('unavailable');
        expect(await search(instance, ORG_A, PARKING_QUESTION)).toEqual({ passages: [PARKING_FAQ] });
      },
      'search-failure',
    );

    // noteUnansweredQuestion and warm (10.3; 7.6) -----------------------------------------------------

    test('findPassages gives a text chat the same matches, best first, with a title and the budget asked for (21.1)', async (instance) => {
      await instance.driver.seedSearch(ORG_A, PARKING_QUESTION, [PARKING_DOCUMENT, PARKING_FAQ, PARKING_SERVICE]);
      const find = (orgId: string, maxTokens: number) =>
        instance.driver.inTransaction(orgId, (tx) =>
          instance.subject.findPassages(tx, { query: PARKING_QUESTION, keywordOnly: false, maxTokens }),
        );
      const found = await find(ORG_A, 1_000);
      expect(found.map(({ kind, documentId, text }) => ({ kind, document_id: documentId, text }))).toEqual(
        [PARKING_DOCUMENT, PARKING_FAQ, PARKING_SERVICE].map(({ kind, document_id, text }) => ({
          kind,
          document_id,
          text,
        })),
      );
      expect(new Set(found.map((passage) => passage.chunkId)).size).toBe(3);
      const first = await find(ORG_A, knowledgeTokens(PARKING_DOCUMENT.text));
      expect(first.map((passage) => passage.text)).toEqual([PARKING_DOCUMENT.text]);
      expect(await find(ORG_B, 1_000)).toEqual([]);
    });

    test('noteUnansweredQuestion keeps each question with the call it was asked on (10.3 noteUnansweredQuestion)', async (instance) => {
      expect(await note(instance, callIn(ORG_A, 'call_a1'), 'Do you sell gift cards?')).toEqual({ ok: true });
      expect(await note(instance, callIn(ORG_A, 'call_a2'), 'Can I bring my dog?')).toEqual({ ok: true });
      const noted = await instance.driver.unansweredQuestions(ORG_A);
      expect(noted.map(({ question, callId }) => ({ question, callId }))).toEqual([
        { question: 'Do you sell gift cards?', callId: 'call_a1' },
        { question: 'Can I bring my dog?', callId: 'call_a2' },
      ]);
    });

    test(
      'warm asks the index to warm the space of an organization with documents (7.6 "Cold spaces")',
      async ({ driver, subject }) => {
        const warmedOrgs = driverMethod(driver, 'warmedOrgs');
        await driverMethod(driver, 'setIndexCanWarm')(true);
        await driver.seedSearch(ORG_A, PARKING_QUESTION, [PARKING_DOCUMENT]);
        await driver.inTransaction(ORG_A, (tx) => subject.warm(tx));
        expect(await warmedOrgs()).toEqual([ORG_A]);
      },
      'warm',
    );

    test(
      'warm does nothing for an organization without documents, even one with FAQs and services (7.6 "Cold spaces"; QUESTIONS.md Q152)',
      async ({ driver, subject }) => {
        const warmedOrgs = driverMethod(driver, 'warmedOrgs');
        await driverMethod(driver, 'setIndexCanWarm')(true);
        // Another organization's document doesn't count either.
        await driver.seedSearch(ORG_A, PARKING_QUESTION, [PARKING_DOCUMENT]);
        await driver.addServices(ORG_B, [HAIRCUT]);
        await driver.seedSearch(ORG_B, PARKING_QUESTION, [PARKING_FAQ, PARKING_SERVICE]);
        expect(await driver.inTransaction(ORG_B, (tx) => subject.warm(tx))).toBeUndefined();
        expect(await warmedOrgs()).toEqual([]);
      },
      'warm',
    );

    test(
      'warm does nothing when the active index can\'t warm (SearchIndex.can.warm; 7.6 "Cold spaces")',
      async ({ driver, subject }) => {
        const warmedOrgs = driverMethod(driver, 'warmedOrgs');
        await driverMethod(driver, 'setIndexCanWarm')(false);
        await driver.seedSearch(ORG_A, PARKING_QUESTION, [PARKING_DOCUMENT]);
        expect(await driver.inTransaction(ORG_A, (tx) => subject.warm(tx))).toBeUndefined();
        expect(await warmedOrgs()).toEqual([]);
      },
      'warm',
    );

    test(
      'a failed warm-up is swallowed: warm never throws (7.6 "Cold spaces")',
      async ({ driver, subject }) => {
        const failNextWarm = driverMethod(driver, 'failNextWarm');
        await driver.seedSearch(ORG_A, PARKING_QUESTION, [PARKING_DOCUMENT]);
        await failNextWarm();
        expect(await driver.inTransaction(ORG_A, (tx) => subject.warm(tx))).toBeUndefined();
      },
      'warm-failure',
    );

    // Tenant isolation ------------------------------------------------------------------------------

    test('one organization can\'t read another\'s hours, services, knowledge or questions (12; AGENTS.md "Tenant isolation")', async (instance) => {
      const { driver, subject } = instance;
      const christmas: OrgClosure = { startDate: '2026-12-24', endDate: '2026-12-26', note: 'Christmas' };
      await driver.setNow(FRIDAY_MORNING);
      await driver.setHours(ORG_A, hoursIn(TORONTO, [FRIDAY_NINE_TO_FIVE], [christmas]));
      await driver.setHours(ORG_B, hoursIn(TOKYO));
      const [haircut] = await driver.addServices(ORG_A, [HAIRCUT]);
      await driver.seedSearch(ORG_A, PARKING_QUESTION, [PARKING_DOCUMENT]);
      await note(instance, callIn(ORG_A, 'call_a1'), 'Do you sell gift cards?');
      await note(instance, callIn(ORG_B, 'call_b1'), 'Can I pay by cheque?');

      expect(await orgHours(instance, ORG_B)).toMatchObject({
        time_zone: TOKYO,
        weekly: [],
        open_now: false,
        closures: [],
      });
      expect(await driver.inTransaction(ORG_B, (tx) => subject.openingHours(tx))).toEqual({
        timeZone: TOKYO,
        weekly: [],
        closures: [],
      });
      expect(await services(instance, ORG_B)).toEqual({ services: [] });
      expect(await findService(instance, ORG_B, haircut?.id ?? '')).toBeNull();
      expect(await findService(instance, ORG_B, 'Haircut')).toBeNull();
      expect(await search(instance, ORG_B, PARKING_QUESTION)).toEqual({ passages: [] });
      const questionsOf = async (orgId: OrgId): Promise<string[]> =>
        (await driver.unansweredQuestions(orgId)).map((noted) => noted.question);
      expect(await questionsOf(ORG_A)).toEqual(['Do you sell gift cards?']);
      expect(await questionsOf(ORG_B)).toEqual(['Can I pay by cheque?']);

      expect(await findService(instance, ORG_A, haircut?.id ?? '')).toEqual(haircut);
      expect(await search(instance, ORG_A, PARKING_QUESTION)).toEqual({ passages: [PARKING_DOCUMENT] });
      expect((await orgHours(instance, ORG_A)).open_now).toBe(true);
    });
  });
}

/** One instant on a day the clocks change, and whether an organization with these hours is open then. */
export interface ClockChangeOpeningCase {
  what: string;
  hours: OrgOpeningHours;
  /** ISO 8601, in UTC. */
  at: string;
  open: boolean;
}

/**
 * Opening hours on the two days a year the clocks change (OrgOpeningInterval; QUESTIONS.md Q153),
 * shared by knowledgeServiceContract (getOrgHours' `open_now`) and mayCallContract (step 5), so the
 * two always agree. The organization is in Sydney because its clocks change at 16:00 UTC on a
 * Saturday, which is midday in Toronto and inside a callee's calling hours there, so mayCall's
 * answer shows the opening hours alone. In 2026 Sydney's clocks go back on 5 April, from 03:00 to
 * 02:00, and forward on 4 October, from 02:00 to 03:00. Each interval is a Sunday's, and each
 * instant is one where comparing wall-clock times would give the other answer.
 */
export const CLOCK_CHANGE_OPENING_CASES: readonly ClockChangeOpeningCase[] = [
  {
    what: 'clocks go back: an interval that ends at a repeated time (02:30) closes at its first pass, so the first 02:15 is open',
    hours: sydneySunday('00:00', '02:30'),
    at: '2026-04-04T15:15:00Z',
    open: true,
  },
  {
    what: 'clocks go back: an interval that ends at a repeated time (02:30) stays closed in the second pass, at the second 02:15',
    hours: sydneySunday('00:00', '02:30'),
    at: '2026-04-04T16:15:00Z',
    open: false,
  },
  {
    what: 'clocks go back: an interval that starts at a repeated time (02:30) is not yet open at the first 02:15',
    hours: sydneySunday('02:30', '05:00'),
    at: '2026-04-04T15:15:00Z',
    open: false,
  },
  {
    what: 'clocks go back: an interval that starts at a repeated time (02:30) opens at its first pass and stays open through the second 02:15',
    hours: sydneySunday('02:30', '05:00'),
    at: '2026-04-04T16:15:00Z',
    open: true,
  },
  {
    what: 'clocks go forward: an interval that ends at a skipped time (02:30) closes an hour later on the clock, so 03:15 is open',
    hours: sydneySunday('00:00', '02:30'),
    at: '2026-10-03T16:15:00Z',
    open: true,
  },
  {
    what: 'clocks go forward: an interval that ends at a skipped time (02:30) is closed from 03:30',
    hours: sydneySunday('00:00', '02:30'),
    at: '2026-10-03T16:30:00Z',
    open: false,
  },
  {
    what: 'clocks go forward: an interval that starts at a skipped time (02:30) is not yet open at 03:15',
    hours: sydneySunday('02:30', '05:00'),
    at: '2026-10-03T16:15:00Z',
    open: false,
  },
  {
    what: 'clocks go forward: an interval that starts at a skipped time (02:30) opens at 03:30',
    hours: sydneySunday('02:30', '05:00'),
    at: '2026-10-03T16:30:00Z',
    open: true,
  },
];

function sydneySunday(opens: string, closes: string): OrgOpeningHours {
  return { timeZone: 'Australia/Sydney', weekly: [{ day: 'sun', opens, closes }], closures: [] };
}

function hoursIn(timeZone: TimeZone, weekly: OrgOpeningInterval[] = [], closures: OrgClosure[] = []): OrgOpeningHours {
  return { timeZone, weekly, closures };
}

/** An inbound call in the organization, for the tools that read its facts. */
function callIn(orgId: OrgId, callId: CallId = `call_${orgId}`): CallContext {
  return {
    orgId,
    agentId: 'agt_1',
    callId,
    direction: 'inbound',
    taskId: null,
    phone: '+15145550101',
    keypad: true,
  };
}

async function orgHours(instance: Instance, orgId: OrgId): Promise<GetOrgHoursOutput> {
  const ctx = callIn(orgId);
  await instance.driver.startCall?.(ctx);
  const output = await instance.driver.inTransaction(orgId, (tx) => instance.subject.getOrgHours(tx, ctx, {}));
  return GetOrgHoursOutputSchema.parse(output);
}

async function services(instance: Instance, orgId: OrgId): Promise<GetServicesOutput> {
  const ctx = callIn(orgId);
  await instance.driver.startCall?.(ctx);
  const output = await instance.driver.inTransaction(orgId, (tx) => instance.subject.getServices(tx, ctx, {}));
  return GetServicesOutputSchema.parse(output);
}

/** searchKnowledge, with the output checked with the tool's schema: at most the cap by knowledgeTokens (10.3). */
async function search(instance: Instance, orgId: OrgId, query: string): Promise<SearchKnowledgeOutput> {
  const ctx = callIn(orgId);
  await instance.driver.startCall?.(ctx);
  const output = await instance.driver.inTransaction(orgId, (tx) =>
    instance.subject.searchKnowledge(tx, ctx, { query }),
  );
  return SearchKnowledgeOutputSchema.parse(output);
}

async function note(instance: Instance, ctx: CallContext, question: string): Promise<{ ok: true }> {
  await instance.driver.startCall?.(ctx);
  const output = await instance.driver.inTransaction(ctx.orgId, (tx) =>
    instance.subject.noteUnansweredQuestion(tx, ctx, { question }),
  );
  return ToolOkOutputSchema.parse(output);
}

async function findService(instance: Instance, orgId: OrgId, ref: string): Promise<OfferedService | null> {
  return instance.driver.inTransaction(orgId, (tx) => instance.subject.findService(tx, ref));
}

/** Intervals in one order, Monday first, then by opening time, to compare sets of intervals. */
function sortedIntervals(intervals: readonly OrgOpeningInterval[]): OrgOpeningInterval[] {
  const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  return intervals
    .map((interval) => ({ day: interval.day, opens: interval.opens, closes: interval.closes }))
    .sort((a, b) => days.indexOf(a.day) - days.indexOf(b.day) || (a.opens < b.opens ? -1 : a.opens > b.opens ? 1 : 0));
}

/** A text of at least `tokens` tokens by knowledgeTokens: a label, then `sentence` again and again. */
function textOfTokens(label: string, sentence: string, tokens: number): string {
  let text = label;
  while (knowledgeTokens(text) < tokens) text = `${text} ${sentence}`;
  return text;
}

/** `sentence` `times` times, one space between. */
function repeated(sentence: string, times: number): string {
  return Array.from({ length: times }, () => sentence).join(' ');
}

/**
 * A passage cut from `source` after its last whole word that fits (7.6; QUESTIONS.md Q151), when the
 * passages before it hold `used` tokens (0 for the best match): same kind and document, and a start of
 * its text, with no marker, that is not empty, ends after a whole word, and fits in what `used` leaves
 * of SEARCH_KNOWLEDGE_MAX_TOKENS by knowledgeTokens, but wouldn't with the source's next word.
 */
function expectCutAfterAWord(passage: ToolPassage, source: ToolPassage, used: number): void {
  expect(passage.kind).toBe(source.kind);
  expect(passage.document_id).toBe(source.document_id);
  expect(passage.text.length).toBeGreaterThan(0);
  expect(source.text.startsWith(passage.text)).toBe(true);
  const rest = source.text.slice(passage.text.length);
  expect(rest).toMatch(/^\s/);
  expect(used + knowledgeTokens(passage.text)).toBeLessThanOrEqual(SEARCH_KNOWLEDGE_MAX_TOKENS);
  // The last whole word that fits: with the next one, the passage would pass the cap.
  const nextWord = rest.match(/^\s*\S+/)?.[0] ?? '';
  expect(used + knowledgeTokens(passage.text + nextWord)).toBeGreaterThan(SEARCH_KNOWLEDGE_MAX_TOKENS);
}

/** The DomainError a refused call throws; any other outcome fails the test (README rule 6). */
async function refusal(work: Promise<unknown>): Promise<DomainError> {
  try {
    await work;
  } catch (error) {
    if (isDomainError(error)) return error;
    throw error;
  }
  throw new Error('expected a refusal (a DomainError), but the call succeeded');
}

/** The one item of a list, failing the test when there isn't exactly one. */
function only<T>(items: readonly T[], what: string): T {
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) throw new Error(`expected one ${what}`);
  return item;
}

/** The item of a list at `index`, failing the test when there is none. */
function itemAt<T>(items: readonly T[], index: number, what: string): T {
  const item = items[index];
  if (item === undefined) throw new Error(`expected a ${what} at index ${index}`);
  return item;
}
