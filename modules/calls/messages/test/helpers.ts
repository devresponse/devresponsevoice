// Test helpers: this package's services over the test database, with a clock the test moves and the
// contracts' fakes for every other domain (AGENTS.md rule 3). Two stand-ins are not fakes of the
// contracts, because the database needs real rows: `DbContacts` reads and writes F2's `contacts`
// table, which `appointments.contact_id` references, as W1-API's ContactService does; and
// `KnowledgeWithBooking` lets a test change a service's booking on FakeKnowledgeService, which has
// no control for it. Calls are written to `calls` when a suite starts one (`startCall`).

import type {
  AdapterLookup,
  AllowanceUseCheck,
  AllowanceUseRefusal,
  AppointmentId,
  BillingLimits,
  CallbackTaskInput,
  CallbackTaskResult,
  CallContext,
  CallId,
  CallTask,
  CallTaskId,
  ConsentService,
  ContactId,
  ContactRecord,
  ContactService,
  CountableTextSegments,
  Credential,
  CredentialBinding,
  CredentialResolver,
  E164,
  KnowledgeService,
  OfferedService,
  OrgId,
  OrgOpeningHours,
  OrgTransaction,
  ServiceBooking,
  ServiceId,
  TaskService,
  VerifyCallerMethod,
} from '@devresponse/voice-contracts';
import { OwnCarrierUnavailableError } from '@devresponse/voice-contracts';
import {
  FakeAppointmentBook,
  FakeCallerVerification,
  FakeEventSink,
  FakeKnowledgeService,
  FakeTaskService,
} from '@devresponse/voice-contracts/fakes';
import type {
  AppointmentServiceDriver,
  AppointmentSuiteAppointment,
  CallerVerificationDriver,
  MessageCallbackRequest,
  MessageServiceDriver,
} from '@devresponse/voice-contracts/suites';
import { createLogger, type Logger, newId } from '@devresponse/voice-core';
import { orgDb, platformDb, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { sql } from 'kysely';
import { PostgresAppointmentService } from '../src/appointments.ts';
import { addAvailabilityRule, addStaff } from '../src/availability.ts';
import type { AppointmentDeps } from '../src/deps.ts';
import { PostgresMessageService } from '../src/messages.ts';
import type { AppointmentTables } from '../src/tables.ts';
import { instantsOf, parseMinutes, weekdayNumber } from '../src/time.ts';
import { type PostgresCallerVerification, setContactPin } from '../src/verification.ts';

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

/**
 * FakeTaskService as the services see it, recording each callback task made, with what it answered
 * (MessageServiceDriver.callbackRequests), and failing the next createCallback of an organization on
 * request with a failed SQL statement, which aborts the transaction unless the caller took a
 * savepoint (QUESTIONS.md Q234).
 */
export class RecordingCallbacks implements Pick<TaskService, 'get' | 'createCallback'> {
  readonly #tasks: FakeTaskService;
  readonly #requests: Array<{ orgId: OrgId } & MessageCallbackRequest> = [];
  readonly #failing = new Set<OrgId>();

  constructor(tasks: FakeTaskService) {
    this.#tasks = tasks;
  }

  get(tx: OrgTransaction, id: CallTaskId): Promise<CallTask | null> {
    return this.#tasks.get(tx, id);
  }

  async createCallback(tx: OrgTransaction, input: CallbackTaskInput): Promise<CallbackTaskResult> {
    if (this.#failing.delete(tx.orgId)) {
      await sql`select 1 / 0`.execute(orgDb(tx));
      throw new Error('unreachable: the statement above fails');
    }
    const made = await this.#tasks.createCallback(tx, input);
    this.#requests.push({ orgId: tx.orgId, input, taskId: made.task.id, callback: made.callback });
    return made;
  }

  failNext(orgId: OrgId): void {
    this.#failing.add(orgId);
  }

  requests(orgId: OrgId): MessageCallbackRequest[] {
    return this.#requests.flatMap(({ orgId: of, ...request }) => (of === orgId ? [request] : []));
  }
}

/** A text the stub carrier sent, with the carrier and credential it was bound to. */
export interface StubText {
  carrier: string;
  credentialId: string;
  from: E164;
  to: E164;
  body: string;
  statusUrl?: string;
}

/**
 * What caller verification reads to text a code, in one stub: the adapter lookup's `adapter` (a
 * carrier that records what it sends), the credentials' `byId`, consent's `optedOut`, and the
 * limits' `checkUse` and `countTextSegments`. Test controls are its public fields and methods.
 */
export class TextingWorld
  implements
    Pick<AdapterLookup, 'adapter'>,
    Pick<CredentialResolver, 'byId'>,
    Pick<ConsentService, 'optedOut'>,
    Pick<BillingLimits, 'checkUse' | 'countTextSegments'>
{
  readonly outbox: StubText[] = [];
  readonly optedOutNumbers = new Set<E164>();
  readonly textRefusals = new Map<OrgId, AllowanceUseRefusal>();
  readonly counted: Array<{ orgId: OrgId; segments: number; paidBy: string }> = [];
  readonly lookups: Array<{ dependency: string; id: string; credentialId: string | null }> = [];
  /** Carriers whose sends fail, as a carrier that is down. */
  readonly down = new Set<string>();
  /** Credential IDs whose key can't be read (OwnCarrierUnavailableError `unreadable`). */
  readonly unreadable = new Set<string>();
  /** Credential IDs removed (`byId` answers null). */
  readonly removed = new Set<string>();
  /** Carrier adapter IDs that are coded. */
  readonly coded = new Set<string>(['twilio', 'telnyx']);

  // biome-ignore lint/suspicious/noExplicitAny: the stub stands for any dependency's adapter
  adapter(dependency: string, id: string, bind?: CredentialBinding): any {
    const credentialId = bind !== undefined && 'credential' in bind ? bind.credential.id : null;
    this.lookups.push({ dependency, id, credentialId });
    if (dependency !== 'carrier' || !this.coded.has(id)) return null;
    return {
      sendText: async (message: { from: E164; to: E164; body: string; statusUrl?: string }) => {
        if (this.down.has(id)) throw new Error(`carrier ${id} is down`);
        this.outbox.push({ carrier: id, credentialId: credentialId ?? 'env:default', ...message });
        return { id: `SM${this.outbox.length}`, segments: 1 };
      },
    };
  }

  async byId(id: string): Promise<Credential | null> {
    if (this.unreadable.has(id)) {
      throw new OwnCarrierUnavailableError({
        orgId: 'org_x',
        vendor: 'twilio',
        credentialId: id,
        reason: 'unreadable',
      });
    }
    if (this.removed.has(id)) return null;
    return {
      id,
      source: id.startsWith('env:') ? 'default' : 'org',
      orgId: null,
      routeToken: `rt_${id}`,
      version: 1,
      vendor: 'twilio',
      accountSid: 'AC0',
      apiKeySid: 'SK0',
    } as unknown as Credential;
  }

  async optedOut(_tx: OrgTransaction, phone: E164): Promise<boolean> {
    return this.optedOutNumbers.has(phone);
  }

  async checkUse(tx: OrgTransaction): Promise<AllowanceUseCheck> {
    const refusal = this.textRefusals.get(tx.orgId);
    return refusal === undefined ? { allowed: true } : { allowed: false, reason: refusal };
  }

  async countTextSegments(tx: OrgTransaction, input: CountableTextSegments): Promise<void> {
    this.counted.push({ orgId: tx.orgId, segments: input.segments, paidBy: input.paidBy });
  }

  /** The codes texted, as the caller would read them back, to whom. */
  codes(): Array<{ to: E164; code: string; from: E164 }> {
    return this.outbox.map((text) => ({ to: text.to, from: text.from, code: /\d{6}/.exec(text.body)?.[0] ?? '' }));
  }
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
  knowledge: KnowledgeWithBooking;
  contacts: DbContacts;
  events: FakeEventSink;
  /** Its book holds only what `markVerified` needs: the contacts verified on calls. */
  verification: FakeCallerVerification;
  verificationBook: FakeAppointmentBook;
  tasks: FakeTaskService;
  deps: AppointmentDeps;
  appointments: PostgresAppointmentService;
  messages: PostgresMessageService;
  /** The TaskService the services were given: `tasks`, recording the callbacks asked for. */
  callbacks: RecordingCallbacks;
  /** The jobs the services sent, oldest first. */
  sentJobs: SentJob[];
  /** The carrier, credentials, opt-outs and text allowance the verification reads. */
  texting: TextingWorld;
  /** The createCallback errors `messages` reported (onCallbackFailure), oldest first. */
  callbackFailures: Array<{ orgId: OrgId; error: unknown }>;
}

export function harness(options: { logger?: Logger } = {}): Harness {
  const clock = new ManualClock();
  const knowledge = new KnowledgeWithBooking(new FakeKnowledgeService({ now: clock.now }));
  const contacts = new DbContacts();
  const events = new FakeEventSink({ now: clock.now });
  const verificationBook = new FakeAppointmentBook({ now: clock.now });
  const verification = new FakeCallerVerification({ book: verificationBook, attemptsPerCall: 3 });
  const holder: { appointments?: PostgresAppointmentService; messages?: PostgresMessageService } = {};
  const tasks = new FakeTaskService({
    now: clock.now,
    callbackDelaySeconds: 0,
    appointments: {
      get: (tx, id) => {
        if (holder.appointments === undefined) throw new Error('not wired');
        return holder.appointments.get(tx, id);
      },
    },
    messages: {
      get: (tx, id) => {
        if (holder.messages === undefined) throw new Error('not wired');
        return holder.messages.get(tx, id);
      },
    },
  });
  const logger = options.logger ?? silentLogger;
  const callbackFailures: Array<{ orgId: OrgId; error: unknown }> = [];
  const callbacks = new RecordingCallbacks(tasks);
  const texting = new TextingWorld();
  const sentJobs: SentJob[] = [];
  const deps: AppointmentDeps = {
    now: clock.now,
    logger: () => logger,
    knowledge: () => knowledge,
    contacts: () => contacts,
    verification: () => verification,
    tasks: () => callbacks,
    events: () => events,
    adapters: () => texting,
    credentials: () => texting,
    consent: () => texting,
    limits: () => texting,
    jobs: () => ({
      send: async (definition, data, sendOptions) => {
        sentJobs.push({
          name: definition.name,
          data,
          singletonKey: sendOptions?.singletonKey,
          inTx: sendOptions?.tx !== undefined,
        });
        return `job_${sentJobs.length}`;
      },
    }),
  };
  const appointments = new PostgresAppointmentService({ deps });
  holder.appointments = appointments;
  const messages = new PostgresMessageService({
    deps,
    onCallbackFailure: (error, report) => callbackFailures.push({ orgId: report.orgId, error }),
  });
  holder.messages = messages;
  return {
    clock,
    knowledge,
    contacts,
    events,
    verification,
    verificationBook,
    tasks,
    deps,
    appointments,
    messages,
    callbacks,
    callbackFailures,
    texting,
    sentJobs,
  };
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

/** Inserts the organization's `orgs` row, its agent and its number unless it has them. */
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
    await db
      .insertInto('phone_numbers')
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
    await db.deleteFrom('call_verified_contacts').execute();
    await db.deleteFrom('call_verifications').execute();
    await db.deleteFrom('contact_text_codes').execute();
    await db.deleteFrom('contact_pins').execute();
    await db.deleteFrom('messages').execute();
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
        from_number: ctx.direction === 'inbound' ? ctx.phone : orgNumber(ctx.orgId),
        to_number: ctx.direction === 'inbound' ? orgNumber(ctx.orgId) : ctx.phone,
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

/** A text chat's conversation, which modules/chat/service owns: only what a message needs to name it. */
export async function startConversation(database: TestDatabaseHandle, orgId: OrgId, id: string): Promise<void> {
  await ensureOrg(database, orgId);
  await withPlatform(database.db, async (tx) => {
    const db = platformDb(tx);
    await sql`insert into chat_widgets (id, org_id, public_key, name, websites, color, texts, answer_level)
      values (${`chw_${id}`}, ${orgId}, ${`wk_${id}`}, 'Website', '{}', '#1f6feb', '[]', 'instant')
      on conflict do nothing`.execute(db);
    await sql`insert into chat_conversations (id, org_id, widget_id, session_hash, session_expires_at, language, last_message_at)
      values (${id}, ${orgId}, ${`chw_${id}`}, ${Buffer.from(id)}, now(), 'en', now()) on conflict do nothing`.execute(
      db,
    );
  });
}

/** The MessageService contract's driver over the harness (contracts suites/messages.ts). */
export function messageDriver(database: TestDatabaseHandle, h: Harness): MessageServiceDriver {
  return {
    inTransaction: async (orgId, work) => {
      await ensureOrg(database, orgId);
      return database.driver.inTransaction(orgId, work);
    },
    setAutoCallback: async (orgId, on) => h.tasks.setAutoCallback(orgId, on),
    refuseCallsTo: async (orgId, phone, reason) =>
      h.tasks.setMayCallAnswer(orgId, phone, { allow: false, reason, nextAttemptAt: null }),
    callbackRequests: async (orgId) => h.callbacks.requests(orgId),
    failNextCallback: async (orgId) => h.callbacks.failNext(orgId),
    reportedCallbackFailures: async (orgId) =>
      h.callbackFailures.flatMap((failure) => (failure.orgId === orgId ? [failure.error] : [])),
    startCall: (ctx) => startCall(database, ctx),
    startConversation: (orgId, id) => startConversation(database, orgId, id),
  };
}

/** scrypt's cost in the suites' PINs: low, so the suites stay fast (the default is tested on its own). */
export const TEST_PIN_LOG2_N = 10;

/** The CallerVerification contract's driver over the harness (contracts suites/appointments.ts). */
export function verificationDriver(
  database: TestDatabaseHandle,
  h: Harness,
  verification: PostgresCallerVerification,
): CallerVerificationDriver {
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
    seedContact: async (orgId, seed) => {
      const id = await seedContact(database, orgId, { phone: seed.phone, name: seed.name });
      if (seed.pin !== undefined && seed.pin !== null) {
        const pin = seed.pin;
        await inOrg(orgId, (tx) =>
          setContactPin(tx, { contactId: id, pin, setBy: 'usr_staff', log2N: verification.pinHashLog2N }),
        );
      }
      return id;
    },
    setPin: (orgId, contact, pin) =>
      inOrg(orgId, (tx) =>
        setContactPin(tx, { contactId: contact, pin, setBy: 'usr_staff', log2N: verification.pinHashLog2N }),
      ),
    optOut: (_orgId, phone) => h.texting.optedOutNumbers.add(phone),
    refuseTexts: (orgId, refusal) => {
      if (refusal === null) h.texting.textRefusals.delete(orgId);
      else h.texting.textRefusals.set(orgId, refusal);
    },
    seedAppointment: (orgId, seed) =>
      inOrg(orgId, async (tx) => {
        const id = newId('appointment');
        const startsAt = new Date(h.clock.now().getTime() + 2 * 86_400_000);
        await orgDb<Db>(tx)
          .insertInto('appointments')
          .values({
            id,
            org_id: orgId,
            contact_id: seed.contact,
            service_id: 'svc_verification',
            staff_id: null,
            name: seed.name,
            starts_at: startsAt,
            ends_at: new Date(startsAt.getTime() + 30 * 60_000),
            status: 'booked',
          })
          .execute();
        return id;
      }),
    seedOutboundTask: (orgId, seed) => seedOutboundTask(database, h, orgId, seed),
    codesSent: (orgId) =>
      h.texting.codes().flatMap((text) => (text.from === orgNumber(orgId) ? [{ to: text.to, code: text.code }] : [])),
    subjectProof: (orgId, callId) =>
      inOrg(orgId, async (tx) => {
        const row = await orgDb<Db>(tx)
          .selectFrom('call_verifications')
          .select('proof')
          .where('call_id', '=', callId)
          .executeTakeFirst();
        return row?.proof ?? null;
      }),
    startCall: (ctx) => startCall(database, ctx),
  };
}
