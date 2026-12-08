// Fakes of AppointmentService and CallerVerification (W1-APPT; 10.3, IN-3, IN-5, OUT-6, 11.3;
// QUESTIONS.md Q21, Q22): what W1-TOOLS, W1-RUN and the other domains receive in their tests in place
// of W1-APPT's services. They are not vendor fakes, so phase 0 doesn't replace them.
//
// In memory and deterministic: IDs and texted codes come from counters, nothing runs on a timer, and
// time is the book's clock. Everything is kept per organization (`tx.orgId`), so the fakes also prove
// tenant isolation (12): another organization's service, slot, contact, appointment, task or call
// doesn't exist for them.
//
// Both fakes read one FakeAppointmentBook, which holds what the interfaces can't create: each
// organization's time zone, its services and their booking, staff, openings, contacts with their
// numbers and PINs, appointments, and the tasks outbound calls run for. Wire them over the same book:
//
//   const book = new FakeAppointmentBook({ now });
//   const verification = new FakeCallerVerification({ book, attemptsPerCall: 3 });
//   const appointments = new FakeAppointmentService({ book, verification });

import {
  type AppointmentId,
  type CallContext,
  type CallId,
  type CallTaskId,
  type ContactId,
  type Direction,
  type E164,
  E164Schema,
  type LocalDate,
  LocalDateSchema,
  type LocalTime,
  LocalTimeSchema,
  type OrgId,
  type OrgTransaction,
  type PaidBy,
  type ServiceId,
  type StaffId,
  type TimeZone,
  TimeZoneSchema,
} from '../common.ts';
import { CALLER_VERIFICATION, FIND_OPENINGS_MAX_SLOTS } from '../constants.ts';
import {
  type AppointmentChangeRequest,
  type AppointmentRecord,
  type AppointmentService,
  type AppointmentStatus,
  CallerPinSchema,
  type CallerVerification,
  type CallerVerificationOptions,
  type CallVerificationState,
  type PendingVerification,
  type VerifiedContact,
} from '../domains/appointments.ts';
import type { BillingLimits } from '../domains/billing-limits.ts';
import type { ConsentService } from '../domains/consent.ts';
import { DomainError } from '../domains/errors.ts';
import type { NumberGuard } from '../domains/rules.ts';
import type { CallTaskSubject } from '../domains/tasks.ts';
import {
  type BookAppointmentInput,
  type BookAppointmentOutput,
  type ChangeAppointmentInput,
  type ChangeAppointmentOutput,
  type FindMyAppointmentInput,
  type FindMyAppointmentOutput,
  type FindOpeningsInput,
  type FindOpeningsOutput,
  type ServiceBooking,
  type ToolAppointment,
  type ToolSlot,
  VERIFY_CALLER_METHODS,
  type VerifyCallerInput,
  type VerifyCallerMethod,
  type VerifyCallerOutput,
  verifyMethodAllowed,
  weekdayOf,
} from '../tools.ts';
import { referenceNumberGuard } from './rules.ts';

/** Where the book's default clock stands still: Monday 5 January 2026, 09:00 in Toronto. */
const FAKE_APPOINTMENTS_EPOCH_MS = Date.UTC(2026, 0, 5, 14);
/** An organization's time zone until a test sets one (8 `orgs.timezone`). */
const FAKE_APPOINTMENTS_TIME_ZONE = 'America/Toronto';
/** How many days findOpenings searches without `date_to`, `date_from` included (10.3 leaves it to us). */
const FAKE_SEARCH_HORIZON_DAYS = 60;
const DAY_MS = 86_400_000;

// The book: what the interfaces can't create -----------------------------------------------------

/** What FakeAppointmentBook takes (README "Fakes": a clock wherever time matters; 8 `orgs.timezone`). */
export interface FakeAppointmentBookOptions {
  /** The clock both fakes read. Default: stopped at Monday 5 January 2026, 09:00 in Toronto. */
  now?: () => Date;
  /**
   * The time zone of an organization no test set one for (8 `orgs.timezone`). Default America/Toronto,
   * where FakeKnowledgeService's is UTC: a test that wires both sets the organization's zone in each.
   */
  defaultTimeZone?: TimeZone;
}

/**
 * Open slots of one service on one day (8 `availability_rules`; 10.3 findOpenings), as wall-clock
 * times in the organization's time zone (QUESTIONS.md Q22). Any times are taken, the night the clocks
 * change included, as availability rules would give them; findOpenings offers only the slots
 * ToolSlotSchema allows, and the others' IDs are unknown to the tools.
 */
export interface FakeAppointmentOpenings {
  service: ServiceId;
  /** Who the slots are with; null or absent when it doesn't matter. */
  staff?: StaffId | null;
  /** The day, in the organization's time zone. */
  date: LocalDate;
  /** Each slot's start and end on that day; `end` is after `start`, and `24:00` is midnight at the end of the day. */
  times: ReadonlyArray<{ start: LocalTime; end: LocalTime | '24:00' }>;
}

/** A contact to add (8 `contacts`: unique per organization and number; Appendix B `contact_passcodes`). */
export interface FakeAppointmentContactSeed {
  id?: ContactId;
  /** Its number on file: verifyCaller's texted code goes there (Q21). */
  phone: E164;
  name: string;
  /** Its keypad PIN, 4 to 8 digits (IN-5; CallerPinSchema); null or absent when none is on file, so `pin` is refused. */
  pin?: string | null;
}

/** A contact as the book keeps it (8 `contacts`). */
export interface FakeAppointmentContact {
  id: ContactId;
  phone: E164;
  name: string;
  /** Null when none is on file. */
  pin: string | null;
  /** Wrong PIN entries in a row, over all calls; a right entry or a new PIN sets it back to 0 (CallerVerification). */
  pinWrongEntries: number;
  /** The PIN is locked after CALLER_VERIFICATION.PIN_LOCK_AFTER_WRONG_ENTRIES wrong entries, until `setPin`. */
  pinLocked: boolean;
}

/**
 * An appointment the organization already has (8 `appointments`; 10.4 Appointments): on a slot added
 * with addOpenings, which it then holds, or at a time of its own, which holds no slot. A time of its own
 * that the clocks repeat is the earlier of the two.
 */
export type FakeAppointmentSeed = {
  id?: AppointmentId;
  /** Its owner (IN-5). */
  contactId: ContactId;
  /** The name it is under; default: the owner's. */
  name?: string;
  /** Default `booked`. */
  status?: AppointmentStatus;
  /** Default false (OUT-2; 10.4 `reminder_call`). */
  reminderCall?: boolean;
} & (
  | { slot: string }
  | {
      serviceId: ServiceId;
      staffId?: StaffId | null;
      /** The day and times, wall-clock in the organization's time zone (Q22). */
      date: LocalDate;
      start: LocalTime;
      end: LocalTime | '24:00';
    }
);

/** The task an outbound call runs for, as TaskService.get gives it to W1-APPT (OUT-6; 10.3 `subject_only`). */
export interface FakeAppointmentTaskSeed {
  id?: CallTaskId;
  /** The contact called: whom confirm_subject verifies (Q21). */
  contactId: ContactId;
  /** What the call is about: an appointment of that contact, the only one the call reaches; null or absent for none. */
  subject?: CallTaskSubject | null;
}

interface ServiceRow {
  id: ServiceId;
  name: string;
  booking: ServiceBooking;
}

interface StaffRow {
  id: StaffId;
  name: string;
}

interface SlotRow {
  id: string;
  /** Creation order, which breaks ties between slots that start together. */
  seq: number;
  serviceId: ServiceId;
  staffId: StaffId | null;
  date: LocalDate;
  start: LocalTime;
  end: LocalTime | '24:00';
  /** The appointment holding it; null while it is open. */
  heldBy: AppointmentId | null;
}

