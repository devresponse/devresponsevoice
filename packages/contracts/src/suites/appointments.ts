// The AppointmentService and CallerVerification contracts (W1-APPT; 10.3, IN-3, IN-5, OUT-6, 11.3;
// QUESTIONS.md Q21, Q22). W1-APPT's services pass them, and so do FakeAppointmentService and
// FakeCallerVerification.
//
// The suites use only the interfaces and their drivers. A driver seeds what the interfaces can't
// create (an organization's time zone, services, staff, openings, contacts, appointments, an outbound
// call's task, what a call has verified), sets the subject's clock, and reads back what the interfaces
// can't show. Every call runs in a transaction the driver opens as the organization
// (TransactionDriver), and every answer of a tool-backed method is parsed with its tool's output schema
// (10.3), so a test fails on an answer the model couldn't read. `options.create()` returns a fresh
// subject and its driver for every test; nothing a test seeds is seen by another. One test books a
// slot from two calls at the same time: the driver never queues their transactions
// (TransactionDriver), which the test checks first (expectConcurrentTransactions), so it tests the
// service's own lock or constraint (Q137).
//
// The suites name no optional features (README "Optional features"): every driver method is one any
// implementation can give, through the interfaces it is built with or its own tables, so every test
// runs. `startCall` is an optional hook that skips no assertion.
//
// Every test starts on Monday 7 December 2026 at 09:00 in Toronto, unless it says otherwise, and its
// inbound calls are on an engine that reports key presses (`CallContext.keypad`), unless it says
// otherwise. Phone numbers are fictional (555-0100 to 555-0199).

import { describe, expect, it } from '@devresponse/voice-testing';
import type {
  AppointmentId,
  CallContext,
  CallId,
  CallTaskId,
  ContactId,
  E164,
  LocalDate,
  LocalTime,
  OrgId,
  ServiceId,
  StaffId,
  TimeZone,
} from '../common.ts';
import { CALLER_VERIFICATION, FIND_OPENINGS_MAX_SLOTS } from '../constants.ts';
import type {
  AppointmentChangeRequest,
  AppointmentRecord,
  AppointmentService,
  AppointmentStatus,
  CallerVerification,
  CallVerificationState,
} from '../domains/appointments.ts';
import type { AllowanceUseRefusal } from '../domains/billing-limits.ts';
import { type DomainErrorCode, isDomainError } from '../domains/errors.ts';
import {
  type BookAppointmentInput,
  type BookAppointmentOutput,
  BookAppointmentOutputSchema,
  type ChangeAppointmentInput,
  type ChangeAppointmentOutput,
  ChangeAppointmentOutputSchema,
  type FindMyAppointmentInput,
  type FindMyAppointmentOutput,
  FindMyAppointmentOutputSchema,
  type FindOpeningsInput,
  type FindOpeningsOutput,
  FindOpeningsOutputSchema,
  type ServiceBooking,
  type ToolAppointment,
  type ToolSlot,
  type VerifyCallerInput,
  type VerifyCallerMethod,
  type VerifyCallerOutput,
  VerifyCallerOutputSchema,
} from '../tools.ts';
import {
  type CreateInstance,
  expectConcurrentTransactions,
  type SuiteInstance,
  type TransactionDriver,
} from './instance.ts';

type Awaitable<T> = T | Promise<T>;

// Seeds and drivers ------------------------------------------------------------------------------

/**
 * Open slots of one service on one day (8 `availability_rules`; 10.3 findOpenings), as wall-clock
 * times in the organization's time zone (QUESTIONS.md Q22), as availability rules would give them: on
 * the night the clocks change, some are slots the subject must never offer (ToolSlotSchema).
 */
export interface AppointmentSuiteOpenings {
  service: ServiceId;
  /** Who the slots are with; null when it doesn't matter. */
  staff: StaffId | null;
  /** The day, in the organization's time zone. */
  date: LocalDate;
  /** Each slot's start and end that day; `end` is after `start`. */
  slots: ReadonlyArray<{ start: LocalTime; end: LocalTime }>;
}

/** A contact, as both drivers seed one (8 `contacts`: unique per organization and number; IN-5). */
export interface AppointmentSuiteContact {
  /** Its number on file: verifyCaller's texted code goes there (Q21). */
  phone: E164;
  name: string;
  /** Its keypad PIN, digits 0–9; null when none is on file. The appointments suite leaves it out. */
  pin?: string | null;
}

/** An appointment the organization already has (8 `appointments`; 10.4 Appointments). */
export interface AppointmentSuiteAppointment {
  /** Its owner (IN-5). */
  contact: ContactId;
  service: ServiceId;
  /** Who it is with; null when it doesn't matter. */
  staff: StaffId | null;
  /** The name it is under. */
  name: string;
  /** The day and its start and end, wall-clock in the organization's time zone (Q22). */
  date: LocalDate;
  start: LocalTime;
  end: LocalTime;
  status: AppointmentStatus;
}

/** A code the subject texted (10.3 verifyCaller `text_code`; Carrier.sendText). */
export interface CallerVerificationSuiteText {
  /** The number it went to: the verified contact's number on file (Q21). */
  to: E164;
  /** The code, as the caller would read it back. */
  code: string;
}

/**
 * What appointmentServiceContract needs beyond AppointmentService, bound to the subject (README
 * "Contract suites"). Its methods seed what the interface can't create, set what it reads (the clock,
 * CallerVerification's state, a service's booking) and read back what it can't show; `startCall` is an
 * optional hook. Commands may return a promise, which the suite awaits.
 */
export interface AppointmentServiceDriver extends TransactionDriver {
  /** Sets the subject's clock to `at`. Each test sets it first, then only moves it forward. */
  setNow(at: Date): unknown;
  /** The organization's time zone (8 `orgs.timezone`; Q22). Each test sets it before seeding anything there. */
  setTimeZone(orgId: OrgId, timeZone: TimeZone): unknown;
  /**
   * A service, as KnowledgeService.findService finds it, with how it can be booked by phone (10.3
   * getServices `booking`). Resolves to its ID.
   */
  seedService(orgId: OrgId, seed: { name: string; booking: ServiceBooking }): Awaitable<ServiceId>;
  /** A staff member, whom findOpenings' `staff` names (10.3). Resolves to their ID. */
  seedStaff(orgId: OrgId, seed: { name: string }): Awaitable<StaffId>;
  /**
   * Makes these slots open, besides those seeded before (8 `availability_rules`), the night the clocks
   * change included: the subject offers only those ToolSlotSchema allows.
   */
  seedOpenings(orgId: OrgId, seed: AppointmentSuiteOpenings): unknown;
  /** A contact (8 `contacts`). Resolves to its ID. */
  seedContact(orgId: OrgId, seed: AppointmentSuiteContact): Awaitable<ContactId>;
  /** An appointment the organization already has; the suite never puts one at an opening's time. Resolves to its ID. */
  seedAppointment(orgId: OrgId, seed: AppointmentSuiteAppointment): Awaitable<AppointmentId>;
  /**
   * The task an outbound call runs for (TaskService.get; OUT-6): a reminder, confirmation or
   * reschedule of `subject`, an appointment of `contact`. Resolves to its ID.
   */
  seedOutboundTask(orgId: OrgId, seed: { contact: ContactId; subject: AppointmentId }): Awaitable<CallTaskId>;
  /**
   * Makes CallerVerification.state, as the subject reads it, report `contact` verified on the call by
   * `method`, as a successful verifyCaller would (IN-5, OUT-6; Q21).
   */
  verifyOnCall(orgId: OrgId, callId: CallId, contact: ContactId, method: VerifyCallerMethod): unknown;
  /** Changes how a service can be booked by phone, as the organization does (10.4 `/v1/services`). */
  setServiceBooking(orgId: OrgId, service: ServiceId, booking: ServiceBooking): unknown;
  /**
   * The contact as stored (8 `contacts`), or null: through the ContactService the subject was built
   * with, or the table.
   */
  contact(orgId: OrgId, id: ContactId): Awaitable<{ phone: E164; name: string | null } | null>;
  /**
   * Optional hook: called once before the suite first uses a call, with the call's organization,
   * direction, number, task and, inbound, whether its engine reports key presses. A harness over a
   * database writes the `calls` row the subject reads.
   */
  startCall?(ctx: CallContext): unknown;
}

/** How appointmentServiceContract reaches the service under test (README "Contract suites"). */
export interface AppointmentServiceContractOptions {
  /** A fresh service with no data, and its driver, for every test; `dispose` runs after the test. */
  create: CreateInstance<AppointmentService, AppointmentServiceDriver>;
}

/**
 * What callerVerificationContract needs beyond CallerVerification, bound to the subject (README
 * "Contract suites"). Its methods seed what the interface can't create and read back what it can't
 * show: the texts it sent, the proof confirm_subject kept. `startCall` is an optional hook, as in
 * AppointmentServiceDriver. Whether a call's engine reports key presses is the context's `keypad`.
 */
export interface CallerVerificationDriver extends TransactionDriver {
  /** Sets the subject's clock to `at`. Each test sets it first, then only moves it forward. */
  setNow(at: Date): unknown;
  /** A contact with its number on file and its keypad PIN (8 `contacts`; IN-5). Resolves to its ID. */
  seedContact(orgId: OrgId, seed: AppointmentSuiteContact): Awaitable<ContactId>;
  /**
   * Sets the contact's PIN as the staff do through the API, which also unlocks a locked PIN and clears
   * its count of wrong entries (CallerVerification "PIN lock"; QUESTIONS.md Q239).
   */
  setPin(orgId: OrgId, contact: ContactId, pin: string): unknown;
  /** Makes ConsentService.optedOut, as the subject reads it, answer true for the number (11.2; Q239). */
  optOut(orgId: OrgId, phone: E164): unknown;
  /**
   * Makes BillingLimits.checkUse, as the subject reads it, refuse a text segment for the organization
   * with `refusal`, or allow it again with null (9.3; QUESTIONS.md Q237).
   */
  refuseTexts(orgId: OrgId, refusal: AllowanceUseRefusal | null): unknown;
  /** An upcoming `booked` appointment owned by `contact`, under `name`; its service and time are the driver's. Resolves to its ID. */
  seedAppointment(orgId: OrgId, seed: { contact: ContactId; name: string }): Awaitable<AppointmentId>;
  /**
   * The task an outbound call runs for (TaskService.get; OUT-6): for `contact`, about `subject` (an
   * appointment of that contact) or about no appointment. Resolves to its ID.
   */
  seedOutboundTask(orgId: OrgId, seed: { contact: ContactId; subject: AppointmentId | null }): Awaitable<CallTaskId>;
  /** The codes the subject texted for the organization (Carrier.sendText), oldest first. */
  codesSent(orgId: OrgId): Awaitable<ReadonlyArray<CallerVerificationSuiteText>>;
  /**
   * The person's own words confirm_subject kept as the proof on the call (CallerVerification.verify;
   * OUT-6), as the subject stores them, or null when none were kept.
   */
  subjectProof(orgId: OrgId, callId: CallId): Awaitable<string | null>;
  /** Optional hook: as AppointmentServiceDriver.startCall. */
  startCall?(ctx: CallContext): unknown;
}

/** How callerVerificationContract reaches the verification under test (README "Contract suites"). */
export interface CallerVerificationContractOptions {
  /** A fresh verification with no data, and its driver, for every test; `dispose` runs after the test. */
  create: CreateInstance<CallerVerification, CallerVerificationDriver>;
  /**
   * The `attemptsPerCall` the subject was created with (CallerVerificationOptions; QUESTIONS.md Q131: this
   * contract's limit, which the design doesn't set): at least 2.
   */
  attemptsPerCall: number;
}

// Fixtures -----------------------------------------------------------------------------------------

const ORG_A = 'org_appointments_contract_a';
const ORG_B = 'org_appointments_contract_b';
const AGENT = 'agt_appointments_contract';
const TORONTO = 'America/Toronto';
const TOKYO = 'Asia/Tokyo';

/** Monday 7 December 2026, 09:00 in Toronto (EST, UTC-5). */
const NOW = new Date('2026-12-07T14:00:00Z');
const MINUTE_MS = 60_000;
const YESTERDAY = '2026-12-06';
const TODAY = '2026-12-07';
const TUE = '2026-12-08';
const WED = '2026-12-09';
const THU = '2026-12-10';
const FRI = '2026-12-11';

const JANE_PHONE = '+15145550101';
const JOHN_PHONE = '+15145550102';
const PAT_PHONE = '+15145550103';
const NEW_PHONE = '+15145550109';
const JANE_PIN = '2468';
const JOHN_PIN = '1357';

/**
 * The days Toronto's clocks change in 2026 (Q22; 20.5 W1-APPT "time zone and DST tests"), both in the
 * night from Saturday to Sunday.
 */
