// Test helpers: this package's services over the test database, with a clock the test moves and the
// contracts' fakes for every other domain (AGENTS.md rule 3). One stand-in is not a fake of the
// contracts, because the database needs real rows: `DbContacts` reads and writes `core.contacts` and
// their phone identities (`core.contact_identities`), which `appointments.contact_id` references, as
// the core module's ContactService does, as the core module. Services are this package's own
// (`appointments.services`); the closures still come from FakeKnowledgeService. Rows of other modules
// (core's organizations, calls' calls and tasks and messages) are written as those modules
// (`inModule`), as their own code would.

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
  OrgTransaction,
  ServiceBooking,
  ServiceId,
  TaskService,
  VerifyCallerMethod,
} from '@devresponse/voice-contracts';
import {
  FakeAppointmentBook,
  FakeCallerVerification,
  type FakeEventSink,
  FakeKnowledgeService,
  FakeTaskService,
} from '@devresponse/voice-contracts/fakes';
import type { AppointmentServiceDriver, AppointmentSuiteAppointment } from '@devresponse/voice-contracts/suites';
import { createLogger, type Logger, newId } from '@devresponse/voice-core';
import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { inModuleSend, ModuleEventSink, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { PostgresAppointmentService } from '../src/appointments.ts';
import { addAvailabilityRule, addStaff } from '../src/availability.ts';
import { scoped } from '../src/db.ts';
import type { AppointmentDeps } from '../src/deps.ts';
import { checkedService, ServiceStore } from '../src/services.ts';
import { instantsOf, parseMinutes, weekdayNumber } from '../src/time.ts';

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

/**
 * ContactService over `core.contacts` and their phone identities, as the core module's: unique per
 * organization and number. Runs as the core module, nested in the caller's module.
 */
export class DbContacts implements Pick<ContactService, 'get' | 'findByNumber' | 'findOrCreate'> {
  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    return inModule(tx, 'core', async (db) => {
      const row = await contactQuery(db, tx.orgId).where('core.contacts.id', '=', id).executeTakeFirst();
      return row === undefined ? null : toContact(row);
    });
  }

  async findByNumber(tx: OrgTransaction, phone: E164): Promise<ContactRecord | null> {
    return inModule(tx, 'core', async (db) => {
      const row = await contactQuery(db, tx.orgId).where('i.value_norm', '=', phone).executeTakeFirst();
      return row === undefined ? null : toContact(row);
    });
  }

  async findOrCreate(tx: OrgTransaction, input: { phone: E164; name?: string | null }): Promise<ContactRecord> {
    const found = await this.findByNumber(tx, input.phone);
    if (found !== null) return found;
    const id = newId('contact');
    await insertContact(tx, { id, phone: input.phone, name: input.name ?? null });
    const made = await this.get(tx, id);
    if (made === null) throw new Error('the contact just written is missing');
    return made;
  }
}

/** The join builder contactQuery's untyped transaction hands its join. */
interface JoinOn {
  onRef(left: string, op: string, right: string): JoinOn;
  on(column: string, op: string, value: unknown): JoinOn;
}

// biome-ignore lint/suspicious/noExplicitAny: the core module's Kysely transaction, as inModule gives it
function contactQuery(db: any, orgId: OrgId) {
  return db
    .selectFrom('core.contacts')
    .innerJoin('core.contact_identities as i', (join: JoinOn) =>
      join.onRef('i.contact_id', '=', 'core.contacts.id').on('i.kind', '=', 'phone').on('i.is_primary', '=', true),
    )
    .select([
      'core.contacts.id as id',
      'i.value_norm as phone',
      'core.contacts.display_name as name',
      'core.contacts.timezone as timezone',
      'core.contacts.locale as locale',
      'core.contacts.blocked_at as blocked_at',
      'core.contacts.created_at as created_at',
    ])
    .where('core.contacts.org_id', '=', orgId);
}