interface AppointmentRow {
  record: AppointmentRecord;
  /** The slot it holds; null for an appointment at a time of its own. */
  slotId: string | null;
  /** Grows with every change, so a retried change is told from a new one (10.3 changeAppointment). */
  version: number;
}

interface TaskRow {
  id: CallTaskId;
  contactId: ContactId;
  subject: CallTaskSubject | null;
}

/** One organization's part of the book: every row is reached through its organization (12). */
interface OrgBook {
  timeZone: TimeZone;
  services: Map<ServiceId, ServiceRow>;
  staff: Map<StaffId, StaffRow>;
  slots: Map<string, SlotRow>;
  contacts: Map<ContactId, FakeAppointmentContact>;
  appointments: Map<AppointmentId, AppointmentRow>;
  tasks: Map<CallTaskId, TaskRow>;
  changeRequests: AppointmentChangeRequest[];
}

class BookState {
  readonly now: () => Date;
  readonly defaultTimeZone: TimeZone;
  readonly #orgs = new Map<OrgId, OrgBook>();
  readonly #counters = new Map<string, number>();

  constructor(options: FakeAppointmentBookOptions) {
    this.now = options.now ?? (() => new Date(FAKE_APPOINTMENTS_EPOCH_MS));
    this.defaultTimeZone = TimeZoneSchema.parse(options.defaultTimeZone ?? FAKE_APPOINTMENTS_TIME_ZONE);
  }

  org(orgId: OrgId): OrgBook {
    let org = this.#orgs.get(orgId);
    if (org === undefined) {
      org = {
        timeZone: this.defaultTimeZone,
        services: new Map(),
        staff: new Map(),
        slots: new Map(),
        contacts: new Map(),
        appointments: new Map(),
        tasks: new Map(),
        changeRequests: [],
      };
      this.#orgs.set(orgId, org);
    }
    return org;
  }

  /** The next number from this counter. */
  count(counter: string): number {
    const next = (this.#counters.get(counter) ?? 0) + 1;
    this.#counters.set(counter, next);
    return next;
  }

  /**
   * The next ID with this prefix (`apt_1`, `apt_2`…). The counters are the book's, not the
   * organization's, so two organizations never share an ID; `taken` skips an ID a test chose.
   */
  nextId(prefix: string, taken: (id: string) => boolean): string {
    let id = `${prefix}_${this.count(prefix)}`;
    while (taken(id)) id = `${prefix}_${this.count(prefix)}`;
    return id;
  }
}

/** How the two fakes reach a book's state, which its public methods don't expose. */
const BOOK_STATES = new WeakMap<FakeAppointmentBook, BookState>();

function stateOf(book: FakeAppointmentBook): BookState {
  const state = BOOK_STATES.get(book);
  if (state === undefined) throw new Error('not a FakeAppointmentBook');
  return state;
}

/**
 * Test data for FakeAppointmentService and FakeCallerVerification, kept per organization (12): the
 * organization's time zone (8 `orgs.timezone`); what W1-APPT keeps itself (`availability_rules`, staff,
 * PINs, `appointments`, the changes recorded for the organization); and, in place of the interfaces
 * W1-APPT reads, what KnowledgeService (services; W1-KNOW), ContactService (`contacts`; W1-API) and
 * TaskService (`call_tasks`; W2-TASK) would answer, with the clock both fakes read. It doesn't read
 * FakeKnowledgeService, FakeContactService or FakeTaskService: a test that wires them together seeds
 * the same organization in each, with the same time zone, and gives the book the IDs the others made
 * (addService, addContact and addTask take `id`).
 *
 * Test controls: `setTimeZone`, `timeZone`, `addService`, `setServiceBooking`, `addStaff`,
 * `addOpenings`, `addContact`, `contact`, `addAppointment`, `addTask`, `changeRequests`, `now`.
 * They throw a plain Error on a seed that couldn't exist (an unknown ID, a number two contacts share,
 * an appointment at a time the clocks skip or on a slot that is never offered), so a test's mistake
 * shows at once.
 */
export class FakeAppointmentBook {
  readonly #state: BookState;