const CLOCK_CHANGES = [
  {
    name: 'spring forward, on 8 March 2026',
    /** Friday 6 March, 10:00 EST. */
    now: new Date('2026-03-06T15:00:00Z'),
    dayBefore: '2026-03-07',
    day: '2026-03-08',
    /** 09:00 the day before (EST, UTC-5), then 09:00 and 14:00 on the day (EDT, UTC-4). */
    startsAt: ['2026-03-07T14:00:00.000Z', '2026-03-08T13:00:00.000Z', '2026-03-08T18:00:00.000Z'],
    /**
     * Openings that night, by staff member. At 02:00 the clocks read 03:00, so 02:00 to 02:59 never
     * happen: 01:30-02:00 ends and 02:30-03:00 starts at a time that doesn't exist, and 01:30-03:30
     * spans the change (it lasts an hour, not two).
     */
    night: {
      alex: [
        ['00:30', '01:00'],
        ['01:00', '01:30'],
        ['01:30', '02:00'],
        ['03:00', '03:30'],
      ],
      sam: [
        ['02:30', '03:00'],
        ['03:30', '04:00'],
      ],
      anyone: [
        ['01:30', '03:30'],
        ['04:00', '04:30'],
      ],
    },
    /** The slots findOpenings offers that night, and when each starts: EST before the change, EDT after. */
    offered: [
      ['00:30-01:00 Alex Martin', '2026-03-08T05:30:00.000Z'],
      ['01:00-01:30 Alex Martin', '2026-03-08T06:00:00.000Z'],
      ['03:00-03:30 Alex Martin', '2026-03-08T07:00:00.000Z'],
      ['03:30-04:00 Sam Lee', '2026-03-08T07:30:00.000Z'],
      ['04:00-04:30 anyone', '2026-03-08T08:00:00.000Z'],
    ],
  },
  {
    name: 'fall back, on 1 November 2026',
    /** Friday 30 October, 10:00 EDT. */
    now: new Date('2026-10-30T14:00:00Z'),
    dayBefore: '2026-10-31',
    day: '2026-11-01',
    /** 09:00 the day before (EDT, UTC-4), then 09:00 and 14:00 on the day (EST, UTC-5). */
    startsAt: ['2026-10-31T13:00:00.000Z', '2026-11-01T14:00:00.000Z', '2026-11-01T19:00:00.000Z'],
    /**
     * Openings that night, by staff member. At 02:00 the clocks go back to 01:00, so 01:00 to 01:59
     * happen twice: 00:30-01:00 ends and 01:00-01:30 and 01:30-02:00 start at a time that repeats, and
     * 00:30-02:30 spans the change (it lasts three hours, not two).
     */
    night: {
      alex: [
        ['00:00', '00:30'],
        ['00:30', '01:00'],
        ['02:00', '02:30'],
      ],
      sam: [
        ['01:00', '01:30'],
        ['01:30', '02:00'],
        ['02:30', '03:00'],
      ],
      anyone: [
        ['00:30', '02:30'],
        ['03:00', '03:30'],
      ],
    },
    /** The slots findOpenings offers that night, and when each starts: EDT before the change, EST after. */
    offered: [
      ['00:00-00:30 Alex Martin', '2026-11-01T04:00:00.000Z'],
      ['02:00-02:30 Alex Martin', '2026-11-01T07:00:00.000Z'],
      ['02:30-03:00 Sam Lee', '2026-11-01T07:30:00.000Z'],
      ['03:00-03:30 anyone', '2026-11-01T08:00:00.000Z'],
    ],
  },
] as const;

/** One test: a fresh instance from `create`, opened into the test's case and disposed of after it. */
function register<S, D, C>(
  create: CreateInstance<S, D>,
  open: (instance: SuiteInstance<S, D>) => C,
): (title: string, body: (c: C) => Promise<void>) => void {
  return (title, body) => {
    it(title, async () => {
      const instance = await create();
      try {
        await body(open(instance));
      } finally {
        await instance.dispose?.();
      }
    });
  };
}

/** The DomainError code the work was refused with, or `answered` when it wasn't refused (README rule 6). */
async function refusal(work: Promise<unknown>): Promise<DomainErrorCode | 'answered'> {
  try {
    await work;
    return 'answered';
  } catch (error) {
    if (isDomainError(error)) return error.code;
    throw error;
  }
}

function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`expected an item at ${index}, but there are ${items.length}`);
  return item;
}

function last<T>(items: readonly T[]): T {
  return nth(items, items.length - 1);
}

/** A slot as the agent would say it. */
function said(slot: ToolSlot): string {
  return `${slot.date} ${slot.start_time}-${slot.end_time} ${slot.staff_name ?? 'anyone'}`;
}

/** An appointment as findMyAppointment lists it, without its ID: `hidden` where the service or time is masked. */
function shown(appointment: ToolAppointment): string {
  const { date, weekday, time, service, status, name_masked } = appointment;
  return `${date} ${weekday} ${time ?? 'hidden'} ${service ?? 'hidden'} ${status} ${name_masked}`;
}

/** Checks every call of a case runs as its organization, and starts each call once. */
class SuiteCalls {
  readonly #driver: { startCall?(ctx: CallContext): unknown };
  readonly #started = new Set<string>();

  constructor(driver: { startCall?(ctx: CallContext): unknown }) {
    this.#driver = driver;
  }

  /** An inbound call, in organization A on an engine that reports key presses unless `more` says otherwise. */
  async inbound(
    callId: CallId,
    phone: E164 | null,
    more: { orgId?: OrgId; keypad?: boolean } = {},
  ): Promise<CallContext> {
    const { orgId = ORG_A, keypad = true } = more;
    return this.#start({ orgId, agentId: AGENT, callId, direction: 'inbound', taskId: null, phone, keypad });
  }

  async outbound(callId: CallId, taskId: CallTaskId, phone: E164, orgId: OrgId = ORG_A): Promise<CallContext> {
    return this.#start({ orgId, agentId: AGENT, callId, direction: 'outbound', taskId, phone });
  }

  async #start(ctx: CallContext): Promise<CallContext> {
    const key = JSON.stringify([ctx.orgId, ctx.callId]);
    if (!this.#started.has(key)) {
      this.#started.add(key);
      await this.#driver.startCall?.(ctx);
    }
    return ctx;
  }
}

// AppointmentService ---------------------------------------------------------------------------------

/** What every appointment test starts from (`AppointmentCase.setup`). */
interface AppointmentWorld {
  /** Booked at once (`book`). */
  haircut: ServiceId;
  /** Booked as requests the organization confirms (`request`). */
  consultation: ServiceId;
  /** Not booked by phone (`none`). */
  styling: ServiceId;
  /** Another service booked at once, for slots of the wrong service. */
  trim: ServiceId;
  alex: StaffId;
  sam: StaffId;
  /** Jane Doe, on JANE_PHONE. */
  jane: ContactId;
  /** John Roe, on JOHN_PHONE. */
  john: ContactId;
}

class AppointmentCase extends SuiteCalls {
  readonly subject: AppointmentService;
  readonly driver: AppointmentServiceDriver;

  constructor(instance: SuiteInstance<AppointmentService, AppointmentServiceDriver>) {
    super(instance.driver);
    this.subject = instance.subject;
    this.driver = instance.driver;
  }

  /** Sets the clock and seeds organization A in Toronto. */
  async setup(options: { now?: Date } = {}): Promise<AppointmentWorld> {
    await this.driver.setNow(options.now ?? NOW);
    return this.seedWorld(ORG_A, TORONTO);
  }

  async seedWorld(orgId: OrgId, timeZone: TimeZone): Promise<AppointmentWorld> {
    const d = this.driver;
    await d.setTimeZone(orgId, timeZone);
    return {
      haircut: await d.seedService(orgId, { name: 'Haircut', booking: 'book' }),
      consultation: await d.seedService(orgId, { name: 'Colour consultation', booking: 'request' }),
      styling: await d.seedService(orgId, { name: 'Wedding styling', booking: 'none' }),
      trim: await d.seedService(orgId, { name: 'Beard trim', booking: 'book' }),
      alex: await d.seedStaff(orgId, { name: 'Alex Martin' }),
      sam: await d.seedStaff(orgId, { name: 'Sam Lee' }),
      jane: await d.seedContact(orgId, { phone: JANE_PHONE, name: 'Jane Doe' }),
      john: await d.seedContact(orgId, { phone: JOHN_PHONE, name: 'John Roe' }),
    };
  }

  /** The changes recorded for the organization to make on the appointment (AppointmentService.changeRequests). */
  async requests(appointment: AppointmentId, orgId: OrgId = ORG_A): Promise<AppointmentChangeRequest[]> {
    return this.driver.inTransaction(orgId, (tx) => this.subject.changeRequests(tx, appointment));
  }

  /** Opens slots of a service on a day: each `[start, end]`. */
  async open(
    service: ServiceId,
    staff: StaffId | null,
    date: LocalDate,
    slots: ReadonlyArray<readonly [LocalTime, LocalTime]>,
    orgId: OrgId = ORG_A,
  ): Promise<void> {
    await this.driver.seedOpenings(orgId, {
      service,
      staff,
      date,
      slots: slots.map(([start, end]) => ({ start, end })),
    });
  }

  /** Jane's appointment at a time of its own, `booked` unless said otherwise. */
  async janes(
    w: AppointmentWorld,
    date: LocalDate,
    start: LocalTime,
    end: LocalTime,
    more: Partial<AppointmentSuiteAppointment> = {},
  ): Promise<AppointmentId> {
    return this.driver.seedAppointment(ORG_A, {
      contact: w.jane,
      service: w.haircut,
      staff: w.alex,
      name: 'Jane Doe',
      date,
      start,
      end,
      status: 'booked',
      ...more,
    });
  }

  async findOpenings(ctx: CallContext, input: FindOpeningsInput): Promise<FindOpeningsOutput> {
    const output = await this.driver.inTransaction(ctx.orgId, (tx) => this.subject.findOpenings(tx, ctx, input));
    return FindOpeningsOutputSchema.parse(output);
  }

  /** The slots findOpenings lists for one service on one day. */
  async slotsOn(ctx: CallContext, service: ServiceId, date: LocalDate): Promise<ToolSlot[]> {
    return (await this.findOpenings(ctx, { service, date_from: date, date_to: date })).slots;
  }

  async book(ctx: CallContext, input: BookAppointmentInput): Promise<BookAppointmentOutput> {
    const output = await this.driver.inTransaction(ctx.orgId, (tx) => this.subject.bookAppointment(tx, ctx, input));
    return BookAppointmentOutputSchema.parse(output);
  }

  async findMine(ctx: CallContext, input: FindMyAppointmentInput): Promise<FindMyAppointmentOutput> {
    const output = await this.driver.inTransaction(ctx.orgId, (tx) => this.subject.findMyAppointment(tx, ctx, input));
    return FindMyAppointmentOutputSchema.parse(output);
  }

  async change(ctx: CallContext, input: ChangeAppointmentInput): Promise<ChangeAppointmentOutput> {
    const output = await this.driver.inTransaction(ctx.orgId, (tx) => this.subject.changeAppointment(tx, ctx, input));
    return ChangeAppointmentOutputSchema.parse(output);
  }

  async get(orgId: OrgId, id: AppointmentId): Promise<AppointmentRecord | null> {
    return this.driver.inTransaction(orgId, (tx) => this.subject.get(tx, id));
  }

  /** The appointment, which the test knows exists. */
  async stored(id: AppointmentId, orgId: OrgId = ORG_A): Promise<AppointmentRecord> {
    const record = await this.get(orgId, id);
    if (record === null) throw new Error(`appointment ${id} should exist`);
    return record;
  }

  /** Fails unless the driver runs calls made at the same time at the same time (TransactionDriver). */
  async driverRunsCallsAtOnce(orgId: OrgId = ORG_A): Promise<void> {
    await expectConcurrentTransactions(this.driver, orgId);
  }
}

/**
 * The AppointmentService contract (W1-APPT; 10.3 findOpenings, bookAppointment, findMyAppointment,
 * changeAppointment; IN-3, IN-5, OUT-6; Q21, Q22), for `subject`.
 */