/** Writes a contact and its primary phone identity as the core module. */
export async function insertContact(
  tx: OrgTransaction,
  contact: { id: ContactId; phone: E164; name: string | null },
): Promise<void> {
  await inModule(tx, 'core', async (db) => {
    await db
      .insertInto('core.contacts')
      .values({ id: contact.id, org_id: tx.orgId, display_name: contact.name })
      .execute();
    await db
      .insertInto('core.contact_identities')
      .values({
        id: newId('contact'),
        org_id: tx.orgId,
        contact_id: contact.id,
        kind: 'phone',
        value: contact.phone,
        value_norm: contact.phone,
        is_primary: true,
        source_module: 'calls',
      })
      .execute();
  });
}

function toContact(row: {
  id: string;
  phone: string;
  name: string | null;
  timezone: string | null;
  locale: string | null;
  blocked_at: Date | null;
  created_at: Date;
}): ContactRecord {
  return {
    id: row.id,
    phone: row.phone as E164,
    name: row.name,
    email: null,
    timeZone: row.timezone,
    locale: row.locale,
    blockedAt: row.blocked_at,
    createdAt: row.created_at,
  };
}

/** A job a service sent through `deps.jobs()`. */
export interface SentJob {
  name: string;
  data: unknown;
  singletonKey: string | undefined;
  /** Sent in the caller's transaction (`{ tx }`). */
  inTx: boolean;
}

export interface Harness {
  clock: ManualClock;
  /** The closures (openingHours); services are the database's (`appointments.services`). */
  knowledge: FakeKnowledgeService;
  contacts: DbContacts;
  events: FakeEventSink;
  /** Its book holds only what `markVerified` needs: the contacts verified on calls. */
  verification: FakeCallerVerification;
  verificationBook: FakeAppointmentBook;
  tasks: FakeTaskService;
  deps: AppointmentDeps;
  appointments: PostgresAppointmentService;
  /** The jobs the services sent, oldest first. */
  sentJobs: SentJob[];
}

export function harness(options: { logger?: Logger } = {}): Harness {
  const clock = new ManualClock();
  const knowledge = new FakeKnowledgeService({ now: clock.now });
  const contacts = new DbContacts();
  const events = new ModuleEventSink({ now: clock.now });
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
  const sentJobs: SentJob[] = [];
  const deps: AppointmentDeps = {
    now: clock.now,
    logger: () => logger,
    knowledge: () => knowledge as Pick<KnowledgeService, 'openingHours'>,
    contacts: () => contacts,
    verification: () => verification,
    tasks: () => tasks as Pick<TaskService, 'get'>,
    events: () => events,
    jobs: () => ({
      send: inModuleSend(async (definition, data, sendOptions) => {
        sentJobs.push({
          name: definition.name,
          data,
          singletonKey: sendOptions?.singletonKey,
          inTx: sendOptions?.tx !== undefined,
        });
        return `job_${sentJobs.length}`;
      }),
    }),
  };
  const appointments = new PostgresAppointmentService({ deps });
  holder.appointments = appointments;
  return { clock, knowledge, contacts, events, verification, verificationBook, tasks, deps, appointments, sentJobs };
}

const orgNumbers = new Map<OrgId, E164>();

/** The organization's own number (`phone_numbers`), a fictional one per organization. */
export function orgNumber(orgId: OrgId): E164 {
  let number = orgNumbers.get(orgId);
  if (number === undefined) {
    // Area code 438, so it never equals a caller's number in 514 (fictional 555-01xx either way).
    number = `+143855501${String(orgNumbers.size % 100).padStart(2, '0')}`;
    orgNumbers.set(orgId, number);
  }
  return number;
}

/** Inserts the organization's `core.orgs` row, its agent and its number unless it has them, as core. */
export async function ensureOrg(
  database: TestDatabaseHandle,
  orgId: OrgId,
  timezone = 'America/Toronto',
): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', async (db) => {
      await db
        .insertInto('core.orgs')
        .values({ id: orgId, name: `Test ${orgId}`, timezone, locale: 'en-CA' })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      await db
        .insertInto('core.agents')
        .values({ id: agentOf(orgId), org_id: orgId, name: 'Front desk' })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      await db
        .insertInto('core.phone_numbers')
        .values({
          id: `num_${orgId}`,
          org_id: orgId,
          agent_id: agentOf(orgId),
          e164: orgNumber(orgId),
          carrier: 'twilio',
          carrier_number_id: `PN_${orgId}`,
          credential_id: 'env:twilio',
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
    }),
  );
}

