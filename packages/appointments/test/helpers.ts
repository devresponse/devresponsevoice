// Test helpers: this package's services over the test database, with a clock the test moves and the
// contracts' fakes for every other domain (AGENTS.md rule 3). Two stand-ins are not fakes of the
// contracts, because the database needs real rows: `DbContacts` reads and writes F2's `contacts`
// table, which `appointments.contact_id` references, as W1-API's ContactService does; and
// `KnowledgeWithBooking` lets a test change a service's booking on FakeKnowledgeService, which has
// no control for it. Calls are written to `calls` when a suite starts one (`startCall`).

import type {
  AppointmentId,
  CallContext,
  CallId,
  CallTaskId,
  ContactId,
  ContactRecord,
  ContactService,
  E164,
  KnowledgeService,
  OfferedService,
  OrgId,
  OrgOpeningHours,
  OrgTransaction,
  ServiceBooking,
  ServiceId,
  VerifyCallerMethod,
} from '@devresponse/voice-contracts';
import {
  FakeAppointmentBook,
  FakeCallerVerification,
  FakeEventSink,
  FakeKnowledgeService,
  FakeTaskService,
} from '@devresponse/voice-contracts/fakes';
import type { AppointmentServiceDriver, AppointmentSuiteAppointment } from '@devresponse/voice-contracts/suites';
import { createLogger, type Logger, newId } from '@devresponse/voice-core';
import { orgDb, platformDb, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { PostgresAppointmentService } from '../src/appointments.ts';
import { addAvailabilityRule, addStaff } from '../src/availability.ts';
import type { AppointmentDeps } from '../src/deps.ts';
import type { AppointmentTables } from '../src/tables.ts';
import { instantsOf, parseMinutes, weekdayNumber } from '../src/time.ts';

type Db = AppointmentTables & VoiceDatabase;

/** A clock a test sets and moves by hand. */
export class ManualClock {
  #ms = Date.parse('2026-12-07T14:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date | string): void {
    this.#ms = new Date(at).getTime();
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

export const silentLogger: Logger = createLogger({ write: () => {} });

/** A logger that keeps each line, parsed. */
export function memoryLogger(): { logger: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

/** ContactService over F2's `contacts` table, as W1-API's: unique per organization and number. */
export class DbContacts implements Pick<ContactService, 'get' | 'findByNumber' | 'findOrCreate'> {
  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    const row = await orgDb(tx).selectFrom('contacts').selectAll().where('id', '=', id).executeTakeFirst();
    return row === undefined ? null : toContact(row);
  }

  async findByNumber(tx: OrgTransaction, phone: E164): Promise<ContactRecord | null> {
    const row = await orgDb(tx).selectFrom('contacts').selectAll().where('e164', '=', phone).executeTakeFirst();
    return row === undefined ? null : toContact(row);
  }

  async findOrCreate(tx: OrgTransaction, input: { phone: E164; name?: string | null }): Promise<ContactRecord> {
    const found = await this.findByNumber(tx, input.phone);
    if (found !== null) return found;
    const row = await orgDb(tx)
      .insertInto('contacts')
      .values({ id: newId('contact'), org_id: tx.orgId, e164: input.phone, name: input.name ?? null })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toContact(row);
  }
}

function toContact(row: {
  id: string;
  e164: string | null;
  name: string | null;
  email: string | null;
  timezone: string | null;
  locale: string | null;
  blocked_at: Date | null;
  created_at: Date;
}): ContactRecord {
  return {
    id: row.id,
    phone: row.e164 as E164,
    name: row.name,
    email: row.email,
    timeZone: row.timezone,
    locale: row.locale,
    blockedAt: row.blocked_at,
    createdAt: row.created_at,
  };
}

/** FakeKnowledgeService with a booking a test can change per service. */
export class KnowledgeWithBooking implements Pick<KnowledgeService, 'findService' | 'openingHours'> {
  readonly fake: FakeKnowledgeService;
  readonly #booking = new Map<string, ServiceBooking>();

  constructor(fake: FakeKnowledgeService) {
    this.fake = fake;
  }

  setBooking(orgId: OrgId, service: ServiceId, booking: ServiceBooking): void {
    this.#booking.set(JSON.stringify([orgId, service]), booking);
  }

  async findService(tx: OrgTransaction, ref: string): Promise<OfferedService | null> {
    const found = await this.fake.findService(tx, ref);
    if (found === null) return null;
    return { ...found, booking: this.#booking.get(JSON.stringify([tx.orgId, found.id])) ?? found.booking };
  }

  openingHours(tx: OrgTransaction): Promise<OrgOpeningHours> {
    return this.fake.openingHours(tx);
  }
}

export interface Harness {
  clock: ManualClock;
  knowledge: KnowledgeWithBooking;
  contacts: DbContacts;
  events: FakeEventSink;
  /** Its book holds only what `markVerified` needs: the contacts verified on calls. */
  verification: FakeCallerVerification;
  verificationBook: FakeAppointmentBook;
  tasks: FakeTaskService;
  deps: AppointmentDeps;
  appointments: PostgresAppointmentService;
}

export function harness(options: { logger?: Logger } = {}): Harness {
  const clock = new ManualClock();
  const knowledge = new KnowledgeWithBooking(new FakeKnowledgeService({ now: clock.now }));
  const contacts = new DbContacts();
  const events = new FakeEventSink({ now: clock.now });
  const verificationBook = new FakeAppointmentBook({ now: clock.now });
  const verification = new FakeCallerVerification({ book: verificationBook, attemptsPerCall: 3 });
  const holder: { appointments?: PostgresAppointmentService } = {};
  const tasks = new FakeTaskService({
    now: clock.now,
    callbackDelaySeconds: 0,
    appointments: {
      get: (tx, id) => {
        if (holder.appointments === undefined) throw new Error('not wired');
        return holder.appointments.get(tx, id);
      },
    },
  });
  const logger = options.logger ?? silentLogger;
  const deps: AppointmentDeps = {
    now: clock.now,
    logger: () => logger,
    knowledge: () => knowledge,
    contacts: () => contacts,
    verification: () => verification,
    tasks: () => tasks,
    events: () => events,
  };
  const appointments = new PostgresAppointmentService({ deps });
  holder.appointments = appointments;
  return { clock, knowledge, contacts, events, verification, verificationBook, tasks, deps, appointments };
}

/** Inserts the organization's `orgs` row and its agent unless it has them. */
export async function ensureOrg(
  database: TestDatabaseHandle,
  orgId: OrgId,
  timezone = 'America/Toronto',
): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb<VoiceDatabase>(tx);
    await db
      .insertInto('orgs')
      .values({ id: orgId, name: `Test ${orgId}`, timezone, locale: 'en-CA' })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
    await db
      .insertInto('agents')
      .values({ id: agentOf(orgId), org_id: orgId, name: 'Front desk' })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  });
}