export function appointmentServiceContract(subject: string, options: AppointmentServiceContractOptions): void {
  const test = register(options.create, (instance) => new AppointmentCase(instance));

  describe(`AppointmentService contract: ${subject}`, () => {
    describe('findOpenings (10.3; IN-3)', () => {
      test('lists the open slots from date_from to date_to, earliest first, in wall-clock time, each with its weekday (10.3; Q22)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, WED, [
          ['10:00', '10:30'],
          ['09:00', '09:30'],
        ]);
        await c.open(w.haircut, w.sam, TUE, [['15:00', '15:30']]);
        await c.open(w.haircut, null, THU, [['11:00', '11:45']]);
        await c.open(w.haircut, w.alex, FRI, [['09:00', '09:30']]);
        await c.open(w.trim, w.alex, TUE, [['09:00', '09:15']]);
        const jane = await c.inbound('call_fo_range', JANE_PHONE);
        const { slots } = await c.findOpenings(jane, { service: w.haircut, date_from: TUE, date_to: THU });
        expect(slots.map(said)).toEqual([
          `${TUE} 15:00-15:30 Sam Lee`,
          `${WED} 09:00-09:30 Alex Martin`,
          `${WED} 10:00-10:30 Alex Martin`,
          `${THU} 11:00-11:45 anyone`,
        ]);
        expect(slots.map((slot) => slot.weekday)).toEqual(['tue', 'wed', 'wed', 'thu']);
        expect(new Set(slots.map((slot) => slot.id)).size).toBe(4);
      });

      test(`lists at most ${FIND_OPENINGS_MAX_SLOTS} slots, the earliest (10.3 "≤ 6 slots")`, async (c) => {
        const w = await c.setup();
        const times: Array<[LocalTime, LocalTime]> = [
          ['12:30', '13:00'],
          ['12:00', '12:30'],
          ['11:30', '12:00'],
          ['11:00', '11:30'],
          ['10:30', '11:00'],
          ['10:00', '10:30'],
          ['09:30', '10:00'],
          ['09:00', '09:30'],
        ];
        await c.open(w.haircut, w.alex, TUE, times);
        const slots = await c.slotsOn(await c.inbound('call_fo_max', JANE_PHONE), w.haircut, TUE);
        expect(slots.map((slot) => slot.start_time)).toEqual(
          ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30'].slice(0, FIND_OPENINGS_MAX_SLOTS),
        );
      });

      test('without date_to, lists the earliest openings from date_from on (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        await c.open(w.haircut, w.alex, THU, [['14:00', '14:30']]);
        await c.open(w.haircut, w.alex, FRI, [['10:00', '10:30']]);
        const jane = await c.inbound('call_fo_open_end', JANE_PHONE);
        const { slots } = await c.findOpenings(jane, { service: w.haircut, date_from: WED });
        expect(slots.map(said)).toEqual([`${THU} 14:00-14:30 Alex Martin`, `${FRI} 10:00-10:30 Alex Martin`]);
      });

      test('never lists a slot that starts before now, and a slot drops out once its time passes (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TODAY, [
          ['08:00', '08:30'],
          ['10:00', '10:30'],
          ['11:00', '11:30'],
        ]);
        const jane = await c.inbound('call_fo_now', JANE_PHONE);
        expect((await c.slotsOn(jane, w.haircut, TODAY)).map((slot) => slot.start_time)).toEqual(['10:00', '11:00']);
        await c.driver.setNow(new Date(NOW.getTime() + 75 * MINUTE_MS));
        expect((await c.slotsOn(jane, w.haircut, TODAY)).map((slot) => slot.start_time)).toEqual(['11:00']);
      });

      test('finds the service by its name, ignoring case and surrounding spaces (10.3; KnowledgeService.findService)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        const jane = await c.inbound('call_fo_name', JANE_PHONE);
        const byId = await c.findOpenings(jane, { service: w.haircut, date_from: TUE, date_to: TUE });
        const byName = await c.findOpenings(jane, { service: '  hAIRCUT ', date_from: TUE, date_to: TUE });
        expect(byId.slots).toHaveLength(1);
        expect(byName).toEqual(byId);
      });

      test('with staff, lists only the slots with that staff member (10.3 `staff`)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        await c.open(w.haircut, w.sam, TUE, [['09:30', '10:00']]);
        await c.open(w.haircut, null, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_fo_staff', JANE_PHONE);
        const { slots } = await c.findOpenings(jane, {
          service: w.haircut,
          date_from: TUE,
          date_to: TUE,
          staff: 'Sam Lee',
        });
        expect(slots.map(said)).toEqual([`${TUE} 09:30-10:00 Sam Lee`]);
      });

      test('answers an empty list when nothing is open in those days (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        const jane = await c.inbound('call_fo_empty', JANE_PHONE);
        expect(await c.findOpenings(jane, { service: w.haircut, date_from: WED, date_to: FRI })).toEqual({ slots: [] });
      });

      test('gives a slot the same opaque ID on every search (10.3; Q22)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        await c.open(w.haircut, w.alex, WED, [['09:00', '09:30']]);
        const jane = await c.inbound('call_fo_stable', JANE_PHONE);
        const first = await c.findOpenings(jane, { service: w.haircut, date_from: TUE, date_to: WED });
        const again = await c.findOpenings(jane, { service: w.haircut, date_from: TUE, date_to: WED });
        const narrower = await c.slotsOn(jane, w.haircut, WED);
        expect(again.slots.map((slot) => slot.id)).toEqual(first.slots.map((slot) => slot.id));
        expect(nth(narrower, 0).id).toBe(nth(first.slots, 1).id);
      });

      test('no longer lists a slot once it is booked (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [
          ['09:00', '09:30'],
          ['09:30', '10:00'],
        ]);
        const jane = await c.inbound('call_fo_taken', JANE_PHONE);
        const john = await c.inbound('call_fo_taken_john', JOHN_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        await c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' });
        expect((await c.slotsOn(john, w.haircut, TUE)).map(said)).toEqual([`${TUE} 09:30-10:00 Alex Martin`]);
      });

      test("refuses a service the organization doesn't offer with not_found (10.3)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        const jane = await c.inbound('call_fo_unknown', JANE_PHONE);
        expect(await refusal(c.findOpenings(jane, { service: 'Massage', date_from: TUE }))).toBe('not_found');
        expect(await refusal(c.findOpenings(jane, { service: 'svc_unknown_contract', date_from: TUE }))).toBe(
          'not_found',
        );
      });

      test('refuses a staff name no staff member has with not_found (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        const jane = await c.inbound('call_fo_nobody', JANE_PHONE);
        expect(await refusal(c.findOpenings(jane, { service: w.haircut, date_from: TUE, staff: 'Robin Hood' }))).toBe(
          'not_found',
        );
      });

      test('refuses a service whose booking is none with not_allowed: not by phone (10.3; Q22)', async (c) => {
        const w = await c.setup();
        await c.open(w.styling, w.alex, TUE, [['09:00', '10:00']]);
        const jane = await c.inbound('call_fo_none', JANE_PHONE);
        expect(await refusal(c.findOpenings(jane, { service: w.styling, date_from: TUE }))).toBe('not_allowed');
      });

      test('refuses a date_to before today with invalid_input (10.3)', async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_fo_past', JANE_PHONE);
        expect(
          await refusal(c.findOpenings(jane, { service: w.haircut, date_from: '2026-12-01', date_to: YESTERDAY })),
        ).toBe('invalid_input');
      });

      test("reads today and each slot's day in the organization's time zone, not in UTC (Q22)", async (c) => {
        // 03:30 UTC on Tuesday 8 December is 22:30 on Monday 7 December in Toronto and 12:30 on Tuesday in Tokyo.
        const w = await c.setup({ now: new Date('2026-12-08T03:30:00Z') });
        const tokyo = await c.seedWorld(ORG_B, TOKYO);
        await c.open(w.haircut, w.alex, TODAY, [['23:00', '23:30']]);
        await c.open(
          tokyo.haircut,
          tokyo.alex,
          TUE,
          [
            ['12:00', '12:30'],
            ['13:00', '13:30'],
          ],
          ORG_B,
        );
        const toronto = await c.inbound('call_fo_zone_a', JANE_PHONE);
        expect((await c.slotsOn(toronto, w.haircut, TODAY)).map(said)).toEqual([`${TODAY} 23:00-23:30 Alex Martin`]);
        const japan = await c.inbound('call_fo_zone_b', JANE_PHONE, { orgId: ORG_B });
        expect((await c.slotsOn(japan, tokyo.haircut, TUE)).map(said)).toEqual([`${TUE} 13:00-13:30 Alex Martin`]);
        expect(await refusal(c.findOpenings(japan, { service: tokyo.haircut, date_from: TODAY, date_to: TODAY }))).toBe(
          'invalid_input',
        );
      });

      for (const change of CLOCK_CHANGES) {
        test(`keeps wall-clock times on the day Toronto's clocks ${change.name}: openings, bookings and appointments (Q22; 20.5 W1-APPT)`, async (c) => {
          const w = await c.setup({ now: change.now });
          await c.open(w.haircut, w.alex, change.dayBefore, [['09:00', '09:30']]);
          await c.open(w.haircut, w.alex, change.day, [
            ['09:00', '09:30'],
            ['14:00', '14:30'],
          ]);
          const jane = await c.inbound('call_fo_dst', JANE_PHONE);
          const { slots } = await c.findOpenings(jane, {
            service: w.haircut,
            date_from: change.dayBefore,
            date_to: change.day,
          });
          expect(slots.map(said)).toEqual([
            `${change.dayBefore} 09:00-09:30 Alex Martin`,
            `${change.day} 09:00-09:30 Alex Martin`,
            `${change.day} 14:00-14:30 Alex Martin`,
          ]);
          const instants: string[] = [];
          for (const slot of slots) {
            const booked = await c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' });
            const record = await c.stored(booked.appointment_id);
            expect(record.endsAt.getTime() - record.startsAt.getTime()).toBe(30 * MINUTE_MS);
            instants.push(record.startsAt.toISOString());
          }
          expect(instants).toEqual([...change.startsAt]);
          await c.driver.verifyOnCall(ORG_A, jane.callId, w.jane, 'pin');
          const mine = await c.findMine(jane, {});
          expect(
            mine.appointments.map((appointment) => `${appointment.date} ${appointment.weekday} ${appointment.time}`),
          ).toEqual([`${change.dayBefore} sat 09:00`, `${change.day} sun 09:00`, `${change.day} sun 14:00`]);
        });

        test(`never offers a slot that starts or ends at a time the clocks skip or repeat, or that spans the change, the night Toronto's clocks ${change.name} (ToolSlotSchema; Q22)`, async (c) => {
          const w = await c.setup({ now: change.now });
          await c.open(w.haircut, w.alex, change.day, change.night.alex);
          await c.open(w.haircut, w.sam, change.day, change.night.sam);
          await c.open(w.haircut, null, change.day, change.night.anyone);
          const jane = await c.inbound('call_fo_dst_night', JANE_PHONE);
          const slots = await c.slotsOn(jane, w.haircut, change.day);
          expect(slots.map(said)).toEqual(change.offered.map(([slot]) => `${change.day} ${slot}`));
          const booked: Array<[string, number]> = [];
          for (const slot of slots) {
            const { appointment_id } = await c.book(jane, {
              service: w.haircut,
              slot: slot.id,
              name: 'Jane Doe',
              mode: 'book',
            });
            const record = await c.stored(appointment_id);
            booked.push([record.startsAt.toISOString(), record.endsAt.getTime() - record.startsAt.getTime()]);
          }
          expect(booked).toEqual(change.offered.map(([, startsAt]) => [startsAt, 30 * MINUTE_MS]));
        });
      }
    });

    describe('bookAppointment (10.3; IN-3)', () => {
      test("books the slot for the contact on the caller's number, under the name given, leaving the contact's own name as it is (10.3)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_book', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        const booked = await c.book(jane, { service: w.haircut, slot: slot.id, name: 'Lily Doe', mode: 'book' });
        expect(booked.status).toBe('booked');
        const record = await c.stored(booked.appointment_id);
        expect(record).toMatchObject({
          id: booked.appointment_id,
          contactId: w.jane,
          serviceId: w.haircut,
          staffId: w.alex,
          name: 'Lily Doe',
          status: 'booked',
        });
        expect(record.startsAt.toISOString()).toBe('2026-12-08T15:00:00.000Z');
        expect(record.endsAt.toISOString()).toBe('2026-12-08T15:30:00.000Z');
        expect(await c.driver.contact(ORG_A, w.jane)).toMatchObject({ phone: JANE_PHONE, name: 'Jane Doe' });
      });

      test('a booking made by phone has reminder calls off, booked at once or as a request: the tool never turns them on (bookAppointment; QUESTIONS.md Q138, Q240)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        await c.open(w.consultation, w.alex, WED, [['10:00', '11:00']]);
        const jane = await c.inbound('call_ba_reminder', JANE_PHONE);
        const cases = [
          [w.haircut, TUE, 'book'],
          [w.consultation, WED, 'request'],
        ] as const;
        for (const [service, date, mode] of cases) {
          const slot = nth(await c.slotsOn(jane, service, date), 0);
          const booked = await c.book(jane, { service, slot: slot.id, name: 'Jane Doe', mode });
          expect((await c.stored(booked.appointment_id)).reminderCall).toBe(false);
        }
      });

      test("makes the contact, with the name given, for a number the organization doesn't know (10.3; 8 contacts)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [
          ['09:00', '09:30'],
          ['09:30', '10:00'],
        ]);
        const pat = await c.inbound('call_ba_new', NEW_PHONE);
        const slots = await c.slotsOn(pat, w.haircut, TUE);
        const first = await c.book(pat, {
          service: w.haircut,
          slot: nth(slots, 0).id,
          name: 'Pat Smith',
          mode: 'book',
        });
        const one = await c.stored(first.appointment_id);
        expect([w.jane, w.john]).not.toContain(one.contactId);
        expect(await c.driver.contact(ORG_A, one.contactId)).toMatchObject({ phone: NEW_PHONE, name: 'Pat Smith' });
        const again = await c.inbound('call_ba_new_again', NEW_PHONE);
        const second = await c.book(again, {
          service: w.haircut,
          slot: nth(slots, 1).id,
          name: 'Pat Smith',
          mode: 'book',
        });
        expect((await c.stored(second.appointment_id)).contactId).toBe(one.contactId);
      });

      test("answers requested when the service's booking is request, even for mode book (10.3; Q22)", async (c) => {
        const w = await c.setup();
        await c.open(w.consultation, w.sam, TUE, [['11:00', '12:00']]);
        const jane = await c.inbound('call_ba_request_service', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.consultation, TUE), 0);
        const booked = await c.book(jane, { service: w.consultation, slot: slot.id, name: 'Jane Doe', mode: 'book' });
        expect(booked.status).toBe('requested');
        expect((await c.stored(booked.appointment_id)).status).toBe('requested');
      });

      test('answers requested for mode request (10.3 `mode`)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_request_mode', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        const booked = await c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'request' });
        expect(booked.status).toBe('requested');
        expect((await c.stored(booked.appointment_id)).status).toBe('requested');
      });

      test('a requested appointment holds its slot: it is no longer offered, and booking it again answers conflict (bookAppointment; QUESTIONS.md Q137)', async (c) => {
        const w = await c.setup();
        await c.open(w.consultation, w.sam, TUE, [['11:00', '12:00']]);
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_hold_jane', JANE_PHONE);
        const john = await c.inbound('call_ba_hold_john', JOHN_PHONE);
        for (const [service, mode] of [
          [w.consultation, 'book'],
          [w.haircut, 'request'],
        ] as const) {
          const slot = nth(await c.slotsOn(jane, service, TUE), 0);
          expect((await c.book(jane, { service, slot: slot.id, name: 'Jane Doe', mode })).status).toBe('requested');
          expect(await c.slotsOn(john, service, TUE)).toEqual([]);
          expect(await refusal(c.book(john, { service, slot: slot.id, name: 'John Roe', mode: 'book' }))).toBe(
            'conflict',
          );
        }
      });

      test('a slot taken twice answers conflict: the second caller searches again (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_first', JANE_PHONE);
        const john = await c.inbound('call_ba_second', JOHN_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        await c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' });
        expect(await refusal(c.book(john, { service: w.haircut, slot: slot.id, name: 'John Roe', mode: 'book' }))).toBe(
          'conflict',
        );
        expect((await c.findMine(john, {})).appointments).toEqual([]);
      });

      test('two callers booking one slot at once get one appointment and one conflict: a slot is never promised twice (bookAppointment; Q137)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_race_jane', JANE_PHONE);
        const john = await c.inbound('call_ba_race_john', JOHN_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        await c.driverRunsCallsAtOnce();
        const outcomes = await Promise.all([
          refusal(c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' })),
          refusal(c.book(john, { service: w.haircut, slot: slot.id, name: 'John Roe', mode: 'book' })),
        ]);
        expect([...outcomes].sort()).toEqual(['answered', 'conflict']);
        const [winner, loser] = outcomes[0] === 'answered' ? [jane, john] : [john, jane];
        expect((await c.findMine(winner, {})).appointments.map((appointment) => appointment.status)).toEqual([
          'booked',
        ]);
        expect((await c.findMine(loser, {})).appointments).toEqual([]);
        expect(await c.slotsOn(loser, w.haircut, TUE)).toEqual([]);
      });

      test('booking the same slot again on the same call answers the same appointment: a retry never books twice (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_retry', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        const input: BookAppointmentInput = { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' };
        const first = await c.book(jane, input);
        expect(await c.book(jane, input)).toEqual(first);
        expect((await c.findMine(jane, {})).appointments.map((appointment) => appointment.id)).toEqual([
          first.appointment_id,
        ]);
      });

      test('refuses a slot ID findOpenings never gave with not_found (10.3)', async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_ba_unknown_slot', JANE_PHONE);
        expect(
          await refusal(
            c.book(jane, { service: w.haircut, slot: 'slot_unknown_contract', name: 'Jane Doe', mode: 'book' }),
          ),
        ).toBe('not_found');
      });

      test('refuses a slot whose time has passed with not_found (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TODAY, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_passed', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TODAY), 0);
        await c.driver.setNow(new Date(NOW.getTime() + 105 * MINUTE_MS));
        expect(await refusal(c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' }))).toBe(
          'not_found',
        );
      });

      test('refuses a slot of another service with invalid_input (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.trim, w.alex, TUE, [['09:00', '09:15']]);
        const jane = await c.inbound('call_ba_other_service', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.trim, TUE), 0);
        expect(await refusal(c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' }))).toBe(
          'invalid_input',
        );
      });

      test("refuses with not_allowed once the service's booking is none (10.3; Q22)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_none', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        await c.driver.setServiceBooking(ORG_A, w.haircut, 'none');
        expect(await refusal(c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' }))).toBe(
          'not_allowed',
        );
      });

      test("books a withheld caller under the number they give: a contact's who has it, or a new contact (bookAppointment `phone`; review item 26)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [
          ['10:00', '10:30'],
          ['11:00', '11:30'],
        ]);
        const withheld = await c.inbound('call_ba_withheld', null);
        const slots = await c.slotsOn(withheld, w.haircut, TUE);
        const known = await c.book(withheld, {
          service: w.haircut,
          slot: nth(slots, 0).id,
          name: 'Jane Doe',
          mode: 'book',
          phone: JANE_PHONE,
        });
        expect(known.status).toBe('booked');
        expect(await c.stored(known.appointment_id)).toMatchObject({ contactId: w.jane, reminderCall: false });
        const fresh = await c.book(withheld, {
          service: w.haircut,
          slot: nth(slots, 1).id,
          name: 'Pat Smith',
          mode: 'book',
          phone: NEW_PHONE,
        });
        const record = await c.stored(fresh.appointment_id);
        expect([w.jane, w.john]).not.toContain(record.contactId);
        expect(record.reminderCall).toBe(false);
        expect(await c.driver.contact(ORG_A, record.contactId)).toMatchObject({ phone: NEW_PHONE, name: 'Pat Smith' });
      });

      test('refuses a withheld caller without phone with invalid_input, and books nothing: the agent asks for the number (bookAppointment; review item 26)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const withheld = await c.inbound('call_ba_withheld_no_phone', null);
        const slot = nth(await c.slotsOn(withheld, w.haircut, TUE), 0);
        expect(
          await refusal(c.book(withheld, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' })),
        ).toBe('invalid_input');
        expect((await c.slotsOn(withheld, w.haircut, TUE)).map((open) => open.id)).toEqual([slot.id]);
      });

      test("refuses phone with invalid_input when the caller's number is known, and books nothing: phone is only for a withheld number (bookAppointment; review item 26)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_known_phone', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        expect(
          await refusal(
            c.book(jane, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book', phone: NEW_PHONE }),
          ),
        ).toBe('invalid_input');
        expect((await c.findMine(jane, {})).appointments).toEqual([]);
        expect((await c.slotsOn(jane, w.haircut, TUE)).map((open) => open.id)).toEqual([slot.id]);
      });

      test('refuses on an outbound call with not_allowed: the tool is inbound only (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const subject = await c.janes(w, THU, '10:00', '10:30');
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject });
        const call = await c.outbound('call_ba_outbound', task, JANE_PHONE);
        await c.driver.verifyOnCall(ORG_A, call.callId, w.jane, 'confirm_subject');
        const slot = nth(await c.slotsOn(await c.inbound('call_ba_outbound_search', JANE_PHONE), w.haircut, TUE), 0);
        expect(await refusal(c.book(call, { service: w.haircut, slot: slot.id, name: 'Jane Doe', mode: 'book' }))).toBe(
          'not_allowed',
        );
      });

      test("refuses a service the organization doesn't offer with not_found (10.3)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['10:00', '10:30']]);
        const jane = await c.inbound('call_ba_unknown_service', JANE_PHONE);
        const slot = nth(await c.slotsOn(jane, w.haircut, TUE), 0);
        expect(await refusal(c.book(jane, { service: 'Massage', slot: slot.id, name: 'Jane Doe', mode: 'book' }))).toBe(
          'not_found',
        );
      });
    });

    describe('findMyAppointment (10.3; IN-5, OUT-6)', () => {
      test("with no input, lists the appointments of the contact on the caller's number, soonest first (10.3)", async (c) => {
        const w = await c.setup();
        const later = await c.janes(w, THU, '10:00', '10:30');
        const sooner = await c.janes(w, TUE, '14:00', '14:15', { service: w.trim, staff: w.sam });
        await c.driver.seedAppointment(ORG_A, {
          contact: w.john,
          service: w.haircut,
          staff: w.alex,
          name: 'John Roe',
          date: WED,
          start: '09:00',
          end: '09:30',
          status: 'booked',
        });
        const jane = await c.inbound('call_fm_mine', JANE_PHONE);
        const { appointments } = await c.findMine(jane, {});
        expect(appointments.map((appointment) => appointment.id)).toEqual([sooner, later]);
        expect(appointments.map(shown)).toEqual([
          `${TUE} tue hidden hidden booked J. D.`,
          `${THU} thu hidden hidden booked J. D.`,
        ]);
      });

      test('lists only requested, booked and confirmed appointments that start today or later (10.3)', async (c) => {
        const w = await c.setup();
        await c.janes(w, YESTERDAY, '10:00', '10:30');
        const earlierToday = await c.janes(w, TODAY, '08:00', '08:30');
        await c.janes(w, TUE, '10:00', '10:30', { status: 'cancelled' });
        const requested = await c.janes(w, WED, '10:00', '10:30', { status: 'requested' });
        const confirmed = await c.janes(w, THU, '10:00', '10:30', { status: 'confirmed' });
        const jane = await c.inbound('call_fm_status', JANE_PHONE);
        const { appointments } = await c.findMine(jane, {});
        expect(appointments.map((appointment) => [appointment.id, appointment.status])).toEqual([
          [earlierToday, 'booked'],
          [requested, 'requested'],
          [confirmed, 'confirmed'],
        ]);
      });

      test('with no input, finds nothing for a withheld number or a number no contact has (10.3)', async (c) => {
        const w = await c.setup();
        await c.janes(w, TUE, '10:00', '10:30');
        expect((await c.findMine(await c.inbound('call_fm_withheld', null), {})).appointments).toEqual([]);
        expect((await c.findMine(await c.inbound('call_fm_stranger', NEW_PHONE), {})).appointments).toEqual([]);
      });

      test('with name and date, finds the appointments on that date under that name, ignoring case (10.3)', async (c) => {
        const w = await c.setup();
        const janesOwn = await c.janes(w, TUE, '10:00', '10:30');
        const bookedByJohn = await c.driver.seedAppointment(ORG_A, {
          contact: w.john,
          service: w.haircut,
          staff: w.sam,
          name: 'Jane Doe',
          date: TUE,
          start: '09:00',
          end: '09:30',
          status: 'booked',
        });
        await c.janes(w, WED, '10:00', '10:30');
        await c.driver.seedAppointment(ORG_A, {
          contact: w.john,
          service: w.haircut,
          staff: w.alex,
          name: 'John Roe',
          date: TUE,
          start: '11:00',
          end: '11:30',
          status: 'booked',
        });
        const withheld = await c.inbound('call_fm_by_name', null);
        const { appointments } = await c.findMine(withheld, { name: 'jane DOE', date: TUE });
        expect(appointments.map((appointment) => appointment.id)).toEqual([bookedByJohn, janesOwn]);
      });

      test('until its owner is verified on this call, however it was found, shows the name as initials and no service or time; verified by pin or text_code, shows them (10.3 "masked list"; IN-5; Q21)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const byPin = await c.inbound('call_fm_pin', JANE_PHONE);
        const byCode = await c.inbound('call_fm_code', JANE_PHONE);
        const other = await c.inbound('call_fm_other', JANE_PHONE);
        const masked: ToolAppointment = {
          id: appointment,
          service: null,
          date: TUE,
          weekday: 'tue',
          time: null,
          name_masked: 'J. D.',
          status: 'booked',
        };
        const inFull: ToolAppointment = { ...masked, service: 'Haircut', time: '10:00', name_masked: 'Jane Doe' };
        const byName: FindMyAppointmentInput = { name: 'Jane Doe', date: TUE };
        expect((await c.findMine(byPin, {})).appointments).toEqual([masked]);
        expect((await c.findMine(byPin, byName)).appointments).toEqual([masked]);
        await c.driver.verifyOnCall(ORG_A, byPin.callId, w.jane, 'pin');
        await c.driver.verifyOnCall(ORG_A, byCode.callId, w.jane, 'text_code');
        expect((await c.findMine(byPin, {})).appointments).toEqual([inFull]);
        expect((await c.findMine(byPin, byName)).appointments).toEqual([inFull]);
        expect((await c.findMine(byCode, {})).appointments).toEqual([inFull]);
        expect((await c.findMine(other, {})).appointments).toEqual([masked]);
      });

      test("shows in full only what the verified contact owns: another contact's appointment stays masked, even under the same name (IN-5; Q21)", async (c) => {
        const w = await c.setup();
        const janesOwn = await c.janes(w, TUE, '10:00', '10:30');
        const johnsForJane = await c.driver.seedAppointment(ORG_A, {
          contact: w.john,
          service: w.trim,
          staff: w.sam,
          name: 'Jane Doe',
          date: TUE,
          start: '09:00',
          end: '09:15',
          status: 'booked',
        });
        const byName: FindMyAppointmentInput = { name: 'Jane Doe', date: TUE };
        const jane = await c.inbound('call_fm_owner_jane', JANE_PHONE);
        await c.driver.verifyOnCall(ORG_A, jane.callId, w.jane, 'pin');
        expect((await c.findMine(jane, byName)).appointments.map(shown)).toEqual([
          `${TUE} tue hidden hidden booked J. D.`,
          `${TUE} tue 10:00 Haircut booked Jane Doe`,
        ]);
        const john = await c.inbound('call_fm_owner_john', JOHN_PHONE);
        await c.driver.verifyOnCall(ORG_A, john.callId, w.john, 'text_code');
        const forJohn = (await c.findMine(john, byName)).appointments;
        expect(forJohn.map((appointment) => appointment.id)).toEqual([johnsForJane, janesOwn]);
        expect(forJohn.map(shown)).toEqual([
          `${TUE} tue 09:00 Beard trim booked Jane Doe`,
          `${TUE} tue hidden hidden booked J. D.`,
        ]);
      });

      test("on an inbound call, a confirm_subject entry shows nothing more: the caller's word is never enough (IN-5; Q21)", async (c) => {
        const w = await c.setup();
        await c.janes(w, TUE, '10:00', '10:30');
        const jane = await c.inbound('call_fm_word_only', JANE_PHONE);
        await c.driver.verifyOnCall(ORG_A, jane.callId, w.jane, 'confirm_subject');
        expect((await c.findMine(jane, {})).appointments.map(shown)).toEqual([`${TUE} tue hidden hidden booked J. D.`]);
      });

      test('on an outbound call, lists only the task\'s subject (10.3 "the call\'s subject only"; OUT-6)', async (c) => {
        const w = await c.setup();
        await c.janes(w, TUE, '10:00', '10:30');
        const subject = await c.janes(w, WED, '10:00', '10:30');
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject });
        const call = await c.outbound('call_fm_outbound', task, JANE_PHONE);
        await c.driver.verifyOnCall(ORG_A, call.callId, w.jane, 'confirm_subject');
        const ids = async (input: FindMyAppointmentInput): Promise<AppointmentId[]> =>
          (await c.findMine(call, input)).appointments.map((appointment) => appointment.id);
        expect(await ids({})).toEqual([subject]);
        expect(await ids({ name: 'Jane Doe', date: TUE })).toEqual([]);
        expect(await ids({ name: 'Jane Doe', date: WED })).toEqual([subject]);
      });

      test('on an outbound call, shows the name as initials and no service or time until confirm_subject succeeded; a pin entry counts for nothing (OUT-6; 11.3)', async (c) => {
        const w = await c.setup();
        const subject = await c.janes(w, WED, '10:00', '10:30');
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject });
        const call = await c.outbound('call_fm_outbound_mask', task, JANE_PHONE);
        const listed = async (): Promise<string[]> => (await c.findMine(call, {})).appointments.map(shown);
        expect(await listed()).toEqual([`${WED} wed hidden hidden booked J. D.`]);
        await c.driver.verifyOnCall(ORG_A, call.callId, w.jane, 'pin');
        expect(await listed()).toEqual([`${WED} wed hidden hidden booked J. D.`]);
        await c.driver.verifyOnCall(ORG_A, call.callId, w.jane, 'confirm_subject');
        expect(await listed()).toEqual([`${WED} wed 10:00 Haircut booked Jane Doe`]);
      });
    });

    describe('changeAppointment (10.3; IN-5, OUT-6)', () => {
      /** Jane, calling on her own number, verified by PIN on the call. */
      const verifiedJane = async (c: AppointmentCase, w: AppointmentWorld, callId: CallId): Promise<CallContext> => {
        const jane = await c.inbound(callId, JANE_PHONE);
        await c.driver.verifyOnCall(ORG_A, callId, w.jane, 'pin');
        return jane;
      };

      test('cancels an appointment whose owner was verified on the call: cancelled (10.3; IN-5)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const jane = await verifiedJane(c, w, 'call_ca_cancel');
        expect(await c.change(jane, { appointment_id: appointment, action: 'cancel', mode: 'book' })).toEqual({
          result: 'cancelled',
          reason: null,
        });
        expect((await c.stored(appointment)).status).toBe('cancelled');
        expect((await c.findMine(jane, {})).appointments).toEqual([]);
      });

      test("a cancelled appointment's slot is offered again (10.3)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        const booking = await c.inbound('call_ca_free_book', JANE_PHONE);
        const slot = nth(await c.slotsOn(booking, w.haircut, TUE), 0);
        const { appointment_id } = await c.book(booking, {
          service: w.haircut,
          slot: slot.id,
          name: 'Jane Doe',
          mode: 'book',
        });
        expect(await c.slotsOn(booking, w.haircut, TUE)).toEqual([]);
        const jane = await verifiedJane(c, w, 'call_ca_free_cancel');
        await c.change(jane, { appointment_id, action: 'cancel', mode: 'book' });
        expect((await c.slotsOn(jane, w.haircut, TUE)).map(said)).toEqual([`${TUE} 09:00-09:30 Alex Martin`]);
      });

      test('reschedules to a slot from findOpenings: rescheduled, and the old slot is offered again (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        await c.open(w.haircut, w.sam, WED, [['11:00', '11:30']]);
        const booking = await c.inbound('call_ca_move_book', JANE_PHONE);
        const first = nth(await c.slotsOn(booking, w.haircut, TUE), 0);
        const { appointment_id } = await c.book(booking, {
          service: w.haircut,
          slot: first.id,
          name: 'Jane Doe',
          mode: 'book',
        });
        const jane = await verifiedJane(c, w, 'call_ca_move');
        const second = nth(await c.slotsOn(jane, w.haircut, WED), 0);
        expect(await c.change(jane, { appointment_id, action: 'reschedule', slot: second.id, mode: 'book' })).toEqual({
          result: 'rescheduled',
          reason: null,
        });
        const record = await c.stored(appointment_id);
        expect(record.startsAt.toISOString()).toBe('2026-12-09T16:00:00.000Z');
        expect(record.endsAt.toISOString()).toBe('2026-12-09T16:30:00.000Z');
        expect(record.staffId).toBe(w.sam);
        const open = await c.findOpenings(jane, { service: w.haircut, date_from: TUE, date_to: WED });
        expect(open.slots.map(said)).toEqual([`${TUE} 09:00-09:30 Alex Martin`]);
      });

      test("a reschedule takes the new slot's staff member and makes a confirmed appointment booked; booked and requested ones keep their status (changeAppointment; QUESTIONS.md Q137)", async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.sam, WED, [['11:00', '11:30']]);
        await c.open(w.haircut, null, THU, [['10:00', '10:30']]);
        await c.open(w.haircut, w.alex, FRI, [['09:00', '09:30']]);
        const confirmed = await c.janes(w, TUE, '09:00', '09:30', { status: 'confirmed' });
        const requested = await c.janes(w, TUE, '11:00', '11:30', { status: 'requested', staff: w.sam });
        const booked = await c.janes(w, TUE, '14:00', '14:30', { staff: null });
        const jane = await verifiedJane(c, w, 'call_ca_move_status');
        const moves: Array<[AppointmentId, LocalDate]> = [
          [confirmed, WED],
          [requested, THU],
          [booked, FRI],
        ];
        for (const [appointment, date] of moves) {
          const slot = nth(await c.slotsOn(jane, w.haircut, date), 0);
          const answer = await c.change(jane, {
            appointment_id: appointment,
            action: 'reschedule',
            slot: slot.id,
            mode: 'book',
          });
          expect(answer.result).toBe('rescheduled');
        }
        const after = async (id: AppointmentId): Promise<[AppointmentStatus, StaffId | null]> => {
          const record = await c.stored(id);
          return [record.status, record.staffId];
        };
        expect(await after(confirmed)).toEqual(['booked', w.sam]);
        expect(await after(requested)).toEqual(['requested', null]);
        expect(await after(booked)).toEqual(['booked', w.alex]);
      });

      test('confirms a booked appointment: confirmed (10.3)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const jane = await verifiedJane(c, w, 'call_ca_confirm');
        expect(await c.change(jane, { appointment_id: appointment, action: 'confirm', mode: 'book' })).toEqual({
          result: 'confirmed',
          reason: null,
        });
        expect((await c.stored(appointment)).status).toBe('confirmed');
      });

      test('with mode request, records the change for the organization and changes nothing: requested (10.3)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const before = await c.stored(appointment);
        const jane = await verifiedJane(c, w, 'call_ca_mode_request');
        expect(await c.change(jane, { appointment_id: appointment, action: 'cancel', mode: 'request' })).toEqual({
          result: 'requested',
          reason: null,
        });
        expect(await c.stored(appointment)).toEqual(before);
        const recorded = await c.requests(appointment);
        expect(recorded.map((request) => request.action)).toEqual(['cancel']);
      });

      test('a change answered requested can be read back through changeRequests, oldest first, with the call, the time and the slot asked for; another organization reads nothing (changeRequests; QUESTIONS.md Q241)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.sam, WED, [['11:00', '11:30']]);
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const untouched = await c.janes(w, THU, '10:00', '10:30');
        expect(await c.requests(appointment)).toEqual([]);
        const jane = await verifiedJane(c, w, 'call_ca_requests');
        const slot = nth(await c.slotsOn(jane, w.haircut, WED), 0);
        await c.change(jane, { appointment_id: appointment, action: 'reschedule', slot: slot.id, mode: 'request' });
        const later = new Date(NOW.getTime() + MINUTE_MS);
        await c.driver.setNow(later);
        await c.change(jane, { appointment_id: appointment, action: 'cancel', mode: 'request' });
        const recorded = await c.requests(appointment);
        expect(recorded).toHaveLength(2);
        expect(nth(recorded, 0)).toMatchObject({
          appointmentId: appointment,
          action: 'reschedule',
          slotId: slot.id,
          callId: jane.callId,
          requestedAt: NOW,
        });
        expect(nth(recorded, 1)).toMatchObject({
          appointmentId: appointment,
          action: 'cancel',
          slotId: null,
          callId: jane.callId,
          requestedAt: later,
        });
        expect(nth(recorded, 0).id).not.toBe(nth(recorded, 1).id);
        expect(await c.requests(untouched)).toEqual([]);
        expect(await c.requests(appointment, ORG_B)).toEqual([]);
      });

      test('a change the tool made itself records no request (changeRequests; QUESTIONS.md Q241)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const jane = await verifiedJane(c, w, 'call_ca_no_request');
        expect((await c.change(jane, { appointment_id: appointment, action: 'cancel', mode: 'book' })).result).toBe(
          'cancelled',
        );
        expect(await c.requests(appointment)).toEqual([]);
      });

      test('on a service whose booking is request, cancels and confirms at once and takes only a new time as a request (changeAppointment; review item 27)', async (c) => {
        const w = await c.setup();
        await c.open(w.consultation, w.sam, WED, [['11:00', '12:00']]);
        const cancelled = await c.janes(w, TUE, '10:00', '11:00', { service: w.consultation });
        const confirmed = await c.janes(w, THU, '10:00', '11:00', { service: w.consultation });
        const moved = await c.janes(w, FRI, '10:00', '11:00', { service: w.consultation });
        const jane = await verifiedJane(c, w, 'call_ca_service_request');
        expect(await c.change(jane, { appointment_id: cancelled, action: 'cancel', mode: 'book' })).toEqual({
          result: 'cancelled',
          reason: null,
        });
        expect((await c.stored(cancelled)).status).toBe('cancelled');
        expect(await c.change(jane, { appointment_id: confirmed, action: 'confirm', mode: 'book' })).toEqual({
          result: 'confirmed',
          reason: null,
        });
        expect((await c.stored(confirmed)).status).toBe('confirmed');
        const before = await c.stored(moved);
        const slot = nth(await c.slotsOn(jane, w.consultation, WED), 0);
        expect(
          await c.change(jane, { appointment_id: moved, action: 'reschedule', slot: slot.id, mode: 'book' }),
        ).toEqual({ result: 'requested', reason: null });
        expect(await c.stored(moved)).toEqual(before);
        expect((await c.requests(moved)).map((request) => request.action)).toEqual(['reschedule']);
        expect(await c.requests(cancelled)).toEqual([]);
        expect(await c.requests(confirmed)).toEqual([]);
      });

      test("takes every change as a request when the service's booking is none: requested, and nothing changes (changeAppointment; review item 27)", async (c) => {
        const w = await c.setup();
        const styling = await c.janes(w, WED, '10:00', '12:00', { service: w.styling });
        const jane = await verifiedJane(c, w, 'call_ca_service_none');
        for (const action of ['cancel', 'confirm'] as const) {
          const before = await c.stored(styling);
          expect(await c.change(jane, { appointment_id: styling, action, mode: 'book' })).toEqual({
            result: 'requested',
            reason: null,
          });
          expect(await c.stored(styling)).toEqual(before);
        }
        expect((await c.requests(styling)).map((request) => request.action)).toEqual(['cancel', 'confirm']);
      });

      test('a reschedule answered requested moves nothing: the appointment keeps its slot, and the slot asked for stays open (changeAppointment; QUESTIONS.md Q137)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        await c.open(w.haircut, w.sam, WED, [['11:00', '11:30']]);
        const booking = await c.inbound('call_ca_ask_move_book', JANE_PHONE);
        const first = nth(await c.slotsOn(booking, w.haircut, TUE), 0);
        const { appointment_id } = await c.book(booking, {
          service: w.haircut,
          slot: first.id,
          name: 'Jane Doe',
          mode: 'book',
        });
        const before = await c.stored(appointment_id);
        const jane = await verifiedJane(c, w, 'call_ca_ask_move');
        const second = nth(await c.slotsOn(jane, w.haircut, WED), 0);
        expect(
          await c.change(jane, { appointment_id, action: 'reschedule', slot: second.id, mode: 'request' }),
        ).toEqual({ result: 'requested', reason: null });
        expect(await c.stored(appointment_id)).toEqual(before);
        const open = await c.findOpenings(jane, { service: w.haircut, date_from: TUE, date_to: WED });
        expect(open.slots.map(said)).toEqual([`${WED} 11:00-11:30 Sam Lee`]);
        expect((await c.requests(appointment_id)).map((request) => request.action)).toEqual(['reschedule']);
      });

      test('refuses to change a cancelled appointment, with a reason the agent can say: refused (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, WED, [['09:00', '09:30']]);
        const appointment = await c.janes(w, TUE, '10:00', '10:30', { status: 'cancelled' });
        const jane = await verifiedJane(c, w, 'call_ca_cancelled');
        const slot = nth(await c.slotsOn(jane, w.haircut, WED), 0);
        const inputs: ChangeAppointmentInput[] = [
          { appointment_id: appointment, action: 'cancel', mode: 'book' },
          { appointment_id: appointment, action: 'confirm', mode: 'book' },
          { appointment_id: appointment, action: 'reschedule', slot: slot.id, mode: 'book' },
        ];
        for (const input of inputs) {
          const answer = await c.change(jane, input);
          expect(answer.result).toBe('refused');
          expect(answer.reason?.trim().length ?? 0).toBeGreaterThan(0);
        }
        expect((await c.stored(appointment)).status).toBe('cancelled');
      });

      test('refuses to change an appointment that has passed: refused (10.3)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TODAY, '08:00', '08:30');
        const jane = await verifiedJane(c, w, 'call_ca_passed');
        const answer = await c.change(jane, { appointment_id: appointment, action: 'cancel', mode: 'book' });
        expect(answer.result).toBe('refused');
        expect(answer.reason?.trim().length ?? 0).toBeGreaterThan(0);
        expect((await c.stored(appointment)).status).toBe('booked');
      });

      test('refuses to confirm an appointment that is still requested: refused (10.3)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30', { status: 'requested' });
        const jane = await verifiedJane(c, w, 'call_ca_confirm_requested');
        const answer = await c.change(jane, { appointment_id: appointment, action: 'confirm', mode: 'book' });
        expect(answer.result).toBe('refused');
        expect(answer.reason?.trim().length ?? 0).toBeGreaterThan(0);
        expect((await c.stored(appointment)).status).toBe('requested');
      });

      test('repeating the same change on the same call answers the first result and changes nothing more (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TUE, [['09:00', '09:30']]);
        await c.open(w.haircut, w.sam, WED, [['11:00', '11:30']]);
        const booking = await c.inbound('call_ca_retry_book', JANE_PHONE);
        const first = nth(await c.slotsOn(booking, w.haircut, TUE), 0);
        const { appointment_id } = await c.book(booking, {
          service: w.haircut,
          slot: first.id,
          name: 'Jane Doe',
          mode: 'book',
        });
        const jane = await verifiedJane(c, w, 'call_ca_retry');
        const second = nth(await c.slotsOn(jane, w.haircut, WED), 0);
        const move: ChangeAppointmentInput = { appointment_id, action: 'reschedule', slot: second.id, mode: 'book' };
        const moved = await c.change(jane, move);
        expect(moved.result).toBe('rescheduled');
        expect(await c.change(jane, move)).toEqual(moved);
        expect((await c.stored(appointment_id)).startsAt.toISOString()).toBe('2026-12-09T16:00:00.000Z');
        const cancel: ChangeAppointmentInput = { appointment_id, action: 'cancel', mode: 'book' };
        const cancelled = await c.change(jane, cancel);
        expect(cancelled.result).toBe('cancelled');
        expect(await c.change(jane, cancel)).toEqual(cancelled);
        const asked = await c.janes(w, THU, '10:00', '10:30');
        const request: ChangeAppointmentInput = { appointment_id: asked, action: 'cancel', mode: 'request' };
        expect((await c.change(jane, request)).result).toBe('requested');
        expect((await c.change(jane, request)).result).toBe('requested');
        expect(await c.requests(asked)).toHaveLength(1);
      });

      test('refuses with not_verified when nobody was verified on the call (IN-5)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const jane = await c.inbound('call_ca_unverified', JANE_PHONE);
        expect(await refusal(c.change(jane, { appointment_id: appointment, action: 'cancel', mode: 'book' }))).toBe(
          'not_verified',
        );
        expect((await c.stored(appointment)).status).toBe('booked');
      });

      test('refuses with not_verified when someone other than the owner was verified, even by PIN (IN-5; Q21)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const john = await c.inbound('call_ca_not_owner', JOHN_PHONE);
        await c.driver.verifyOnCall(ORG_A, john.callId, w.john, 'pin');
        expect(await refusal(c.change(john, { appointment_id: appointment, action: 'cancel', mode: 'book' }))).toBe(
          'not_verified',
        );
      });

      test("refuses with not_verified when the owner has only a confirm_subject entry on an inbound call: the caller's word is never enough (IN-5; Q21)", async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const jane = await c.inbound('call_ca_word_only', JANE_PHONE);
        await c.driver.verifyOnCall(ORG_A, jane.callId, w.jane, 'confirm_subject');
        expect(await refusal(c.change(jane, { appointment_id: appointment, action: 'cancel', mode: 'book' }))).toBe(
          'not_verified',
        );
        expect((await c.stored(appointment)).status).toBe('booked');
      });

      test("a verification on another call doesn't count: it lasts only until its call ends (IN-5; Q21)", async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        await verifiedJane(c, w, 'call_ca_earlier');
        const later = await c.inbound('call_ca_later', JANE_PHONE);
        expect(await refusal(c.change(later, { appointment_id: appointment, action: 'cancel', mode: 'book' }))).toBe(
          'not_verified',
        );
      });

      test('refuses an appointment that does not exist with not_found (10.3)', async (c) => {
        const w = await c.setup();
        const jane = await verifiedJane(c, w, 'call_ca_unknown');
        expect(
          await refusal(c.change(jane, { appointment_id: 'apt_unknown_contract', action: 'cancel', mode: 'book' })),
        ).toBe('not_found');
      });

      test('refuses a slot ID findOpenings never gave, or one whose time has passed, with not_found (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, TODAY, [['10:00', '10:30']]);
        const appointment = await c.janes(w, THU, '10:00', '10:30');
        const before = await c.stored(appointment);
        const jane = await verifiedJane(c, w, 'call_ca_bad_slot');
        const today = nth(await c.slotsOn(jane, w.haircut, TODAY), 0);
        const moveTo = (slot: string): Promise<ChangeAppointmentOutput> =>
          c.change(jane, { appointment_id: appointment, action: 'reschedule', slot, mode: 'book' });
        expect(await refusal(moveTo('slot_unknown_contract'))).toBe('not_found');
        await c.driver.setNow(new Date(NOW.getTime() + 105 * MINUTE_MS));
        expect(await refusal(moveTo(today.id))).toBe('not_found');
        expect(await c.stored(appointment)).toEqual(before);
      });

      test('refuses a slot of another service with invalid_input (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.trim, w.alex, WED, [['09:00', '09:15']]);
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const jane = await verifiedJane(c, w, 'call_ca_other_service');
        const slot = nth(await c.slotsOn(jane, w.trim, WED), 0);
        expect(
          await refusal(
            c.change(jane, { appointment_id: appointment, action: 'reschedule', slot: slot.id, mode: 'book' }),
          ),
        ).toBe('invalid_input');
      });

      test('refuses a slot taken since findOpenings with conflict (10.3)', async (c) => {
        const w = await c.setup();
        await c.open(w.haircut, w.alex, WED, [['09:00', '09:30']]);
        const appointment = await c.janes(w, TUE, '10:00', '10:30');
        const before = await c.stored(appointment);
        const jane = await verifiedJane(c, w, 'call_ca_conflict');
        const slot = nth(await c.slotsOn(jane, w.haircut, WED), 0);
        const john = await c.inbound('call_ca_conflict_john', JOHN_PHONE);
        await c.book(john, { service: w.haircut, slot: slot.id, name: 'John Roe', mode: 'book' });
        expect(
          await refusal(
            c.change(jane, { appointment_id: appointment, action: 'reschedule', slot: slot.id, mode: 'book' }),
          ),
        ).toBe('conflict');
        expect(await c.stored(appointment)).toEqual(before);
      });

      test("on an outbound call, reaches only the task's subject: any other appointment is not_found (OUT-6)", async (c) => {
        const w = await c.setup();
        const other = await c.janes(w, TUE, '10:00', '10:30');
        const subject = await c.janes(w, WED, '10:00', '10:30');
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject });
        const call = await c.outbound('call_ca_outbound_other', task, JANE_PHONE);
        await c.driver.verifyOnCall(ORG_A, call.callId, w.jane, 'confirm_subject');
        expect(await refusal(c.change(call, { appointment_id: other, action: 'confirm', mode: 'book' }))).toBe(
          'not_found',
        );
        expect((await c.stored(other)).status).toBe('booked');
        expect((await c.change(call, { appointment_id: subject, action: 'confirm', mode: 'book' })).result).toBe(
          'confirmed',
        );
      });

      test('on an outbound call, refuses with not_verified until confirm_subject succeeded; a pin entry counts for nothing (OUT-6; 11.3)', async (c) => {
        const w = await c.setup();
        const subject = await c.janes(w, WED, '10:00', '10:30');
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject });
        const call = await c.outbound('call_ca_outbound_identity', task, JANE_PHONE);
        const confirm: ChangeAppointmentInput = { appointment_id: subject, action: 'confirm', mode: 'book' };
        expect(await refusal(c.change(call, confirm))).toBe('not_verified');
        await c.driver.verifyOnCall(ORG_A, call.callId, w.jane, 'pin');
        expect(await refusal(c.change(call, confirm))).toBe('not_verified');
        expect((await c.stored(subject)).status).toBe('booked');
        await c.driver.verifyOnCall(ORG_A, call.callId, w.jane, 'confirm_subject');
        expect(await c.change(call, confirm)).toEqual({ result: 'confirmed', reason: null });
      });
    });

    describe('get (10.4 Appointments)', () => {
      test('answers the appointment as stored, and null for one that does not exist (10.4)', async (c) => {
        const w = await c.setup();
        const appointment = await c.janes(w, TUE, '10:00', '10:30', { status: 'requested' });
        const record = await c.stored(appointment);
        expect(record).toMatchObject({
          id: appointment,
          contactId: w.jane,
          serviceId: w.haircut,
          staffId: w.alex,
          name: 'Jane Doe',
          status: 'requested',
        });
        expect(record.startsAt.toISOString()).toBe('2026-12-08T15:00:00.000Z');
        expect(record.endsAt.toISOString()).toBe('2026-12-08T15:30:00.000Z');
        expect(await c.get(ORG_A, 'apt_unknown_contract')).toBeNull();
      });
    });

    describe('tenant isolation (12; AGENTS.md)', () => {
      test("one organization never reaches another's services, slots or appointments (12)", async (c) => {
        const a = await c.setup();
        const b = await c.seedWorld(ORG_B, TORONTO);
        await c.open(b.haircut, b.alex, TUE, [['09:00', '09:30']], ORG_B);
        const janeB = await c.inbound('call_iso_b', JANE_PHONE, { orgId: ORG_B });
        const slotB = nth(await c.slotsOn(janeB, b.haircut, TUE), 0);
        const appointmentB = await c.driver.seedAppointment(ORG_B, {
          contact: b.jane,
          service: b.haircut,
          staff: b.alex,
          name: 'Jane Doe',
          date: TUE,
          start: '10:00',
          end: '10:30',
          status: 'booked',
        });
        const appointmentA = await c.janes(a, WED, '10:00', '10:30');
        const janeA = await c.inbound('call_iso_a', JANE_PHONE);
        await c.driver.verifyOnCall(ORG_A, janeA.callId, a.jane, 'pin');
        expect(await refusal(c.findOpenings(janeA, { service: b.haircut, date_from: TUE }))).toBe('not_found');
        expect(
          await refusal(c.book(janeA, { service: a.haircut, slot: slotB.id, name: 'Jane Doe', mode: 'book' })),
        ).toBe('not_found');
        expect(await c.get(ORG_A, appointmentB)).toBeNull();
        expect(await refusal(c.change(janeA, { appointment_id: appointmentB, action: 'cancel', mode: 'book' }))).toBe(
          'not_found',
        );
        expect(
          await refusal(
            c.change(janeA, { appointment_id: appointmentA, action: 'reschedule', slot: slotB.id, mode: 'book' }),
          ),
        ).toBe('not_found');
        expect((await c.findMine(janeA, {})).appointments.map((appointment) => appointment.id)).toEqual([appointmentA]);
        expect((await c.findMine(janeA, { name: 'Jane Doe', date: TUE })).appointments).toEqual([]);
        expect((await c.stored(appointmentB, ORG_B)).status).toBe('booked');
        expect((await c.findMine(janeB, {})).appointments.map((appointment) => appointment.id)).toEqual([appointmentB]);
        expect(
          (await c.book(janeB, { service: b.haircut, slot: slotB.id, name: 'Jane Doe', mode: 'book' })).status,
        ).toBe('booked');
      });
    });
  });
}