/** Sets the organization's time zone (`core.orgs.timezone`), as core. */
export async function setOrgTimeZone(database: TestDatabaseHandle, orgId: OrgId, timezone: string): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (db) => db.updateTable('core.orgs').set({ timezone }).where('id', '=', orgId).execute()),
  );
}

/** The agent `ensureOrg` makes for the organization. */
export function agentOf(orgId: OrgId): string {
  return `agt_${orgId}`;
}

/**
 * Deletes every row of this package's tables, and the staff, contacts, calls and tasks the tests
 * made, each module's as that module's platform role.
 */
export async function clearAppointments(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await inModule(tx, 'appointments', async (db) => {
      await db.deleteFrom('appointments.tool_changes').execute();
      await db.deleteFrom('appointments.change_requests').execute();
      await db.deleteFrom('appointments.appointments').execute();
      await db.deleteFrom('appointments.availability_rules').execute();
      await db.deleteFrom('appointments.services').execute();
    });
    await inModule(tx, 'calls', async (db) => {
      await db.deleteFrom('calls.staff_notices').execute();
      await db.deleteFrom('calls.callback_requests').execute();
      await db.deleteFrom('calls.calls').execute();
      await db.deleteFrom('calls.tasks').execute();
    });
    await inModule(tx, 'core', async (db) => {
      await db.deleteFrom('core.staff').execute();
      await db.deleteFrom('core.contact_identities').execute();
      await db.deleteFrom('core.contacts').execute();
    });
  });
}

/** Writes the outbound call's task row (`calls.tasks`), as the task service would, unless it exists. */
export async function ensureTaskRow(
  database: TestDatabaseHandle,
  orgId: OrgId,
  task: { id: CallTaskId; contactId: ContactId; phone: E164 },
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'calls', (db) =>
      db
        .insertInto('calls.tasks')
        .values({
          id: task.id,
          org_id: orgId,
          contact_id: task.contactId,
          phone: task.phone,
          purpose: 'reminder',
          goal: 'A test task.',
          not_before: new Date(0),
          status: 'in_progress',
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute(),
    ),
  );
}

/** Writes the call's `calls.calls` row, as call setup or the dialer would, unless it exists. */
export async function startCall(database: TestDatabaseHandle, ctx: CallContext): Promise<void> {
  await ensureOrg(database, ctx.orgId);
  await withOrg(database.db, ctx.orgId, (tx) =>
    inModule(tx, 'calls', (db) =>
      db
        .insertInto('calls.calls')
        .values({
          id: ctx.callId,
          org_id: ctx.orgId,
          agent_id: agentOf(ctx.orgId),
          direction: ctx.direction,
          from_number: ctx.direction === 'inbound' ? ctx.phone : orgNumber(ctx.orgId),
          to_number: ctx.direction === 'inbound' ? orgNumber(ctx.orgId) : (ctx.phone ?? orgNumber(ctx.orgId)),
          engine: 'gpt-live',
          task_id: ctx.direction === 'outbound' ? ctx.taskId : null,
          status: 'in_progress',
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute(),
    ),
  );
}

/** A message taken on the call (`calls.callback_requests`), as the calls module's takeMessage writes it. */
export async function seedCallMessage(
  database: TestDatabaseHandle,
  orgId: OrgId,
  callId: CallId,
  message: { body: string; urgent?: boolean; name?: string; from?: E164; at: Date },
): Promise<string> {
  const id = newId('message', message.at.getTime());
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'calls', (db) =>
      db
        .insertInto('calls.callback_requests')
        .values({
          id,
          org_id: orgId,
          call_id: callId,
          name: message.name ?? null,
          from_number: message.from ?? null,
          callback_number: message.from ?? null,
          body: message.body,
          urgent: message.urgent ?? false,
          created_at: message.at,
          updated_at: message.at,
        })
        .execute(),
    ),
  );
  return id;
}