  constructor(options: FakeAppointmentBookOptions = {}) {
    this.#state = new BookState(options);
    BOOK_STATES.set(this, this.#state);
  }

  /** The book's clock: what both fakes read as now. */
  now(): Date {
    return new Date(this.#state.now().getTime());
  }

  /**
   * Test control: the organization's time zone (8 `orgs.timezone`; Q22). Openings keep their
   * wall-clock times; appointments already made keep their instants.
   */
  setTimeZone(orgId: OrgId, timeZone: TimeZone): void {
    this.#state.org(orgId).timeZone = TimeZoneSchema.parse(timeZone);
  }

  /** Test control: the organization's time zone. */
  timeZone(orgId: OrgId): TimeZone {
    return this.#state.org(orgId).timeZone;
  }

  /**
   * Test control: a service of the organization (8 `org_facts` kind service), found by its ID or by
   * its name ignoring case and surrounding spaces, as KnowledgeService.findService finds it
   * (QUESTIONS.md Q150), with its `booking` (10.3 getServices; Q22). Answers its ID.
   */
  addService(orgId: OrgId, seed: { id?: ServiceId; name: string; booking: ServiceBooking }): ServiceId {
    const org = this.#state.org(orgId);
    const id = seed.id ?? this.#state.nextId('svc', (candidate) => org.services.has(candidate));
    if (org.services.has(id)) throw new Error(`service ${id} already exists in ${orgId}`);
    org.services.set(id, { id, name: requireText(seed.name, 'a service name'), booking: seed.booking });
    return id;
  }

  /** Test control: changes how a service can be booked by phone, as the organization does (10.4 `/v1/services`). */
  setServiceBooking(orgId: OrgId, serviceId: ServiceId, booking: ServiceBooking): void {
    requireRow(this.#state.org(orgId).services, serviceId, 'service').booking = booking;
  }

  /** Test control: a staff member, whom findOpenings' `staff` names (10.3). Answers their ID. */
  addStaff(orgId: OrgId, seed: { id?: StaffId; name: string }): StaffId {
    const org = this.#state.org(orgId);
    const id = seed.id ?? this.#state.nextId('stf', (candidate) => org.staff.has(candidate));
    if (org.staff.has(id)) throw new Error(`staff member ${id} already exists in ${orgId}`);
    org.staff.set(id, { id, name: requireText(seed.name, 'a staff name') });
    return id;
  }

  /**
   * Test control: open slots of a service on one day, as wall-clock times in the organization's time
   * zone (Q22), each open until an appointment takes it or its start passes. Answers the slot IDs, in
   * the order given: opaque, and the same on every search (10.3). Times the clocks skip or repeat are
   * taken too; findOpenings never offers such a slot (ToolSlotSchema), and the tools treat its ID as
   * unknown.
   */
  addOpenings(orgId: OrgId, seed: FakeAppointmentOpenings): string[] {
    const state = this.#state;
    const org = state.org(orgId);
    requireRow(org.services, seed.service, 'service');
    const staffId = seed.staff ?? null;
    if (staffId !== null) requireRow(org.staff, staffId, 'staff member');
    const date = LocalDateSchema.parse(seed.date);
    return seed.times.map(({ start, end }) => {
      checkTimes(start, end);
      for (const slot of org.slots.values()) {
        if (slot.serviceId === seed.service && slot.staffId === staffId && slot.date === date && slot.start === start) {
          throw new Error(`a slot at ${date} ${start} already exists for that service and staff member`);
        }
      }
      const id = state.nextId('slot', (candidate) => org.slots.has(candidate));
      org.slots.set(id, {
        id,
        seq: state.count('slot-seq'),
        serviceId: seed.service,
        staffId,
        date,
        start,
        end,
        heldBy: null,
      });
      return id;
    });
  }

  /** Test control: a contact with its number on file and its keypad PIN (8 `contacts`; IN-5). Answers its ID. */
  addContact(orgId: OrgId, seed: FakeAppointmentContactSeed): ContactId {
    const org = this.#state.org(orgId);
    const phone = E164Schema.parse(seed.phone);
    if (contactByPhone(org, phone) !== null) throw new Error(`a contact of ${orgId} already has ${phone}`);
    const pin = seed.pin ?? null;
    if (pin !== null) requirePin(pin);
    const id = seed.id ?? this.#state.nextId('con', (candidate) => org.contacts.has(candidate));
    if (org.contacts.has(id)) throw new Error(`contact ${id} already exists in ${orgId}`);
    org.contacts.set(id, {
      id,
      phone,
      name: requireText(seed.name, 'a contact name'),
      pin,
      pinWrongEntries: 0,
      pinLocked: false,
    });
    return id;
  }

  /**
   * Test control: sets the contact's PIN as staff do, or removes it with null. A new PIN starts with
   * no wrong entry counted and unlocks a locked one (CallerVerification "The PIN lock"). Throws for a
   * PIN that isn't 4 to 8 digits (CallerPinSchema).
   */
  setPin(orgId: OrgId, id: ContactId, pin: string | null): void {
    const contact = requireRow(this.#state.org(orgId).contacts, id, 'contact');
    if (pin !== null) requirePin(pin);
    contact.pin = pin;
    contact.pinWrongEntries = 0;
    contact.pinLocked = false;
  }

  /** Test control: the contact as stored, such as one bookAppointment made; null when unknown here. */
  contact(orgId: OrgId, id: ContactId): FakeAppointmentContact | null {
    const contact = this.#state.org(orgId).contacts.get(id);
    return contact === undefined ? null : { ...contact };
  }

  /** Test control: an appointment the organization already has (8 `appointments`). Answers its ID. */
  addAppointment(orgId: OrgId, seed: FakeAppointmentSeed): AppointmentId {
    const state = this.#state;
    const org = state.org(orgId);
    const owner = requireRow(org.contacts, seed.contactId, 'contact');
    let at: { serviceId: ServiceId; staffId: StaffId | null; startsAt: Date; endsAt: Date; slot: SlotRow | null };
    if ('slot' in seed) {
      const slot = requireRow(org.slots, seed.slot, 'slot');
      if (slot.heldBy !== null) throw new Error(`slot ${slot.id} is taken`);
      if (!offerable(org, slot)) {
        throw new Error(
          `slot ${slot.id} is never offered: the clocks skip or repeat its start or end, or change during it`,
        );
      }
      at = { serviceId: slot.serviceId, staffId: slot.staffId, ...slotTimes(org, slot), slot };
    } else {
      requireRow(org.services, seed.serviceId, 'service');
      const staffId = seed.staffId ?? null;
      if (staffId !== null) requireRow(org.staff, staffId, 'staff member');
      const date = LocalDateSchema.parse(seed.date);
      checkTimes(seed.start, seed.end);
      for (const time of [seed.start, seed.end]) {
        if (instantsOf(date, time, org.timeZone).length === 0) {
          throw new Error(`${date} ${time} doesn't exist in ${org.timeZone}: the clocks skip it`);
        }
      }
      at = {
        serviceId: seed.serviceId,
        staffId,
        startsAt: new Date(instantOf(date, seed.start, org.timeZone)),
        endsAt: new Date(instantOf(date, seed.end, org.timeZone)),
        slot: null,
      };
    }
    const id = seed.id ?? state.nextId('apt', (candidate) => org.appointments.has(candidate));
    if (org.appointments.has(id)) throw new Error(`appointment ${id} already exists in ${orgId}`);
    const status = seed.status ?? 'booked';
    org.appointments.set(id, {
      record: {
        id,
        contactId: owner.id,
        serviceId: at.serviceId,
        staffId: at.staffId,
        name: requireText(seed.name ?? owner.name, 'a name'),
        startsAt: at.startsAt,
        endsAt: at.endsAt,
        status,
        reminderCall: seed.reminderCall ?? false,
        createdAt: state.now(),
      },
      slotId: status === 'cancelled' ? null : (at.slot?.id ?? null),
      version: 0,
    });
    if (at.slot !== null && status !== 'cancelled') at.slot.heldBy = id;
    return id;
  }

  /**
   * Test control: the task an outbound call runs for (TaskService.get; OUT-6): its contact, whom
   * confirm_subject verifies, and its subject, the only appointment the call reaches. An appointment
   * subject must belong to that contact, as TaskService.create requires. Answers its ID.
   */
  addTask(orgId: OrgId, seed: FakeAppointmentTaskSeed): CallTaskId {
    const org = this.#state.org(orgId);
    requireRow(org.contacts, seed.contactId, 'contact');
    const subject = seed.subject ?? null;
    if (subject?.kind === 'appointment') {
      const appointment = requireRow(org.appointments, subject.id, 'appointment');
      if (appointment.record.contactId !== seed.contactId) throw new Error("a task's appointment is its contact's");
    }
    const id = seed.id ?? this.#state.nextId('task', (candidate) => org.tasks.has(candidate));
    if (org.tasks.has(id)) throw new Error(`task ${id} already exists in ${orgId}`);
    org.tasks.set(id, { id, contactId: seed.contactId, subject: subject === null ? null : { ...subject } });
    return id;
  }

  /**
   * Test control: every change recorded for the organization to make (changeAppointment `requested`),
   * for all its appointments, oldest first. AppointmentService.changeRequests lists one appointment's.
   */
  changeRequests(orgId: OrgId): AppointmentChangeRequest[] {
    return this.#state.org(orgId).changeRequests.map(copyChangeRequest);
  }
}

// AppointmentService ---------------------------------------------------------------------------

/** What FakeAppointmentService takes (W1-APPT; 10.3; IN-5: it reads what each call verified). */
export interface FakeAppointmentServiceOptions {
  /** The book it reads and writes. */
  book: FakeAppointmentBook;
  /**
   * What each call has verified (CallerVerification.state; IN-5, OUT-6): a FakeCallerVerification
   * over the same book, or a stub.
   */
  verification: Pick<CallerVerification, 'state'>;
  /**
   * How many days findOpenings searches without `date_to`, `date_from` included: 10.3 leaves the
   * search horizon to the implementation. Default 60.
   */
  searchHorizonDays?: number;
}

/**
 * AppointmentService over a FakeAppointmentBook (W1-APPT; 10.3, IN-3, IN-5, OUT-6). It answers as the
 * interface says, with the readings of QUESTIONS.md Q21 and Q22, the interface's own (a `requested`
 * appointment holds its slot; a cancel or a reschedule frees the old slot; a reschedule takes the new
 * slot's staff member, and makes a `confirmed` appointment `booked`; a change answered `requested`
 * holds no slot), and these:
 * - bookAppointment sets no reminder call, as the interface says (QUESTIONS.md Q138, Q240).
 * - A slot passes, and an appointment has passed, once its start is before now.
 * - A slot ToolSlotSchema doesn't allow (a start or end the clocks skip or repeat that day, or a clock
 *   change inside it) is never offered, and the tools answer its ID `not_found`, as an unknown one.
 * - changeRequests lists an appointment's changes answered `requested`, and the book's `changeRequests`
 *   every appointment's.
 * - Service names match as KnowledgeService.findService matches them: NFC, trimmed, ignoring case,
 *   inner spaces exact (QUESTIONS.md Q150); an ID matches with spaces around it. Staff names match
 *   ignoring case and runs of spaces (QUESTIONS.md Q141), and so does findMyAppointment's `name`,
 *   where the interface asks only for ignoring case.
 * The organization is `tx.orgId`; a `ctx` naming another organization is a caller's bug and throws a
 * TypeError (QUESTIONS.md Q24).
 * Its data is seeded through the book's test controls; it has none of its own.
 */
export class FakeAppointmentService implements AppointmentService {
  readonly #state: BookState;
  readonly #verification: Pick<CallerVerification, 'state'>;
  readonly #horizonDays: number;
  /** Per organization, by call and slot: what bookAppointment answered, so a retried call books nothing more. */
  readonly #bookings = new Map<OrgId, Map<string, { appointmentId: AppointmentId; output: BookAppointmentOutput }>>();
  /** Per organization, by call and input: what changeAppointment answered, and the appointment's version then. */
  readonly #changes = new Map<OrgId, Map<string, { version: number; output: ChangeAppointmentOutput }>>();

  constructor(options: FakeAppointmentServiceOptions) {
    this.#state = stateOf(options.book);
    this.#verification = options.verification;
    this.#horizonDays = options.searchHorizonDays ?? FAKE_SEARCH_HORIZON_DAYS;
    if (!Number.isInteger(this.#horizonDays) || this.#horizonDays < 1) {
      throw new RangeError('searchHorizonDays is a whole number of days, at least 1');
    }
  }

  async findOpenings(tx: OrgTransaction, ctx: CallContext, input: FindOpeningsInput): Promise<FindOpeningsOutput> {
    const org = orgFor(this.#state, tx, ctx);
    const service = bookableService(org, input.service);
    const today = wallClockOf(this.#state.now(), org.timeZone).date;
    if (input.date_to !== undefined && input.date_to < today) {
      throw new DomainError('invalid_input', `date_to is before today, ${today}. Search from today on.`);
    }
    let staffIds: Set<StaffId> | null = null;
    if (input.staff !== undefined) {
      const wanted = sameName(input.staff);
      staffIds = new Set([...org.staff.values()].filter((staff) => sameName(staff.name) === wanted).map((s) => s.id));
      if (staffIds.size === 0) {
        throw new DomainError('not_found', `No staff member is called "${input.staff.trim()}". Search without staff.`);
      }
    }
    const from = input.date_from;
    // Without date_to, the horizon counts from date_from, or from today when date_from has passed.
    let horizonStart = from;
    if (horizonStart < today) horizonStart = today;
    const to = input.date_to ?? addDays(horizonStart, this.#horizonDays - 1);
    const nowMs = this.#state.now().getTime();
    const open = [...org.slots.values()]
      .filter(
        (slot) =>
          slot.serviceId === service.id &&
          slot.heldBy === null &&
          slot.date >= from &&
          slot.date <= to &&
          (staffIds === null || (slot.staffId !== null && staffIds.has(slot.staffId))) &&
          offerable(org, slot),
      )
      .map((slot) => ({ slot, startsAt: instantOf(slot.date, slot.start, org.timeZone) }))
      .filter(({ startsAt }) => startsAt >= nowMs)
      .sort((a, b) => a.startsAt - b.startsAt || a.slot.seq - b.slot.seq)
      .slice(0, FIND_OPENINGS_MAX_SLOTS);
    return { slots: open.map(({ slot }) => toolSlot(org, slot)) };
  }

  async bookAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: BookAppointmentInput,
  ): Promise<BookAppointmentOutput> {
    const org = orgFor(this.#state, tx, ctx);
    if (ctx.direction === 'outbound') {
      throw new DomainError('not_allowed', 'Appointments are not booked on outbound calls.');
    }
    const service = bookableService(org, input.service);
    const phone = bookingPhone(ctx, input);
    const slot = org.slots.get(input.slot);
    if (slot === undefined || !offerable(org, slot)) {
      throw new DomainError('not_found', 'No such slot. Search again with findOpenings.');
    }
    const bookings = perOrg(this.#bookings, tx.orgId);
    const retryKey = JSON.stringify([ctx.callId, slot.id]);
    const retry = bookings.get(retryKey);
    if (retry !== undefined) {
      const earlier = org.appointments.get(retry.appointmentId);
      if (earlier !== undefined && earlier.slotId === slot.id) return { ...retry.output };
    }
    const now = this.#state.now();
    const times = slotTimes(org, slot);
    if (times.startsAt.getTime() < now.getTime()) {
      throw new DomainError('not_found', 'That slot has passed. Search again with findOpenings.');
    }
    if (slot.serviceId !== service.id) {
      throw new DomainError(
        'invalid_input',
        'That slot is for another service. Use a slot findOpenings gave for this one.',
      );
    }
    if (slot.heldBy !== null) {
      throw new DomainError('conflict', 'That slot was just taken. Search again with findOpenings.');
    }
    const contact = contactByPhone(org, phone) ?? this.#newContact(org, phone, input.name);
    const status = service.booking === 'book' && input.mode === 'book' ? 'booked' : 'requested';
    const id = this.#state.nextId('apt', (candidate) => org.appointments.has(candidate));
    org.appointments.set(id, {
      record: {
        id,
        contactId: contact.id,
        serviceId: service.id,
        staffId: slot.staffId,
        name: input.name.trim(),
        ...times,
        status,
        reminderCall: false,
        createdAt: now,
      },
      slotId: slot.id,
      version: 0,
    });
    slot.heldBy = id;
    const output: BookAppointmentOutput = { appointment_id: id, status };
    bookings.set(retryKey, { appointmentId: id, output });
    return { ...output };
  }

  async findMyAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: FindMyAppointmentInput,
  ): Promise<FindMyAppointmentOutput> {
    const org = orgFor(this.#state, tx, ctx);
    const byNameAndDate =
      input.name !== undefined && input.date !== undefined ? { name: sameName(input.name), date: input.date } : null;
    const onDate = (row: AppointmentRow): boolean =>
      byNameAndDate === null ||
      (sameName(row.record.name) === byNameAndDate.name &&
        wallClockOf(row.record.startsAt, org.timeZone).date === byNameAndDate.date);
    let found: AppointmentRow[];
    if (ctx.direction === 'outbound') {
      const subject = subjectOf(org, ctx.taskId);
      found = subject === null ? [] : [subject].filter(onDate);
    } else if (byNameAndDate !== null) {
      found = [...org.appointments.values()].filter(onDate);
    } else {
      const caller = ctx.phone === null ? null : contactByPhone(org, ctx.phone);
      found = caller === null ? [] : [...org.appointments.values()].filter((row) => row.record.contactId === caller.id);
    }
    const today = wallClockOf(this.#state.now(), org.timeZone).date;
    const listed = found
      .filter((row) => listedStatus(row.record.status) !== null)
      .filter((row) => wallClockOf(row.record.startsAt, org.timeZone).date >= today)
      .sort(
        (a, b) => a.record.startsAt.getTime() - b.record.startsAt.getTime() || a.record.id.localeCompare(b.record.id),
      );
    const state = listed.length === 0 ? null : await this.#verification.state(tx, ctx.callId);
    return {
      appointments: listed.map((row) =>
        toolAppointment(org, row, state !== null && verifiedOn(state.verified, row.record.contactId, ctx.direction)),
      ),
    };
  }

  async changeAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: ChangeAppointmentInput,
  ): Promise<ChangeAppointmentOutput> {
    const org = orgFor(this.#state, tx, ctx);
    const row = org.appointments.get(input.appointment_id);
    const reachable = row !== undefined && (ctx.direction === 'inbound' || subjectOf(org, ctx.taskId) === row);
    if (row === undefined || !reachable) {
      throw new DomainError('not_found', 'No such appointment on this call. Find it with findMyAppointment.');
    }
    const state = await this.#verification.state(tx, ctx.callId);
    if (!verifiedOn(state.verified, row.record.contactId, ctx.direction)) {
      throw new DomainError(
        'not_verified',
        ctx.direction === 'inbound'
          ? "Verify the appointment's owner with verifyCaller first, by pin or text_code with its appointment_id."
          : 'Confirm who you are speaking to with verifyCaller and confirm_subject first.',
      );
    }
    const changes = perOrg(this.#changes, tx.orgId);
    const retryKey = JSON.stringify([ctx.callId, row.record.id, input.action, input.slot ?? null, input.mode]);
    const retry = changes.get(retryKey);
    if (retry !== undefined && retry.version === row.version) return { ...retry.output };
    const now = this.#state.now();
    const reason = refusalOf(row.record, input.action, now);
    if (reason !== null) return { result: 'refused', reason };
    let slot: SlotRow | null = null;
    if (input.action === 'reschedule') {
      if (input.slot === undefined)
        throw new DomainError('invalid_input', 'A reschedule needs a slot from findOpenings.');
      slot = this.#openSlotFor(org, row, input.slot, now);
    } else if (input.slot !== undefined) {
      throw new DomainError('invalid_input', 'Only a reschedule takes a slot.');
    }
    const service = requireRow(org.services, row.record.serviceId, 'service');
    let output: ChangeAppointmentOutput;
    if (changeWaits(service.booking, input)) {
      org.changeRequests.push({
        id: this.#state.nextId('acr', (candidate) => org.changeRequests.some((request) => request.id === candidate)),
        appointmentId: row.record.id,
        action: input.action,
        slotId: slot?.id ?? null,
        callId: ctx.callId,
        requestedAt: new Date(now.getTime()),
      });
      output = { result: 'requested', reason: null };
    } else {
      output = { result: applyChange(org, row, input.action, slot), reason: null };
      row.version += 1;
    }
    changes.set(retryKey, { version: row.version, output });
    return { ...output };
  }

  async get(tx: OrgTransaction, id: AppointmentId): Promise<AppointmentRecord | null> {
    const row = this.#state.org(tx.orgId).appointments.get(id);
    return row === undefined ? null : copyRecord(row.record);
  }

  async changeRequests(tx: OrgTransaction, id: AppointmentId): Promise<AppointmentChangeRequest[]> {
    return this.#state
      .org(tx.orgId)
      .changeRequests.filter((request) => request.appointmentId === id)
      .map(copyChangeRequest);
  }

  /** A contact for a number the organization doesn't know, under the name the caller gave (8 `contacts`). */
  #newContact(org: OrgBook, phone: E164, name: string): FakeAppointmentContact {
    const id = this.#state.nextId('con', (candidate) => org.contacts.has(candidate));
    const contact: FakeAppointmentContact = {
      id,
      phone,
      name: name.trim(),
      pin: null,
      pinWrongEntries: 0,
      pinLocked: false,
    };
    org.contacts.set(id, contact);
    return contact;
  }

  /** The slot a reschedule moves to, or the refusal the interface names. */
  #openSlotFor(org: OrgBook, row: AppointmentRow, slotId: string, now: Date): SlotRow {
    const slot = org.slots.get(slotId);
    if (slot === undefined || !offerable(org, slot) || slotTimes(org, slot).startsAt.getTime() < now.getTime()) {
      throw new DomainError('not_found', 'No such slot, or it has passed. Search again with findOpenings.');
    }
    if (slot.serviceId !== row.record.serviceId) {
      throw new DomainError('invalid_input', "That slot is for another service than the appointment's.");
    }
    if (slot.heldBy !== null) {
      throw new DomainError('conflict', 'That slot was just taken. Search again with findOpenings.');
    }
    return slot;
  }
}

// CallerVerification ---------------------------------------------------------------------------

/** What FakeCallerVerification takes: every implementation's options (attempts per call; QUESTIONS.md Q131), and the book. */
export interface FakeCallerVerificationOptions extends CallerVerificationOptions {
  /** The book whose contacts, appointments and tasks say whom to verify. */
  book: FakeAppointmentBook;
  /** Makes each texted code. Default: six digits from a counter, a different code every time. */
  codes?: () => string;
  /**
   * The number guard a code's destination must pass (NumberGuard; 12 "Toll fraud"). Default
   * `referenceNumberGuard`, the reference mayCall's.
   */
  numberGuard?: NumberGuard;
  /**
   * Where the fake asks whether the person opted out before it texts a code (ConsentService.optedOut),
   * such as a FakeConsentService. Default: nobody opted out.
   */
  consent?: Pick<ConsentService, 'optedOut'>;
  /**
   * Where the fake asks whether the organization may send one more text (BillingLimits.checkUse; 14.3;
   * BL-8), such as a FakeBillingLimits. Default: every text is allowed.
   */
  limits?: Pick<BillingLimits, 'checkUse'>;
  /** Whose carrier account sends the codes, as checkUse is told (7.5; BL-7). Default `deployment`. */
  textsPaidBy?: PaidBy;
}

/** A code FakeCallerVerification texted, where W1-APPT calls Carrier.sendText (10.3 verifyCaller; Q21). */
export interface FakeVerificationText {
  orgId: OrgId;
  callId: CallId;
  /** Whose number on file it went to. */
  contactId: ContactId;
  to: E164;
  code: string;
  body: string;
  at: Date;
}

interface VerificationCall {
  verified: VerifiedContact[];
  subjectConfirmed: boolean;
  /** The check waiting for its value, with the code texted for a `text_code`. */
  pending: (PendingVerification & { code: string | null }) | null;
  attemptsLeft: number;
  /** The words confirm_subject kept (OUT-6). */
  proof: string | null;
}

/**
 * CallerVerification over a FakeAppointmentBook (W1-APPT; 10.3 verifyCaller, IN-5, OUT-6; Q21).
 * Attempts and results are kept per organization and call; wrong PIN entries and the PIN's lock are
 * kept on the contact, and the texts' times count toward the cap of codes per contact, both over all
 * calls (CALLER_VERIFICATION). Before a code is texted the fake asks, in the interface's order, its
 * `consent`, `numberGuard` and `limits` options. Texted codes aren't sent anywhere: they are
 * recorded for `textsSent`. A code read back matches ignoring spaces and dashes. A start refused, or
 * one with no attempt left, leaves the pending check as it was. Whether the call's engine reports key
 * presses is `ctx.keypad` (verifyMethodAllowed; 4.1). The words confirm_subject verified with are kept
 * per organization and call, for `subjectProof`.
 *
 * Test controls: `textsSent`, `markVerified`, `subjectProof`.
 */
export class FakeCallerVerification implements CallerVerification {
  readonly #state: BookState;
  readonly #attemptsPerCall: number;
  readonly #codes: () => string;
  readonly #numberGuard: NumberGuard;
  readonly #consent: Pick<ConsentService, 'optedOut'> | null;
  readonly #limits: Pick<BillingLimits, 'checkUse'> | null;
  readonly #textsPaidBy: PaidBy;
  readonly #calls = new Map<OrgId, Map<CallId, VerificationCall>>();
  readonly #texts: FakeVerificationText[] = [];
  #codeCount = 0;

  constructor(options: FakeCallerVerificationOptions) {
    if (!Number.isInteger(options.attemptsPerCall) || options.attemptsPerCall < 0) {
      throw new RangeError('attemptsPerCall is a whole number, 0 or more');
    }
    this.#state = stateOf(options.book);
    this.#attemptsPerCall = options.attemptsPerCall;
    this.#codes = options.codes ?? (() => this.#nextCode());
    this.#numberGuard = options.numberGuard ?? referenceNumberGuard;
    this.#consent = options.consent ?? null;
    this.#limits = options.limits ?? null;
    this.#textsPaidBy = options.textsPaidBy ?? 'deployment';
  }

  async verify(tx: OrgTransaction, ctx: CallContext, input: VerifyCallerInput): Promise<VerifyCallerOutput> {
    const org = orgFor(this.#state, tx, ctx);
    if (!verifyMethodAllowed(ctx, input.method)) {
      throw new DomainError('not_allowed', methodRefusal(ctx, input.method));
    }
    if (input.method === 'pin' && input.value !== undefined) {
      throw new DomainError(
        'invalid_input',
        'A PIN is typed on the keypad, never passed as value. Call verifyCaller with pin and no value.',
      );
    }
    if (input.method === 'confirm_subject' && input.value === undefined) {
      throw new DomainError('invalid_input', "Pass the person's own words confirming who they are as value.");
    }
    const contact = whomToVerify(org, ctx, input.appointment_id);
    const call = this.#call(tx.orgId, ctx.callId);
    const answer = (status: VerifyCallerOutput['status']): VerifyCallerOutput => ({
      status,
      attempts_left: call.attemptsLeft,
    });
    if (verifiedOn(call.verified, contact.id, ctx.direction)) return answer('verified');
    const now = this.#state.now();
    if (input.method === 'confirm_subject') {
      call.verified.push({ contactId: contact.id, method: 'confirm_subject', at: now });
      call.subjectConfirmed = true;
      call.proof = input.value ?? null;
      return answer('verified');
    }
    if (input.method === 'pin') {
      if (contact.pin === null) {
        throw new DomainError('not_allowed', 'There is no PIN on file for this person. Use text_code.');
      }
      if (contact.pinLocked) {
        throw new DomainError(
          'not_allowed',
          "This person's PIN is locked after too many wrong entries, until the staff set a new one. Use text_code, or offer to take a message.",
        );
      }
      if (call.attemptsLeft === 0) return answer('not_verified');
      call.attemptsLeft -= 1;
      call.pending = { method: 'pin', contactId: contact.id, since: now, code: null };
      return answer('awaiting_keypad');
    }
    if (input.value === undefined) {
      await this.#refuseText(tx, contact, now);
      if (call.attemptsLeft === 0) return answer('not_verified');
      call.attemptsLeft -= 1;
      const code = this.#codes();
      call.pending = { method: 'text_code', contactId: contact.id, since: now, code };
      this.#texts.push({
        orgId: tx.orgId,
        callId: ctx.callId,
        contactId: contact.id,
        to: contact.phone,
        code,
        body: `Your verification code is ${code}.`,
        at: now,
      });
      return answer('code_sent');
    }
    const pending = call.pending;
    if (
      pending === null ||
      pending.method !== 'text_code' ||
      pending.contactId !== contact.id ||
      pending.code === null
    ) {
      throw new DomainError(
        'invalid_input',
        'No code is waiting for this person. Call verifyCaller with text_code and no value to send one.',
      );
    }
    call.pending = null;
    if (spokenCode(input.value) !== spokenCode(pending.code)) return answer('not_verified');
    call.verified.push({ contactId: contact.id, method: 'text_code', at: now });
    return answer('verified');
  }

  async submitKeypad(tx: OrgTransaction, ctx: CallContext, digits: string): Promise<VerifyCallerOutput> {
    const org = orgFor(this.#state, tx, ctx);
    if (!/^[0-9]*$/.test(digits)) {
      throw new DomainError('invalid_input', 'Keypad digits are 0-9 only, without the closing #.');
    }
    const call = perOrg(this.#calls, tx.orgId).get(ctx.callId);
    const pending = call?.pending ?? null;
    if (call === undefined || pending === null || pending.method !== 'pin') {
      throw new DomainError(
        'conflict',
        'No keypad check is waiting on this call. Start one with verifyCaller and pin.',
      );
    }
    call.pending = null;
    const contact = org.contacts.get(pending.contactId);
    const pin = contact?.pin ?? null;
    // A PIN locked since the check started is refused even for the right digits.
    const matches = contact !== undefined && !contact.pinLocked && pin !== null && digits === pin;
    if (contact !== undefined && matches) contact.pinWrongEntries = 0;
    if (contact !== undefined && !matches && digits.length > 0) {
      contact.pinWrongEntries += 1;
      if (contact.pinWrongEntries >= CALLER_VERIFICATION.PIN_LOCK_AFTER_WRONG_ENTRIES) contact.pinLocked = true;
    }
    if (matches) call.verified.push({ contactId: pending.contactId, method: 'pin', at: this.#state.now() });
    return { status: matches ? 'verified' : 'not_verified', attempts_left: call.attemptsLeft };
  }

  async state(tx: OrgTransaction, callId: CallId): Promise<CallVerificationState> {
    const call = perOrg(this.#calls, tx.orgId).get(callId);
    if (call === undefined) {
      return { callId, verified: [], subjectConfirmed: false, pending: null, attemptsLeft: this.#attemptsPerCall };
    }
    return {
      callId,
      verified: call.verified.map((entry) => ({ ...entry, at: new Date(entry.at.getTime()) })),
      subjectConfirmed: call.subjectConfirmed,
      pending:
        call.pending === null
          ? null
          : {
              method: call.pending.method,
              contactId: call.pending.contactId,
              since: new Date(call.pending.since.getTime()),
            },
      attemptsLeft: call.attemptsLeft,
    };
  }

  /** Test control: the codes texted, oldest first; only one organization's when `orgId` is given. */
  textsSent(orgId?: OrgId): FakeVerificationText[] {
    return this.#texts
      .filter((text) => orgId === undefined || text.orgId === orgId)
      .map((text) => ({ ...text, at: new Date(text.at.getTime()) }));
  }

  /**
   * Test control: records the contact as verified on the call by `method`, as a successful check
   * would, without an attempt; `confirm_subject` also meets the outbound identity rule
   * (`subjectConfirmed`; OUT-6). For tests of what verification unlocks: AppointmentService, W1-TOOLS's
   * gates, ConsentService.
   */
  markVerified(orgId: OrgId, callId: CallId, contactId: ContactId, method: VerifyCallerMethod): void {
    requireRow(this.#state.org(orgId).contacts, contactId, 'contact');
    const call = this.#call(orgId, callId);
    if (!call.verified.some((entry) => entry.contactId === contactId && entry.method === method)) {
      call.verified.push({ contactId, method, at: this.#state.now() });
    }
    if (method === 'confirm_subject') call.subjectConfirmed = true;
  }

  /**
   * Test control: the person's own words confirm_subject verified them with on the call, kept as the
   * proof (OUT-6; verify), or null when none were. A repeat on the call keeps the first words.
   */
  subjectProof(orgId: OrgId, callId: CallId): string | null {
    return perOrg(this.#calls, orgId).get(callId)?.proof ?? null;
  }

  /**
   * Throws the refusal a new texted code gets, if any, in the interface's order: the opt-out, the
   * number guard, the cap of codes per contact over all calls, then the organization's limits.
   */
  async #refuseText(tx: OrgTransaction, contact: FakeAppointmentContact, now: Date): Promise<void> {
    if (this.#consent !== null && (await this.#consent.optedOut(tx, contact.phone))) {
      throw new DomainError(
        'not_allowed',
        'This person asked not to be contacted, so no code can be texted. Use pin if the keypad works, or offer to take a message.',
      );
    }
    if (this.#numberGuard(contact.phone) !== null) {
      throw new DomainError(
        'not_allowed',
        "A code can't be texted to this person's number on file. Use pin if the keypad works, or offer to take a message.",
      );
    }
    const since = now.getTime() - CALLER_VERIFICATION.TEXT_CODES_WINDOW_MS;
    const recent = this.#texts.filter(
      (text) => text.orgId === tx.orgId && text.contactId === contact.id && text.at.getTime() > since,
    );
    if (recent.length >= CALLER_VERIFICATION.TEXT_CODES_PER_CONTACT) {
      throw new DomainError(
        'unavailable',
        'Too many codes were texted to this person today. Use pin if the keypad works, or offer to take a message.',
      );
    }
    if (this.#limits !== null) {
      const check = await this.#limits.checkUse(tx, { kind: 'text_segment', paidBy: this.#textsPaidBy });
      if (!check.allowed) {
        throw new DomainError(
          'unavailable',
          "A code can't be texted right now. Use pin if the keypad works, or offer to take a message.",
        );
      }
    }
  }

  #call(orgId: OrgId, callId: CallId): VerificationCall {
    const calls = perOrg(this.#calls, orgId);
    let call = calls.get(callId);
    if (call === undefined) {
      call = { verified: [], subjectConfirmed: false, pending: null, attemptsLeft: this.#attemptsPerCall, proof: null };
      calls.set(callId, call);
    }
    return call;
  }

  /** Six digits, a different code each time: the counter walks every number from 100000 to 999999. */
  #nextCode(): string {
    this.#codeCount += 1;
    return String(100_000 + ((this.#codeCount * 7_919 + 4_242) % 900_000));
  }
}

// Shared rules ---------------------------------------------------------------------------------

function orgFor(state: BookState, tx: OrgTransaction, ctx: CallContext): OrgBook {
  if (ctx.orgId !== tx.orgId) {
    throw new TypeError(`the call's organization (${ctx.orgId}) isn't the transaction's (${tx.orgId})`);
  }
  return state.org(tx.orgId);
}

function perOrg<K, V>(maps: Map<OrgId, Map<K, V>>, orgId: OrgId): Map<K, V> {
  let map = maps.get(orgId);
  if (map === undefined) {
    map = new Map();
    maps.set(orgId, map);
  }
  return map;
}

function requireRow<K, V>(rows: Map<K, V>, id: K, what: string): V {
  const row = rows.get(id);
  if (row === undefined) throw new Error(`no ${what} ${String(id)} in this organization`);
  return row;
}

function requirePin(pin: string): void {
  if (!CallerPinSchema.safeParse(pin).success) {
    throw new Error(
      `a PIN is ${CALLER_VERIFICATION.PIN_MIN_DIGITS} to ${CALLER_VERIFICATION.PIN_MAX_DIGITS} digits (CallerPinSchema)`,
    );
  }
}

function copyChangeRequest(request: AppointmentChangeRequest): AppointmentChangeRequest {
  return { ...request, requestedAt: new Date(request.requestedAt.getTime()) };
}

function requireText(text: string, what: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error(`${what} can't be empty`);
  return trimmed;
}

function checkTimes(start: LocalTime, end: LocalTime | '24:00'): void {
  LocalTimeSchema.parse(start);
  if (end !== '24:00') LocalTimeSchema.parse(end);
  if (end <= start) throw new Error(`a slot ends after it starts: ${start}-${end}`);
}

/**
 * A staff name, or an appointment's name for findMyAppointment, compared ignoring case and runs of
 * spaces. Only ignoring case in findMyAppointment's `name` is the interface's rule; the rest is the
 * fake's own leniency (staff names: QUESTIONS.md Q141). Service names compare by serviceNameKey.
 */
function sameName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * A service name as KnowledgeService.findService compares it: NFC, trimmed, ignoring case; inner
 * spaces must match (QUESTIONS.md Q150).
 */
function serviceNameKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

/** A code as the caller reads it back, ignoring the spaces and dashes a transcript may add. */
function spokenCode(code: string): string {
  return code.replace(/[\s-]+/g, '');
}

/** The name's initials, such as `J. D.` for Jane Doe (10.3 `name_masked`). */
function initialsOf(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .map((word) => `${(Array.from(word)[0] ?? '').toUpperCase()}.`)
    .join(' ');
}

function contactByPhone(org: OrgBook, phone: E164): FakeAppointmentContact | null {
  for (const contact of org.contacts.values()) if (contact.phone === phone) return contact;
  return null;
}

/**
 * The number a booking goes under: the caller's, or, when theirs is withheld, the one they gave
 * (`phone`; review item 26). Refuses `invalid_input` when a withheld caller gave none, and when a
 * caller whose number is known gave one.
 */
function bookingPhone(ctx: CallContext, input: BookAppointmentInput): E164 {
  if (ctx.phone === null) {
    if (input.phone === undefined) {
      throw new DomainError(
        'invalid_input',
        "The caller's number is withheld. Ask for the number to book under, read it back, and pass it as phone.",
      );
    }
    return input.phone;
  }
  if (input.phone !== undefined) {
    throw new DomainError(
      'invalid_input',
      "The caller's number is known, so leave phone out: the booking goes under the number they are calling from.",
    );
  }
  return ctx.phone;
}

/**
 * The `service` of findOpenings and bookAppointment: by ID or by a name only one service has, matched
 * as KnowledgeService.findService matches them (serviceNameKey; an ID with spaces around it, as
 * FakeKnowledgeService finds it), and bookable by phone. Refuses `not_found` when none matches and
 * `not_allowed` when its booking is `none`.
 */
function bookableService(org: OrgBook, ref: string): ServiceRow {
  const byId = org.services.get(ref.trim());
  const key = serviceNameKey(ref);
  const byName = [...org.services.values()].filter((service) => serviceNameKey(service.name) === key);
  const service = byId ?? (byName.length === 1 ? byName[0] : undefined);
  if (service === undefined) {
    throw new DomainError(
      'not_found',
      `No service matches "${ref.trim()}". Check getServices for the services offered.`,
    );
  }
  if (service.booking === 'none') {
    throw new DomainError('not_allowed', `${service.name} can't be booked by phone. Offer to take a message instead.`);
  }
  return service;
}

/** An outbound call's subject appointment (TaskService.get(ctx.taskId); OUT-6), or null. */
function subjectOf(org: OrgBook, taskId: CallTaskId): AppointmentRow | null {
  const subject = org.tasks.get(taskId)?.subject;
  if (subject?.kind !== 'appointment') return null;
  return org.appointments.get(subject.id) ?? null;
}

/** Why verifyCaller refuses a method this call doesn't accept (verifyMethodAllowed; 4.1), in words the agent can act on. */
function methodRefusal(ctx: CallContext, method: VerifyCallerMethod): string {
  if (ctx.direction === 'outbound')
    return 'pin and text_code are for inbound calls. On this call, use confirm_subject.';
  if (method === 'pin') return "This call can't take keypad entries. Use text_code.";
  return `confirm_subject is for outbound calls. On this call, use ${ctx.keypad ? 'pin or text_code' : 'text_code'}.`;
}

/** Whether the contact was verified on the call by a method its direction accepts (IN-5, OUT-6; Q21). */
function verifiedOn(verified: readonly VerifiedContact[], contactId: ContactId, direction: Direction): boolean {
  return verified.some(
    (entry) => entry.contactId === contactId && VERIFY_CALLER_METHODS[direction].includes(entry.method),
  );
}

/** Whom verifyCaller checks (10.3; Q21), or the refusal the interface names. */
function whomToVerify(
  org: OrgBook,
  ctx: CallContext,
  appointmentId: AppointmentId | undefined,
): FakeAppointmentContact {
  if (ctx.direction === 'outbound') {
    const task = org.tasks.get(ctx.taskId);
    if (task === undefined) throw new DomainError('not_found', "This call's task doesn't exist.");
    if (appointmentId !== undefined && !(task.subject?.kind === 'appointment' && task.subject.id === appointmentId)) {
      throw new DomainError(
        'not_found',
        'No such appointment on this call. Leave appointment_id out to verify the person the call is for.',
      );
    }
    return requireRow(org.contacts, task.contactId, 'contact');
  }
  if (appointmentId !== undefined) {
    const appointment = org.appointments.get(appointmentId);
    if (appointment === undefined) {
      throw new DomainError('not_found', 'No such appointment. Find it with findMyAppointment first.');
    }
    return requireRow(org.contacts, appointment.record.contactId, 'contact');
  }
  const caller = ctx.phone === null ? null : contactByPhone(org, ctx.phone);
  if (caller === null) {
    throw new DomainError(
      'not_found',
      "No one is on file with the caller's number. Find the appointment with findMyAppointment and pass its appointment_id.",
    );
  }
  return caller;
}

/** Why the appointment can't take the change as it stands (10.3 changeAppointment `refused`), or null. */
function refusalOf(record: AppointmentRecord, action: ChangeAppointmentInput['action'], now: Date): string | null {
  if (record.status === 'cancelled') return 'This appointment was cancelled, so it can no longer be changed.';
  if (record.startsAt.getTime() < now.getTime())
    return 'This appointment has already passed, so it can no longer be changed.';
  if (action === 'confirm' && record.status === 'requested') {
    return 'This appointment is still waiting for the organization to confirm it, so it can only be confirmed once they have.';
  }
  return null;
}

/**
 * Whether a change waits for the organization (10.3 changeAppointment `requested`): when `mode` is
 * `request`, when the service can't be booked by phone, and, on a service whose bookings the
 * organization approves, for a new time only. A cancellation or a confirmation adds nothing to the
 * calendar, so there it takes effect at once (review item 27).
 */
function changeWaits(booking: ServiceBooking, input: ChangeAppointmentInput): boolean {
  if (input.mode === 'request' || booking === 'none') return true;
  return booking === 'request' && input.action === 'reschedule';
}

/** Makes the change at once (10.3 changeAppointment) and answers its result. */
function applyChange(
  org: OrgBook,
  row: AppointmentRow,
  action: ChangeAppointmentInput['action'],
  slot: SlotRow | null,
): 'cancelled' | 'rescheduled' | 'confirmed' {
  const record = row.record;
  if (action === 'confirm') {
    record.status = 'confirmed';
    return 'confirmed';
  }
  if (action === 'reschedule' && slot === null) throw new Error('a reschedule moves to a slot');
  if (row.slotId !== null) {
    const held = org.slots.get(row.slotId);
    if (held !== undefined && held.heldBy === record.id) held.heldBy = null;
    row.slotId = null;
  }
  if (action === 'cancel' || slot === null) {
    record.status = 'cancelled';
    return 'cancelled';
  }
  const times = slotTimes(org, slot);
  record.startsAt = times.startsAt;
  record.endsAt = times.endsAt;
  record.staffId = slot.staffId;
  if (record.status === 'confirmed') record.status = 'booked';
  slot.heldBy = record.id;
  row.slotId = slot.id;
  return 'rescheduled';
}

function listedStatus(status: AppointmentStatus): ToolAppointment['status'] | null {
  return status === 'cancelled' ? null : status;
}

function toolSlot(org: OrgBook, slot: SlotRow): ToolSlot {
  return {
    id: slot.id,
    date: slot.date,
    weekday: weekdayOf(slot.date),
    start_time: slot.start,
    end_time: slot.end,
    staff_name: slot.staffId === null ? null : (org.staff.get(slot.staffId)?.name ?? null),
  };
}

/**
 * An appointment as findMyAppointment shows it (ToolAppointmentSchema; Q21): until its owner is
 * verified on the call, the name is initials and the service and time are null.
 */
function toolAppointment(org: OrgBook, row: AppointmentRow, verified: boolean): ToolAppointment {
  const record = row.record;
  const status = listedStatus(record.status);
  if (status === null) throw new Error('a cancelled appointment is never listed');
  const wall = wallClockOf(record.startsAt, org.timeZone);
  return {
    id: record.id,
    service: verified ? requireRow(org.services, record.serviceId, 'service').name : null,
    date: wall.date,
    weekday: weekdayOf(wall.date),
    time: verified ? wall.time : null,
    name_masked: verified ? record.name : initialsOf(record.name),
    status,
  };
}

function copyRecord(record: AppointmentRecord): AppointmentRecord {
  return {
    ...record,
    startsAt: new Date(record.startsAt.getTime()),
    endsAt: new Date(record.endsAt.getTime()),
    createdAt: new Date(record.createdAt.getTime()),
  };
}

function slotTimes(org: OrgBook, slot: SlotRow): { startsAt: Date; endsAt: Date } {
  return {
    startsAt: new Date(instantOf(slot.date, slot.start, org.timeZone)),
    endsAt: new Date(instantOf(slot.date, slot.end, org.timeZone)),
  };
}

// Wall-clock time in a time zone (Q22) ------------------------------------------------------------

const wallClockFormats = new Map<TimeZone, Intl.DateTimeFormat>();

function wallClockFormat(timeZone: TimeZone): Intl.DateTimeFormat {
  let format = wallClockFormats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    wallClockFormats.set(timeZone, format);
  }
  return format;
}

/** What a clock in the time zone reads at the instant, written as if it were UTC. */
function wallMsOf(instantMs: number, timeZone: TimeZone): number {
  const fields = new Map<string, number>();
  for (const part of wallClockFormat(timeZone).formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') fields.set(part.type, Number(part.value));
  }
  const field = (name: string): number => fields.get(name) ?? 0;
  return Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'));
}

/** The time zone's offset from UTC at the instant, in milliseconds. */
function offsetMsAt(instantMs: number, timeZone: TimeZone): number {
  const whole = Math.floor(instantMs / 1000) * 1000;
  return wallMsOf(whole, timeZone) - whole;
}

function wallMsFromParts(date: LocalDate, time: LocalTime | '24:00'): number {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute);
}

/** The instants at which a clock in the time zone reads that date and time, earliest first: none in a DST gap, two in an overlap. */
function instantsOf(date: LocalDate, time: LocalTime | '24:00', timeZone: TimeZone): number[] {
  const wall = wallMsFromParts(date, time);
  const offsets = new Set([wall - DAY_MS, wall, wall + DAY_MS].map((probe) => offsetMsAt(probe, timeZone)));
  return [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => wallMsOf(instant, timeZone) === wall)
    .sort((a, b) => a - b);
}

/**
 * The instant of a wall-clock date and time in the time zone: the earlier one when the clocks go back
 * and the time happens twice. Callers check first that the time exists: one the clocks skip is a bug.
 */
function instantOf(date: LocalDate, time: LocalTime | '24:00', timeZone: TimeZone): number {
  const [earliest] = instantsOf(date, time, timeZone);
  if (earliest === undefined) throw new Error(`${date} ${time} doesn't exist in ${timeZone}: the clocks skip it`);
  return earliest;
}

/**
 * Whether wall-clock times on a date make a slot ToolSlotSchema allows (Q22): its start and end each
 * happen exactly once that day, so neither is a time the clocks skip or repeat, and no clock change
 * falls inside it, so it lasts exactly as long as its times say. `24:00` is the next day's 00:00.
 */
function fitsClocks(date: LocalDate, start: LocalTime, end: LocalTime | '24:00', timeZone: TimeZone): boolean {
  const starts = instantsOf(date, start, timeZone);
  const ends = instantsOf(date, end, timeZone);
  const [startsAt] = starts;
  const [endsAt] = ends;
  if (starts.length !== 1 || ends.length !== 1 || startsAt === undefined || endsAt === undefined) return false;
  return endsAt - startsAt === wallMsFromParts(date, end) - wallMsFromParts(date, start);
}

/** Whether findOpenings may offer the slot, in the organization's time zone now (fitsClocks). */
function offerable(org: OrgBook, slot: SlotRow): boolean {
  return fitsClocks(slot.date, slot.start, slot.end, org.timeZone);
}

/** The date and time a clock in the time zone reads at the instant. */
function wallClockOf(instant: Date, timeZone: TimeZone): { date: LocalDate; time: LocalTime } {
  const iso = new Date(wallMsOf(instant.getTime(), timeZone)).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

function addDays(date: LocalDate, days: number): LocalDate {
  return new Date(wallMsFromParts(date, '00:00') + days * DAY_MS).toISOString().slice(0, 10);
}