// CallerVerification -------------------------------------------------------------------------------

/** What every verification test starts from (`VerificationCase.setup`). */
interface VerificationWorld {
  /** Jane Doe, on JANE_PHONE, PIN JANE_PIN unless the test chose another. */
  jane: ContactId;
  /** John Roe, on JOHN_PHONE, PIN JOHN_PIN. */
  john: ContactId;
  /** Pat Smith, on PAT_PHONE, with no PIN on file. */
  pat: ContactId;
  janesAppointment: AppointmentId;
  johnsAppointment: AppointmentId;
}

class VerificationCase extends SuiteCalls {
  readonly subject: CallerVerification;
  readonly driver: CallerVerificationDriver;

  constructor(instance: SuiteInstance<CallerVerification, CallerVerificationDriver>) {
    super(instance.driver);
    this.subject = instance.subject;
    this.driver = instance.driver;
  }

  async setup(orgId: OrgId = ORG_A, janePin: string = JANE_PIN): Promise<VerificationWorld> {
    const d = this.driver;
    await d.setNow(NOW);
    const jane = await d.seedContact(orgId, { phone: JANE_PHONE, name: 'Jane Doe', pin: janePin });
    const john = await d.seedContact(orgId, { phone: JOHN_PHONE, name: 'John Roe', pin: JOHN_PIN });
    const pat = await d.seedContact(orgId, { phone: PAT_PHONE, name: 'Pat Smith', pin: null });
    return {
      jane,
      john,
      pat,
      janesAppointment: await d.seedAppointment(orgId, { contact: jane, name: 'Jane Doe' }),
      johnsAppointment: await d.seedAppointment(orgId, { contact: john, name: 'John Roe' }),
    };
  }