/** Inserts a contact with its number on file. */
export async function seedContact(
  database: TestDatabaseHandle,
  orgId: OrgId,
  seed: { phone: E164; name: string },
): Promise<ContactId> {
  await ensureOrg(database, orgId);
  const id = newId('contact');
  await withOrg(database.db, orgId, (tx) => insertContact(tx, { id, phone: seed.phone, name: seed.name }));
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
      await setOrgTimeZone(database, orgId, timeZone);
      h.knowledge.setHours(orgId, { timeZone, weekly: [], closures: [] });
      h.verificationBook.setTimeZone(orgId, timeZone);
    },
    seedService: (orgId, seed) => seedService(database, h, orgId, seed),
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
    setServiceBooking: (orgId, service, booking) => setServiceBooking(database, orgId, service, booking),
    contact: (orgId, id) =>
      inOrg(orgId, async (tx) => {
        const found = await h.contacts.get(tx, id);
        return found === null ? null : { phone: found.phone, name: found.name };
      }),
    startCall: (ctx) => startCall(database, ctx),
  };
}

/** A service with every field (`appointments.services`), as the API makes one. */
export async function addService(
  database: TestDatabaseHandle,
  h: Harness,
  orgId: OrgId,
  fields: Omit<OfferedService, 'id'>,
): Promise<{ id: ServiceId }> {
  await ensureOrg(database, orgId);
  const store = new ServiceStore({ now: h.clock.now });
  return withOrg(database.db, orgId, (tx) =>
    scoped(tx, async () => ({ id: (await store.create(tx, checkedService(fields))).id as ServiceId })),
  );
}

/** A service the organization offers (`appointments.services`), as the API makes one. */
export async function seedService(
  database: TestDatabaseHandle,
  h: Harness,
  orgId: OrgId,
  seed: { name: string; booking: ServiceBooking },
): Promise<ServiceId> {
  await ensureOrg(database, orgId);
  const store = new ServiceStore({ now: h.clock.now });
  return withOrg(database.db, orgId, (tx) =>
    scoped(tx, async () => {
      const made = await store.create(
        tx,
        checkedService({
          name: seed.name,
          description: null,
          durationMinutes: null,
          price: null,
          priceNote: null,
          booking: seed.booking,
        }),
      );
      return made.id as ServiceId;
    }),
  );
}

/** Changes a service's booking in place (AppointmentServiceDriver.setServiceBooking). */
export async function setServiceBooking(
  database: TestDatabaseHandle,
  orgId: OrgId,
  service: ServiceId,
  booking: ServiceBooking,
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('appointments.services')
        .set({ booking })
        .where('org_id', '=', orgId)
        .where('id', '=', service)
        .execute(),
    ),
  );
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
      await inModule(tx, 'core', (db) =>
        db.selectFrom('core.orgs').select('timezone').where('id', '=', orgId).executeTakeFirstOrThrow(),
      )
    ).timezone;
    const startsAt = instantsOf(seed.date, parseMinutes(seed.start), timezone)[0];
    const endsAt = instantsOf(seed.date, parseMinutes(seed.end), timezone)[0];
    if (startsAt === undefined || endsAt === undefined)
      throw new Error('a seeded appointment at a time the clocks skip');
    const id = newId('appointment');
    await scoped(tx, (db) =>
      db
        .insertInto('appointments.appointments')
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
        .execute(),
    );
    return id;
  });
}

export async function contactPhone(database: TestDatabaseHandle, orgId: OrgId, contact: ContactId): Promise<E164> {
  return withOrg(database.db, orgId, async (tx) => {
    const found = await new DbContacts().get(tx, contact);
    if (found === null) throw new Error(`no contact ${contact}`);
    return found.phone;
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
  await ensureTaskRow(database, orgId, { id: result.task.id, contactId: seed.contact, phone });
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