/** The agent `ensureOrg` makes for the organization. */
export function agentOf(orgId: OrgId): string {
  return `agt_${orgId}`;
}

/** Deletes every row of this package's tables, and the contacts and calls the tests made, as the platform. */
export async function clearAppointments(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb<Db>(tx);
    await db.deleteFrom('appointment_tool_changes').execute();
    await db.deleteFrom('appointment_change_requests').execute();
    await db.deleteFrom('appointments').execute();
    await db.deleteFrom('availability_rules').execute();
    await db.deleteFrom('staff').execute();
    await db.deleteFrom('calls').execute();
    await db.deleteFrom('contacts').execute();
  });
}

/** Writes the call's `calls` row, as call setup or the dialer would, unless it exists. */
export async function startCall(database: TestDatabaseHandle, ctx: CallContext): Promise<void> {
  await ensureOrg(database, ctx.orgId);
  await withOrg(database.db, ctx.orgId, (tx) =>
    orgDb(tx)
      .insertInto('calls')
      .values({
        id: ctx.callId,
        org_id: ctx.orgId,
        agent_id: agentOf(ctx.orgId),
        direction: ctx.direction,
        from_number: ctx.direction === 'inbound' ? ctx.phone : '+15145550190',
        to_number: ctx.direction === 'inbound' ? '+15145550190' : ctx.phone,
        engine: 'gpt-live',
        task_id: ctx.direction === 'outbound' ? ctx.taskId : null,
        status: 'in_progress',
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
}

/** Inserts a contact with its number on file. */
export async function seedContact(
  database: TestDatabaseHandle,
  orgId: OrgId,
  seed: { phone: E164; name: string },
): Promise<ContactId> {
  await ensureOrg(database, orgId);
  const id = newId('contact');
  await withOrg(database.db, orgId, (tx) =>
    orgDb(tx).insertInto('contacts').values({ id, org_id: orgId, e164: seed.phone, name: seed.name }).execute(),
  );
  return id;
}

/** The suite's driver over the test database (AppointmentServiceDriver): each call its own transaction. */
export function appointmentDriver(database: TestDatabaseHandle, h: Harness): AppointmentServiceDriver {
  const inOrg = async <T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T> => {
    await ensureOrg(database, orgId);
    return withOrg(database.db, orgId, work);
  };
  return {
    inTransaction: async (orgId, work) => {
      await ensureOrg(database, orgId);
      return database.driver.inTransaction(orgId, work);
    },
    setNow: (at) => h.clock.set(at),
    setTimeZone: async (orgId, timeZone) => {
      await ensureOrg(database, orgId, timeZone);
      await withPlatform(database.db, (tx) =>
        platformDb(tx).updateTable('orgs').set({ timezone: timeZone }).where('id', '=', orgId).execute(),
      );
      h.knowledge.fake.setHours(orgId, { timeZone, weekly: [], closures: [] });
      h.verificationBook.setTimeZone(orgId, timeZone);
    },
    seedService: (orgId, seed) =>
      h.knowledge.fake.addService(orgId, {
        name: seed.name,
        description: null,
        durationMinutes: null,
        price: null,
        priceNote: null,
        booking: seed.booking,
      }).id,
    seedStaff: (orgId, seed) => inOrg(orgId, async (tx) => (await addStaff(tx, seed, h.clock.now())).id),
    seedOpenings: (orgId, seed) =>
      inOrg(orgId, async (tx) => {
        for (const slot of seed.slots) {
          await addAvailabilityRule(
            tx,
            {
              serviceId: seed.service,
              staffId: seed.staff,
              weekday: weekdayNumber(seed.date),
              start: slot.start,
              end: slot.end,
              validFrom: seed.date,
              validTo: seed.date,
              slotMinutes: parseMinutes(slot.end) - parseMinutes(slot.start),
            },
            h.clock.now(),
          );
        }
      }),
    seedContact: (orgId, seed) => seedContact(database, orgId, seed),
    seedAppointment: (orgId, seed) => seedAppointment(database, orgId, seed),
    seedOutboundTask: (orgId, seed) => seedOutboundTask(database, h, orgId, seed),
    verifyOnCall: (orgId, callId, contact, method) => verifyOnCall(database, h, orgId, callId, contact, method),
    setServiceBooking: (orgId, service, booking) => h.knowledge.setBooking(orgId, service, booking),
    contact: (orgId, id) =>
      inOrg(orgId, async (tx) => {
        const found = await h.contacts.get(tx, id);
        return found === null ? null : { phone: found.phone, name: found.name };
      }),
    startCall: (ctx) => startCall(database, ctx),
  };
}

/** An appointment at a time of its own, holding no slot (AppointmentServiceDriver.seedAppointment). */
export async function seedAppointment(
  database: TestDatabaseHandle,
  orgId: OrgId,
  seed: AppointmentSuiteAppointment,
): Promise<AppointmentId> {
  await ensureOrg(database, orgId);
  return withOrg(database.db, orgId, async (tx) => {
    const timezone = (
      await orgDb(tx).selectFrom('orgs').select('timezone').where('id', '=', orgId).executeTakeFirstOrThrow()
    ).timezone;
    const startsAt = instantsOf(seed.date, parseMinutes(seed.start), timezone)[0];
    const endsAt = instantsOf(seed.date, parseMinutes(seed.end), timezone)[0];
    if (startsAt === undefined || endsAt === undefined)
      throw new Error('a seeded appointment at a time the clocks skip');
    const id = newId('appointment');
    await orgDb<Db>(tx)
      .insertInto('appointments')
      .values({
        id,
        org_id: orgId,
        contact_id: seed.contact,
        service_id: seed.service,
        staff_id: seed.staff,
        name: seed.name,
        starts_at: startsAt,
        ends_at: endsAt,
        status: seed.status,
      })
      .execute();
    return id;
  });
}

async function contactPhone(database: TestDatabaseHandle, orgId: OrgId, contact: ContactId): Promise<E164> {
  return withOrg(database.db, orgId, async (tx) => {
    const row = await orgDb(tx)
      .selectFrom('contacts')
      .select(['e164'])
      .where('id', '=', contact)
      .executeTakeFirstOrThrow();
    return row.e164 as E164;
  });
}

/** The task an outbound call runs for, made by FakeTaskService (TaskService.get). */
export async function seedOutboundTask(
  database: TestDatabaseHandle,
  h: Harness,
  orgId: OrgId,
  seed: { contact: ContactId; subject: AppointmentId | null },
): Promise<CallTaskId> {
  const phone = await contactPhone(database, orgId, seed.contact);
  if (!h.tasks.contactsOf(orgId).some((contact) => contact.id === seed.contact)) {
    h.tasks.seedContact(orgId, { id: seed.contact, phone });
  }
  const result = await withOrg(database.db, orgId, (tx) =>
    h.tasks.create(tx, {
      contactId: seed.contact,
      purpose: seed.subject === null ? 'callback' : 'reminder',
      goal: 'Remind them of the appointment.',
      subject: seed.subject === null ? null : { kind: 'appointment', id: seed.subject },
    }),
  );
  if (!result.created) throw new Error(`the fake task service refused the task: ${result.reason}`);
  return result.task.id;
}

/** Marks the contact verified on the call in the fake verification (AppointmentServiceDriver.verifyOnCall). */
export async function verifyOnCall(
  database: TestDatabaseHandle,
  h: Harness,
  orgId: OrgId,
  callId: CallId,
  contact: ContactId,
  method: VerifyCallerMethod,
): Promise<void> {
  if (h.verificationBook.contact(orgId, contact) === null) {
    const phone = await contactPhone(database, orgId, contact);
    h.verificationBook.addContact(orgId, { id: contact, phone, name: 'Contact' });
  }
  h.verification.markVerified(orgId, callId, contact, method);
}