  async verify(ctx: CallContext, input: VerifyCallerInput): Promise<VerifyCallerOutput> {
    const output = await this.driver.inTransaction(ctx.orgId, (tx) => this.subject.verify(tx, ctx, input));
    return VerifyCallerOutputSchema.parse(output);
  }

  async keypad(ctx: CallContext, digits: string): Promise<VerifyCallerOutput> {
    const output = await this.driver.inTransaction(ctx.orgId, (tx) => this.subject.submitKeypad(tx, ctx, digits));
    return VerifyCallerOutputSchema.parse(output);
  }

  async state(orgId: OrgId, callId: CallId): Promise<CallVerificationState> {
    return this.driver.inTransaction(orgId, (tx) => this.subject.state(tx, callId));
  }

  /** Each contact verified on the call, in order, with the method. */
  async verifiedOn(orgId: OrgId, callId: CallId): Promise<Array<[ContactId, VerifyCallerMethod]>> {
    return (await this.state(orgId, callId)).verified.map((entry) => [entry.contactId, entry.method]);
  }

  /** One wrong entry of the contact's PIN, on a call of its own from the contact's number. */
  async wrongPin(callId: CallId, phone: E164, digits: string): Promise<VerifyCallerOutput> {
    const call = await this.inbound(callId, phone);
    await this.verify(call, { method: 'pin' });
    return this.keypad(call, digits);
  }

  async codes(orgId: OrgId = ORG_A): Promise<readonly CallerVerificationSuiteText[]> {
    return this.driver.codesSent(orgId);
  }

  /** The code most recently texted, which the test knows was sent. */
  async lastCode(orgId: OrgId = ORG_A): Promise<CallerVerificationSuiteText> {
    return last(await this.codes(orgId));
  }
}

/** A code that isn't `code`: the same length, all zeros, or all ones when the code is zeros. */
function wrongCode(code: string): string {
  const zeros = '0'.repeat(code.length);
  return code === zeros ? '1'.repeat(code.length) : zeros;
}

/**
 * The CallerVerification contract (W1-APPT; 10.3 verifyCaller, 10.2 keypad, IN-5, OUT-6, 11.3; Q21),
 * for `subject`.
 */
export function callerVerificationContract(subject: string, options: CallerVerificationContractOptions): void {
  const test = register(options.create, (instance) => new VerificationCase(instance));
  const attempts = options.attemptsPerCall;
  const fresh = (callId: CallId): CallVerificationState => ({
    callId,
    verified: [],
    subjectConfirmed: false,
    pending: null,
    attemptsLeft: attempts,
  });

  describe(`CallerVerification contract: ${subject}`, () => {
    it('is run with at least 2 attempts per call (CallerVerificationOptions)', () => {
      expect(Number.isInteger(attempts) && attempts >= 2).toBe(true);
    });

    describe('state (10.3; Q21)', () => {
      test('a call that verified nothing has an empty state with every attempt left (10.3)', async (c) => {
        await c.setup();
        expect(await c.state(ORG_A, 'call_vs_nothing')).toEqual(fresh('call_vs_nothing'));
      });
    });

    describe('pin and the keypad (10.3; 10.2; IN-5)', () => {
      test("pin starts a keypad check for the contact on the caller's number: awaiting_keypad (10.3; Q21)", async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_vp_start', JANE_PHONE);
        expect(await c.verify(jane, { method: 'pin' })).toEqual({
          status: 'awaiting_keypad',
          attempts_left: attempts - 1,
        });
        const state = await c.state(ORG_A, jane.callId);
        expect(state.pending).toMatchObject({ method: 'pin', contactId: w.jane });
        expect(state.verified).toEqual([]);
        expect(state.attemptsLeft).toBe(attempts - 1);
      });

      test('the right PIN typed on the keypad verifies the contact (10.2; IN-5)', async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_vp_right', JANE_PHONE);
        await c.verify(jane, { method: 'pin' });
        expect(await c.keypad(jane, JANE_PIN)).toEqual({ status: 'verified', attempts_left: attempts - 1 });
        expect(await c.verifiedOn(ORG_A, jane.callId)).toEqual([[w.jane, 'pin']]);
        expect((await c.state(ORG_A, jane.callId)).pending).toBeNull();
      });

      test('a wrong PIN answers not_verified and ends the keypad check (10.2; IN-5)', async (c) => {
        await c.setup();
        const jane = await c.inbound('call_vp_wrong', JANE_PHONE);
        await c.verify(jane, { method: 'pin' });
        expect(await c.keypad(jane, JOHN_PIN)).toEqual({ status: 'not_verified', attempts_left: attempts - 1 });
        const state = await c.state(ORG_A, jane.callId);
        expect(state.verified).toEqual([]);
        expect(state.pending).toBeNull();
        expect(await refusal(c.keypad(jane, JANE_PIN))).toBe('conflict');
      });

      test('nothing typed before the runner stopped waiting answers not_verified (10.2)', async (c) => {
        await c.setup();
        const jane = await c.inbound('call_vp_nothing', JANE_PHONE);
        await c.verify(jane, { method: 'pin' });
        expect((await c.keypad(jane, '')).status).toBe('not_verified');
        expect(await c.verifiedOn(ORG_A, jane.callId)).toEqual([]);
      });

      test('submitKeypad with no keypad check waiting is refused with conflict (10.2)', async (c) => {
        await c.setup();
        const idle = await c.inbound('call_vp_idle', JANE_PHONE);
        expect(await refusal(c.keypad(idle, JANE_PIN))).toBe('conflict');
        const texting = await c.inbound('call_vp_texting', JANE_PHONE);
        await c.verify(texting, { method: 'text_code' });
        expect(await refusal(c.keypad(texting, JANE_PIN))).toBe('conflict');
      });

      test('submitKeypad refuses any character but 0–9 with invalid_input (10.2)', async (c) => {
        await c.setup();
        const entries = ['24#8', '2468#', '12*4', ' 2468', '٢٤٦٨'];
        for (const [index, digits] of entries.entries()) {
          const jane = await c.inbound(`call_vp_chars_${index}`, JANE_PHONE);
          await c.verify(jane, { method: 'pin' });
          expect(await refusal(c.keypad(jane, digits))).toBe('invalid_input');
        }
      });

      test('a PIN passed as value is refused with invalid_input and verifies nothing: a PIN is typed, never said (10.2; Q21)', async (c) => {
        await c.setup();
        const jane = await c.inbound('call_vp_said', JANE_PHONE);
        const input: VerifyCallerInput = { method: 'pin', value: JANE_PIN };
        expect(await refusal(c.verify(jane, input))).toBe('invalid_input');
        expect(await c.state(ORG_A, jane.callId)).toEqual(fresh(jane.callId));
      });

      test('pin is refused with not_allowed for a contact with no PIN on file (10.3)', async (c) => {
        await c.setup();
        const pat = await c.inbound('call_vp_no_pin', PAT_PHONE);
        expect(await refusal(c.verify(pat, { method: 'pin' }))).toBe('not_allowed');
        expect(await c.state(ORG_A, pat.callId)).toEqual(fresh(pat.callId));
      });

      test("pin is refused with not_allowed, using no attempt, on a call whose engine doesn't report key presses (ctx.keypad false); text_code still works (10.3; 4.1)", async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_vp_no_keypad', JANE_PHONE, { keypad: false });
        expect(await refusal(c.verify(jane, { method: 'pin' }))).toBe('not_allowed');
        expect(await refusal(c.verify(jane, { method: 'pin', appointment_id: w.janesAppointment }))).toBe(
          'not_allowed',
        );
        expect(await c.state(ORG_A, jane.callId)).toEqual(fresh(jane.callId));
        expect(await c.verify(jane, { method: 'text_code' })).toEqual({
          status: 'code_sent',
          attempts_left: attempts - 1,
        });
      });

      test("with appointment_id, the PIN checked is the appointment owner's (Q21)", async (c) => {
        const w = await c.setup();
        const john = await c.inbound('call_vp_owner', JOHN_PHONE);
        await c.verify(john, { method: 'pin', appointment_id: w.janesAppointment });
        expect((await c.state(ORG_A, john.callId)).pending).toMatchObject({ method: 'pin', contactId: w.jane });
        expect((await c.keypad(john, JOHN_PIN)).status).toBe('not_verified');
        await c.verify(john, { method: 'pin', appointment_id: w.janesAppointment });
        expect((await c.keypad(john, JANE_PIN)).status).toBe('verified');
        expect(await c.verifiedOn(ORG_A, john.callId)).toEqual([[w.jane, 'pin']]);
      });
    });

    describe('text_code (10.3; IN-5)', () => {
      test("text_code texts a code to the contact's number on file: code_sent (10.3; Q21)", async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_vt_send', JANE_PHONE);
        expect(await c.verify(jane, { method: 'text_code' })).toEqual({
          status: 'code_sent',
          attempts_left: attempts - 1,
        });
        const codes = await c.codes();
        expect(codes).toHaveLength(1);
        expect(nth(codes, 0).to).toBe(JANE_PHONE);
        expect((await c.state(ORG_A, jane.callId)).pending).toMatchObject({ method: 'text_code', contactId: w.jane });
      });

      test('the code read back verifies the contact, and checking it uses no attempt (10.3)', async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_vt_right', JANE_PHONE);
        await c.verify(jane, { method: 'text_code' });
        const { code } = await c.lastCode();
        expect(await c.verify(jane, { method: 'text_code', value: code })).toEqual({
          status: 'verified',
          attempts_left: attempts - 1,
        });
        expect(await c.verifiedOn(ORG_A, jane.callId)).toEqual([[w.jane, 'text_code']]);
        expect((await c.state(ORG_A, jane.callId)).pending).toBeNull();
      });

      test('a wrong code answers not_verified, and the code is spent either way (10.3)', async (c) => {
        await c.setup();
        const jane = await c.inbound('call_vt_wrong', JANE_PHONE);
        await c.verify(jane, { method: 'text_code' });
        const { code } = await c.lastCode();
        expect(await c.verify(jane, { method: 'text_code', value: wrongCode(code) })).toEqual({
          status: 'not_verified',
          attempts_left: attempts - 1,
        });
        expect((await c.state(ORG_A, jane.callId)).pending).toBeNull();
        expect(await refusal(c.verify(jane, { method: 'text_code', value: code }))).toBe('invalid_input');
        expect(await c.verifiedOn(ORG_A, jane.callId)).toEqual([]);
      });

      test('a new code replaces the one texted before it (10.3)', async (c) => {
        await c.setup();
        const jane = await c.inbound('call_vt_replace', JANE_PHONE);
        await c.verify(jane, { method: 'text_code' });
        await c.verify(jane, { method: 'text_code' });
        const codes = await c.codes();
        expect(codes).toHaveLength(2);
        const [first, second] = [nth(codes, 0).code, nth(codes, 1).code];
        const answer = await c.verify(jane, { method: 'text_code', value: first });
        expect(answer.status).toBe(first === second ? 'verified' : 'not_verified');
      });

      test('text_code with a value while no code is waiting is refused with invalid_input (10.3)', async (c) => {
        await c.setup();
        const jane = await c.inbound('call_vt_none', JANE_PHONE);
        expect(await refusal(c.verify(jane, { method: 'text_code', value: '123456' }))).toBe('invalid_input');
        expect(await c.state(ORG_A, jane.callId)).toEqual(fresh(jane.callId));
      });

      test('a code texted for one contact never verifies another (10.3; Q21)', async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_vt_other_contact', JANE_PHONE);
        await c.verify(jane, { method: 'text_code', appointment_id: w.johnsAppointment });
        const { code, to } = await c.lastCode();
        expect(to).toBe(JOHN_PHONE);
        expect(await refusal(c.verify(jane, { method: 'text_code', value: code }))).toBe('invalid_input');
        expect(await c.verifiedOn(ORG_A, jane.callId)).toEqual([]);
      });

      test("with appointment_id, verifies the appointment's owner: the code goes to their number on file, not the caller's (Q21)", async (c) => {
        const w = await c.setup();
        const caller = await c.inbound('call_vt_owner', NEW_PHONE);
        expect((await c.verify(caller, { method: 'text_code', appointment_id: w.janesAppointment })).status).toBe(
          'code_sent',
        );
        const { code, to } = await c.lastCode();
        expect(to).toBe(JANE_PHONE);
        expect(
          (await c.verify(caller, { method: 'text_code', appointment_id: w.janesAppointment, value: code })).status,
        ).toBe('verified');
        expect(await c.verifiedOn(ORG_A, caller.callId)).toEqual([[w.jane, 'text_code']]);
      });
    });

    describe('attempts per call (QUESTIONS.md Q131)', () => {
      test('each pin or text_code start uses one attempt; with none left a start answers not_verified with 0 and texts nothing (QUESTIONS.md Q131)', async (c) => {
        await c.setup();
        const jane = await c.inbound('call_va_spend', JANE_PHONE);
        for (let used = 1; used <= attempts; used += 1) {
          const method = used % 2 === 1 ? 'text_code' : 'pin';
          expect((await c.verify(jane, { method })).attempts_left).toBe(attempts - used);
        }
        const texted = (await c.codes()).length;
        expect(await c.verify(jane, { method: 'text_code' })).toEqual({ status: 'not_verified', attempts_left: 0 });
        expect(await c.verify(jane, { method: 'pin' })).toEqual({ status: 'not_verified', attempts_left: 0 });
        expect(await c.codes()).toHaveLength(texted);
        expect((await c.state(ORG_A, jane.callId)).attemptsLeft).toBe(0);
      });

      test('attempts are counted per call: a new call has them all (QUESTIONS.md Q131; Q21)', async (c) => {
        await c.setup();
        const first = await c.inbound('call_va_first', JANE_PHONE);
        for (let used = 1; used <= attempts; used += 1) await c.verify(first, { method: 'pin' });
        const second = await c.inbound('call_va_second', JANE_PHONE);
        expect(await c.verify(second, { method: 'pin' })).toEqual({
          status: 'awaiting_keypad',
          attempts_left: attempts - 1,
        });
      });

      test('a contact already verified on the call answers verified without a new check or attempt (10.3)', async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_va_again', JANE_PHONE);
        await c.verify(jane, { method: 'pin' });
        await c.keypad(jane, JANE_PIN);
        expect(await c.verify(jane, { method: 'text_code' })).toEqual({
          status: 'verified',
          attempts_left: attempts - 1,
        });
        expect(await c.verify(jane, { method: 'pin', appointment_id: w.janesAppointment })).toEqual({
          status: 'verified',
          attempts_left: attempts - 1,
        });
        expect(await c.codes()).toHaveLength(0);
        expect((await c.state(ORG_A, jane.callId)).pending).toBeNull();
      });

      test('starting another check replaces the one waiting (10.3)', async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_va_replace', JANE_PHONE);
        await c.verify(jane, { method: 'pin' });
        await c.verify(jane, { method: 'text_code' });
        expect((await c.state(ORG_A, jane.callId)).pending).toMatchObject({ method: 'text_code', contactId: w.jane });
        expect(await refusal(c.keypad(jane, JANE_PIN))).toBe('conflict');
      });
    });

    describe('limits across calls (QUESTIONS.md Q239)', () => {
      const LOCK_AFTER = CALLER_VERIFICATION.PIN_LOCK_AFTER_WRONG_ENTRIES;
      const CODES = CALLER_VERIFICATION.TEXT_CODES_PER_CONTACT;
      const WINDOW_MS = CALLER_VERIFICATION.TEXT_CODES_WINDOW_MS;
      /** Wrong entries of Jane's PIN, each on a call of its own. */
      const wrongEntries = async (c: VerificationCase, prefix: string, count: number): Promise<void> => {
        for (let entry = 1; entry <= count; entry += 1) {
          expect((await c.wrongPin(`${prefix}_${entry}`, JANE_PHONE, JOHN_PIN)).status).toBe('not_verified');
        }
      };

      test('a PIN locks after the wrong entries in a row the constant allows, counted over all calls: pin is then refused with not_allowed, using no attempt, and text_code still works (CALLER_VERIFICATION)', async (c) => {
        const w = await c.setup();
        await wrongEntries(c, 'call_vl_lock', LOCK_AFTER - 1);
        const before = await c.inbound('call_vl_lock_before', JANE_PHONE);
        expect((await c.verify(before, { method: 'pin' })).status).toBe('awaiting_keypad');
        expect((await c.keypad(before, JOHN_PIN)).status).toBe('not_verified');
        const locked = await c.inbound('call_vl_locked', JANE_PHONE);
        expect(await refusal(c.verify(locked, { method: 'pin' }))).toBe('not_allowed');
        expect(await refusal(c.verify(locked, { method: 'pin', appointment_id: w.janesAppointment }))).toBe(
          'not_allowed',
        );
        expect(await c.state(ORG_A, locked.callId)).toEqual(fresh(locked.callId));
        expect((await c.verify(locked, { method: 'text_code' })).status).toBe('code_sent');
      });

      test("the lock is the contact's: a caller on another number is refused the same check, and another contact's PIN still works (CALLER_VERIFICATION)", async (c) => {
        const w = await c.setup();
        for (let entry = 1; entry <= LOCK_AFTER; entry += 1) {
          const caller = await c.inbound(`call_vl_other_${entry}`, NEW_PHONE);
          await c.verify(caller, { method: 'pin', appointment_id: w.janesAppointment });
          await c.keypad(caller, JOHN_PIN);
        }
        const jane = await c.inbound('call_vl_owner', JANE_PHONE);
        expect(await refusal(c.verify(jane, { method: 'pin' }))).toBe('not_allowed');
        const john = await c.inbound('call_vl_john', JOHN_PHONE);
        await c.verify(john, { method: 'pin' });
        expect((await c.keypad(john, JOHN_PIN)).status).toBe('verified');
      });

      test('the right PIN clears the count, and an empty entry is not counted (CALLER_VERIFICATION)', async (c) => {
        await c.setup();
        await wrongEntries(c, 'call_vl_reset_a', LOCK_AFTER - 1);
        expect((await c.wrongPin('call_vl_reset_empty', JANE_PHONE, '')).status).toBe('not_verified');
        expect((await c.wrongPin('call_vl_reset_right', JANE_PHONE, JANE_PIN)).status).toBe('verified');
        await wrongEntries(c, 'call_vl_reset_b', LOCK_AFTER - 1);
        expect((await c.wrongPin('call_vl_reset_again', JANE_PHONE, JANE_PIN)).status).toBe('verified');
      });

      test('a keypad check started before the PIN locked answers not_verified even for the right PIN (CALLER_VERIFICATION)', async (c) => {
        await c.setup();
        const waiting = await c.inbound('call_vl_waiting', JANE_PHONE);
        await c.verify(waiting, { method: 'pin' });
        await wrongEntries(c, 'call_vl_meanwhile', LOCK_AFTER);
        expect((await c.keypad(waiting, JANE_PIN)).status).toBe('not_verified');
        expect(await c.verifiedOn(ORG_A, waiting.callId)).toEqual([]);
      });

      test('a locked PIN stays locked as time passes, until the staff set a new one, which unlocks it (CALLER_VERIFICATION)', async (c) => {
        const w = await c.setup();
        await wrongEntries(c, 'call_vl_unlock', LOCK_AFTER);
        await c.driver.setNow(new Date(NOW.getTime() + 2 * WINDOW_MS));
        const still = await c.inbound('call_vl_still', JANE_PHONE);
        expect(await refusal(c.verify(still, { method: 'pin' }))).toBe('not_allowed');
        await c.driver.setPin(ORG_A, w.jane, JOHN_PIN);
        const after = await c.inbound('call_vl_after', JANE_PHONE);
        await c.verify(after, { method: 'pin' });
        expect((await c.keypad(after, JOHN_PIN)).status).toBe('verified');
      });

      test('at most the codes per contact the constant allows are texted in the window, over all calls: the next start is refused with unavailable, uses no attempt and texts nothing (CALLER_VERIFICATION)', async (c) => {
        const w = await c.setup();
        for (let sent = 1; sent <= CODES; sent += 1) {
          // Half the calls come from a number the organization doesn't know.
          const call = await c.inbound(`call_vc_cap_${sent}`, sent % 2 === 0 ? NEW_PHONE : JANE_PHONE);
          const answer = await c.verify(call, { method: 'text_code', appointment_id: w.janesAppointment });
          expect(answer.status).toBe('code_sent');
        }
        const next = await c.inbound('call_vc_capped', JANE_PHONE);
        expect(await refusal(c.verify(next, { method: 'text_code' }))).toBe('unavailable');
        expect(await c.state(ORG_A, next.callId)).toEqual(fresh(next.callId));
        expect(await c.codes()).toHaveLength(CODES);
        // The cap is the contact's: John still gets a code, and Jane can still use her PIN.
        const john = await c.inbound('call_vc_cap_john', JOHN_PHONE);
        expect((await c.verify(john, { method: 'text_code' })).status).toBe('code_sent');
        expect((await c.verify(next, { method: 'pin' })).status).toBe('awaiting_keypad');
      });

      test('a code texted before the window no longer counts (CALLER_VERIFICATION.TEXT_CODES_WINDOW_MS)', async (c) => {
        await c.setup();
        for (let sent = 1; sent <= CODES; sent += 1) {
          const call = await c.inbound(`call_vc_window_${sent}`, JANE_PHONE);
          await c.verify(call, { method: 'text_code' });
        }
        await c.driver.setNow(new Date(NOW.getTime() + WINDOW_MS - MINUTE_MS));
        const early = await c.inbound('call_vc_window_early', JANE_PHONE);
        expect(await refusal(c.verify(early, { method: 'text_code' }))).toBe('unavailable');
        await c.driver.setNow(new Date(NOW.getTime() + WINDOW_MS));
        const late = await c.inbound('call_vc_window_late', JANE_PHONE);
        expect((await c.verify(late, { method: 'text_code' })).status).toBe('code_sent');
      });

      test('no code is texted to a contact who opted out: not_allowed, using no attempt; pin still works (ConsentService.optedOut; 11.2)', async (c) => {
        const w = await c.setup();
        await c.driver.optOut(ORG_A, JANE_PHONE);
        const jane = await c.inbound('call_vc_opted_out', JANE_PHONE);
        expect(await refusal(c.verify(jane, { method: 'text_code' }))).toBe('not_allowed');
        const other = await c.inbound('call_vc_opted_out_other', NEW_PHONE);
        expect(await refusal(c.verify(other, { method: 'text_code', appointment_id: w.janesAppointment }))).toBe(
          'not_allowed',
        );
        expect(await c.state(ORG_A, jane.callId)).toEqual(fresh(jane.callId));
        expect(await c.codes()).toHaveLength(0);
        await c.verify(jane, { method: 'pin' });
        expect((await c.keypad(jane, JANE_PIN)).status).toBe('verified');
        const john = await c.inbound('call_vc_opted_out_john', JOHN_PHONE);
        expect((await c.verify(john, { method: 'text_code' })).status).toBe('code_sent');
      });

      test('no code is texted to a number on file that the outbound number guard refuses, outside Canada and the US or premium-rate: not_allowed, using no attempt (11.2 step 2; NUMBER_GUARD)', async (c) => {
        await c.setup();
        const refused: E164[] = [
          '+442079460018', // outside the North American plan
          '+18765550101', // in the plan, outside Canada and the US
          '+19005550101', // the 900 area code
          '+15149765501', // the 976 premium exchange
        ];
        for (const [index, phone] of refused.entries()) {
          const contact = await c.driver.seedContact(ORG_A, { phone, name: `Caller ${index}`, pin: null });
          const appointment = await c.driver.seedAppointment(ORG_A, { contact, name: `Caller ${index}` });
          const own = await c.inbound(`call_vc_guard_own_${index}`, phone);
          expect(await refusal(c.verify(own, { method: 'text_code' }))).toBe('not_allowed');
          expect(await c.state(ORG_A, own.callId)).toEqual(fresh(own.callId));
          const other = await c.inbound(`call_vc_guard_other_${index}`, JANE_PHONE);
          expect(await refusal(c.verify(other, { method: 'text_code', appointment_id: appointment }))).toBe(
            'not_allowed',
          );
        }
        expect(await c.codes()).toHaveLength(0);
      });

      test("no code is texted when the organization's limits refuse a text segment: unavailable, using no attempt, and allowed again once they allow it (BillingLimits.checkUse; QUESTIONS.md Q237)", async (c) => {
        await c.setup();
        const jane = await c.inbound('call_vc_limits', JANE_PHONE);
        for (const reason of ['suspended', 'allowance_used', 'cap_reached'] as const) {
          await c.driver.refuseTexts(ORG_A, reason);
          expect(await refusal(c.verify(jane, { method: 'text_code' }))).toBe('unavailable');
        }
        expect(await c.state(ORG_A, jane.callId)).toEqual(fresh(jane.callId));
        expect(await c.codes()).toHaveLength(0);
        await c.driver.refuseTexts(ORG_A, null);
        expect((await c.verify(jane, { method: 'text_code' })).status).toBe('code_sent');
      });

      test('checking a code already texted is never refused by these limits (CALLER_VERIFICATION)', async (c) => {
        const w = await c.setup();
        const jane = await c.inbound('call_vc_check', JANE_PHONE);
        await c.verify(jane, { method: 'text_code' });
        const { code } = await c.lastCode();
        await c.driver.optOut(ORG_A, JANE_PHONE);
        await c.driver.refuseTexts(ORG_A, 'suspended');
        expect((await c.verify(jane, { method: 'text_code', value: code })).status).toBe('verified');
        expect(await c.verifiedOn(ORG_A, jane.callId)).toEqual([[w.jane, 'text_code']]);
      });
    });

    describe('who is verified, and how (10.3; Q21)', () => {
      test('a method the direction does not accept is refused with not_allowed (10.3; Q21: VERIFY_CALLER_METHODS)', async (c) => {
        const w = await c.setup();
        const inbound = await c.inbound('call_vw_inbound', JANE_PHONE);
        expect(await refusal(c.verify(inbound, { method: 'confirm_subject', value: 'Yes, that is me.' }))).toBe(
          'not_allowed',
        );
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject: w.janesAppointment });
        const outbound = await c.outbound('call_vw_outbound', task, JANE_PHONE);
        expect(await refusal(c.verify(outbound, { method: 'pin' }))).toBe('not_allowed');
        expect(await refusal(c.verify(outbound, { method: 'text_code' }))).toBe('not_allowed');
        expect(await c.codes()).toHaveLength(0);
      });

      test('inbound without appointment_id, a withheld number or one no contact has is not_found (Q21)', async (c) => {
        await c.setup();
        const withheld = await c.inbound('call_vw_withheld', null);
        expect(await refusal(c.verify(withheld, { method: 'pin' }))).toBe('not_found');
        expect(await refusal(c.verify(withheld, { method: 'text_code' }))).toBe('not_found');
        const stranger = await c.inbound('call_vw_stranger', NEW_PHONE);
        expect(await refusal(c.verify(stranger, { method: 'text_code' }))).toBe('not_found');
        expect(await c.codes()).toHaveLength(0);
      });

      test('an appointment that does not exist is not_found (10.3)', async (c) => {
        await c.setup();
        const jane = await c.inbound('call_vw_unknown', JANE_PHONE);
        expect(await refusal(c.verify(jane, { method: 'text_code', appointment_id: 'apt_unknown_contract' }))).toBe(
          'not_found',
        );
      });

      test("confirm_subject on an outbound call verifies the task's contact, meets the identity rule and keeps the person's words as the proof, using no attempt (OUT-6; 11.3; QUESTIONS.md Q134)", async (c) => {
        const w = await c.setup();
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject: w.janesAppointment });
        const call = await c.outbound('call_vw_confirm', task, JANE_PHONE);
        const words = 'Yes, this is Jane Doe speaking.';
        expect(await c.driver.subjectProof(ORG_A, call.callId)).toBeNull();
        expect(await c.verify(call, { method: 'confirm_subject', value: words })).toEqual({
          status: 'verified',
          attempts_left: attempts,
        });
        const state = await c.state(ORG_A, call.callId);
        expect(state.subjectConfirmed).toBe(true);
        expect(await c.verifiedOn(ORG_A, call.callId)).toEqual([[w.jane, 'confirm_subject']]);
        expect(await c.driver.subjectProof(ORG_A, call.callId)).toBe(words);
      });

      test('confirm_subject again on the call answers verified without a new check, and keeps the first words as the proof (10.3; verify)', async (c) => {
        const w = await c.setup();
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject: w.janesAppointment });
        const call = await c.outbound('call_vw_confirm_again', task, JANE_PHONE);
        const words = 'Yes, this is Jane Doe speaking.';
        await c.verify(call, { method: 'confirm_subject', value: words });
        expect(await c.verify(call, { method: 'confirm_subject', value: 'Yes.' })).toEqual({
          status: 'verified',
          attempts_left: attempts,
        });
        expect(await c.verifiedOn(ORG_A, call.callId)).toEqual([[w.jane, 'confirm_subject']]);
        expect(await c.driver.subjectProof(ORG_A, call.callId)).toBe(words);
      });

      test("confirm_subject verifies the task's contact also when the task is about no appointment (OUT-6; Q21)", async (c) => {
        const w = await c.setup();
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.john, subject: null });
        const call = await c.outbound('call_vw_callback', task, JOHN_PHONE);
        expect((await c.verify(call, { method: 'confirm_subject', value: 'Speaking, this is John.' })).status).toBe(
          'verified',
        );
        expect(await c.verifiedOn(ORG_A, call.callId)).toEqual([[w.john, 'confirm_subject']]);
      });

      test('confirm_subject without value is refused with invalid_input (10.3)', async (c) => {
        const w = await c.setup();
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject: w.janesAppointment });
        const call = await c.outbound('call_vw_no_words', task, JANE_PHONE);
        expect(await refusal(c.verify(call, { method: 'confirm_subject' }))).toBe('invalid_input');
        expect(await c.state(ORG_A, call.callId)).toEqual(fresh(call.callId));
        expect(await c.driver.subjectProof(ORG_A, call.callId)).toBeNull();
      });

      test("on an outbound call, an appointment other than the task's subject is not_found (OUT-6)", async (c) => {
        const w = await c.setup();
        const task = await c.driver.seedOutboundTask(ORG_A, { contact: w.jane, subject: w.janesAppointment });
        const call = await c.outbound('call_vw_other_subject', task, JANE_PHONE);
        const words = 'Yes, it is me.';
        expect(
          await refusal(
            c.verify(call, { method: 'confirm_subject', value: words, appointment_id: w.johnsAppointment }),
          ),
        ).toBe('not_found');
        expect((await c.state(ORG_A, call.callId)).subjectConfirmed).toBe(false);
        expect(await c.driver.subjectProof(ORG_A, call.callId)).toBeNull();
        expect(
          (await c.verify(call, { method: 'confirm_subject', value: words, appointment_id: w.janesAppointment }))
            .status,
        ).toBe('verified');
      });
    });

    describe('tenant isolation (12; AGENTS.md)', () => {
      test("one organization never reaches another's contacts, appointments or calls (12)", async (c) => {
        const a = await c.setup();
        const b = await c.setup(ORG_B, '9753');
        expect(
          await refusal(
            c.verify(await c.inbound('call_iso_appointment', JANE_PHONE), {
              method: 'text_code',
              appointment_id: b.janesAppointment,
            }),
          ),
        ).toBe('not_found');
        const janeA = await c.inbound('call_iso_keypad_a', JANE_PHONE);
        await c.verify(janeA, { method: 'pin' });
        expect((await c.state(ORG_A, janeA.callId)).pending).toMatchObject({ method: 'pin', contactId: a.jane });
        expect(await c.state(ORG_B, janeA.callId)).toEqual(fresh(janeA.callId));
        const sameCallInB: CallContext = { ...janeA, orgId: ORG_B };
        expect(await refusal(c.keypad(sameCallInB, JANE_PIN))).toBe('conflict');
        expect((await c.keypad(janeA, '9753')).status).toBe('not_verified');
        const janeB = await c.inbound('call_iso_keypad_b', JANE_PHONE, { orgId: ORG_B });
        await c.verify(janeB, { method: 'pin' });
        expect((await c.keypad(janeB, '9753')).status).toBe('verified');
        expect(await c.verifiedOn(ORG_B, janeB.callId)).toEqual([[b.jane, 'pin']]);
        expect(await c.verifiedOn(ORG_A, janeB.callId)).toEqual([]);
        expect(await c.codes(ORG_B)).toHaveLength(0);
        const taskA = await c.driver.seedOutboundTask(ORG_A, { contact: a.jane, subject: a.janesAppointment });
        const outboundA = await c.outbound('call_iso_confirm', taskA, JANE_PHONE);
        await c.verify(outboundA, { method: 'confirm_subject', value: 'Yes, Jane here.' });
        expect(await c.state(ORG_B, outboundA.callId)).toEqual(fresh(outboundA.callId));
        expect(await c.driver.subjectProof(ORG_B, outboundA.callId)).toBeNull();
      });
    });
  });
}
