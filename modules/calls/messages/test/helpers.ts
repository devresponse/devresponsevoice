// Test helpers: this package's services over the test database, with a clock the test moves and the
// contracts' fakes for every other domain (AGENTS.md rule 3). One stand-in is not a fake of the
// contracts, because the database needs real rows: `DbContacts` reads and writes `core.contacts` and
// their phone identities, as the core module's ContactService does, as the core module. Appointments
// are the appointments module's: verification reads their owner through `AppointmentService.get`,
// here a map (`AppointmentOwners`). Rows of other modules (core's organizations and contacts, the
// task service's calls.tasks rows, chat's conversations) are written as those modules (`inModule`).

import type {
  AllowanceUseRefusal,
  AppointmentId,
  AppointmentRecord,
  AppointmentService,
  CallbackTaskInput,
  CallbackTaskResult,
  CallContext,
  CallTask,
  CallTaskId,
  ConsentService,
  ContactId,
  ContactRecord,
  ContactService,
  E164,
  OrgId,
  OrgTransaction,
  SmsFailure,
  SmsSendInput,
  SmsSendResult,
  SmsService,
  TaskService,
} from '@devresponse/voice-contracts';
import { type FakeEventSink, FakeTaskService } from '@devresponse/voice-contracts/fakes';
import type {
  CallerVerificationDriver,
  MessageCallbackRequest,
  MessageServiceDriver,
} from '@devresponse/voice-contracts/suites';
import { createLogger, type Logger, newId } from '@devresponse/voice-core';
import { inModule, transactionOf, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { inModuleSend, ModuleEventSink, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { type Kysely, sql } from 'kysely';
import { postgresCodeCap } from '../src/code-cap.ts';
import { scoped } from '../src/db.ts';
import type { MessageDeps } from '../src/deps.ts';
import { PostgresMessageService } from '../src/messages.ts';
import { type PostgresCallerVerification, setContactPin } from '../src/verification.ts';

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

/** Writes the task service's `calls.tasks` row for a task the fake made, and its contact, unless they exist. */
export async function mirrorTask(
  tx: OrgTransaction,
  id: CallTaskId,
  contactId: ContactId,
  phone: E164,
  name: string | null,
): Promise<void> {
  await inModule(tx, 'core', async (db) => {
    const found = await db.selectFrom('core.contacts').select('id').where('id', '=', contactId).executeTakeFirst();
    if (found === undefined) {
      await db.insertInto('core.contacts').values({ id: contactId, org_id: tx.orgId, display_name: name }).execute();
    }
  });
  await inModule(tx, 'calls', (db) =>
    db
      .insertInto('calls.tasks')
      .values({
        id,
        org_id: tx.orgId,
        contact_id: contactId,
        phone,
        purpose: 'callback',
        goal: 'A test task.',
        not_before: new Date(0),
        status: 'held',
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
}

/** AppointmentService.get over appointments a test names: whose each one is (verification's `#whom`). */
export class AppointmentOwners implements Pick<AppointmentService, 'get'> {
  readonly #owners = new Map<string, AppointmentRecord>();

  add(orgId: OrgId, record: AppointmentRecord): void {
    this.#owners.set(JSON.stringify([orgId, record.id]), record);
  }

  async get(tx: OrgTransaction, id: AppointmentId): Promise<AppointmentRecord | null> {
    return this.#owners.get(JSON.stringify([tx.orgId, id])) ?? null;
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
      await sql`select 1 / 0`.execute(transactionOf(tx));
      throw new Error('unreachable: the statement above fails');
    }
    const made = await this.#tasks.createCallback(tx, input);
    // The task service's row, which the message's callback_task_id references (calls.tasks).
    await mirrorTask(tx, made.task.id, made.task.contactId, input.phone, input.name);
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

/** A text the stub sms module sent, as caller verification handed it over. */
export interface StubText {
  orgId: OrgId;
  kind: SmsSendInput['kind'];
  from: E164;
  to: E164;
  body: string;
  contactId: string | null;
  source: SmsSendInput['source'] | null;
}

/**
 * What caller verification reads to text a code, in one stub: consent's `optedOut`, and the sms
 * module's `canSend` and `send` (contracts SmsService), which keeps each text with its body as given.
 * The carrier and account a text goes through are the sms module's (modules/sms/service tests). Test
 * controls are its public fields.
 */
export class TextingWorld implements Pick<ConsentService, 'optedOut'>, Pick<SmsService, 'canSend' | 'send'> {
  readonly outbox: StubText[] = [];
  readonly optedOutNumbers = new Set<E164>();
  /** The limits refuse the organization's texts (canSend answers `allowance`). */
  readonly textRefusals = new Map<OrgId, AllowanceUseRefusal>();
  /** canSend answers this for the organization: its number, carrier or account can't be used. */
  readonly unavailable = new Map<OrgId, SmsFailure>();
  /** send fails for the organization with this reason, as a carrier that fails the send. */
  readonly sendFailures = new Map<OrgId, SmsFailure>();
  /** The `from` each canSend was asked about. */
  readonly checked: Array<E164 | undefined> = [];

  async optedOut(_tx: OrgTransaction, phone: E164): Promise<boolean> {
    return this.optedOutNumbers.has(phone);
  }

  async canSend(tx: OrgTransaction, input: { from?: E164 }): Promise<{ ok: true } | { ok: false; reason: SmsFailure }> {
    this.checked.push(input.from);
    const reason = this.unavailable.get(tx.orgId) ?? (this.textRefusals.has(tx.orgId) ? 'allowance' : undefined);
    return reason === undefined ? { ok: true } : { ok: false, reason };
  }

  async send(tx: OrgTransaction, input: SmsSendInput): Promise<SmsSendResult> {
    const reason = this.sendFailures.get(tx.orgId);
    if (reason !== undefined) return { status: 'failed', messageId: `sms_failed_${this.outbox.length}`, reason };
    this.outbox.push({
      orgId: tx.orgId,
      kind: input.kind,
      from: input.from as E164,
      to: input.to,
      body: input.body,
      contactId: input.contactId ?? null,
      source: input.source ?? null,
    });
    const id = `sms_${this.outbox.length}`;
    return { status: 'sent', messageId: id, carrierMessageId: `SM${this.outbox.length}`, segments: 1 };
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
  contacts: DbContacts;
  events: FakeEventSink;
  tasks: FakeTaskService;
  appointments: AppointmentOwners;
  deps: MessageDeps;
  messages: PostgresMessageService;
  /** The TaskService the services were given: `tasks`, recording the callbacks asked for. */
  callbacks: RecordingCallbacks;
  /** The jobs the services sent, oldest first. */
  sentJobs: SentJob[];
  /** The opt-outs and the sms module the verification reads. */
  texting: TextingWorld;
  /** The createCallback errors `messages` reported (onCallbackFailure), oldest first. */
  callbackFailures: Array<{ orgId: OrgId; error: unknown }>;
}

/**
 * The services' dependencies, with fakes for every other module. `db` is where the per-contact cap
 * on texted codes commits on its own (code-cap.ts); tests that text codes pass it.
 */
export function harness(options: { logger?: Logger; db?: Kysely<VoiceDatabase> } = {}): Harness {
  const clock = new ManualClock();
  const contacts = new DbContacts();
  const events = new ModuleEventSink({ now: clock.now });
  const appointments = new AppointmentOwners();
  const holder: { messages?: PostgresMessageService } = {};
  const tasks = new FakeTaskService({
    now: clock.now,
    callbackDelaySeconds: 0,
    appointments,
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
  const deps: MessageDeps = {
    now: clock.now,
    logger: () => logger,
    contacts: () => contacts,
    appointments: () => appointments,
    tasks: () => callbacks,
    events: () => events,
    consent: () => texting,
    sms: () => texting,
    codeCap: () => {
      if (options.db === undefined) throw new Error('harness({ db }) for a test that texts codes');
      return postgresCodeCap(options.db);
    },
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
  const messages = new PostgresMessageService({
    deps,
    onCallbackFailure: (error, report) => callbackFailures.push({ orgId: report.orgId, error }),
  });
  holder.messages = messages;
  return {
    clock,
    contacts,
    events,
    tasks,
    appointments,
    deps,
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
 * Deletes every row of this package's tables, and the contacts, calls, tasks and chats the tests
 * made, each module's as that module's platform role.
 */
export async function clearMessages(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await inModule(tx, 'calls', async (db) => {
      await db.deleteFrom('calls.verified_contacts').execute();
      await db.deleteFrom('calls.verifications').execute();
      await db.deleteFrom('calls.verification_codes').execute();
      await db.deleteFrom('calls.contact_pins').execute();
      await db.deleteFrom('calls.staff_notices').execute();
      await db.deleteFrom('calls.callback_requests').execute();
      await db.deleteFrom('calls.voicemails').execute();
      await db.deleteFrom('calls.calls').execute();
      await db.deleteFrom('calls.tasks').execute();
      await db.deleteFrom('calls.org_settings').execute();
    });
    await inModule(tx, 'chat', async (db) => {
      await db.deleteFrom('chat.handoff_requests').execute();
    });
    await inModule(tx, 'core', async (db) => {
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
  const taskId = ctx.direction === 'outbound' ? ctx.taskId : null;
  if (taskId !== null) {
    // The dialer's task, with a contact of its own that has no number on file, so the call's
    // number still finds whatever contact the test seeds for it.
    await withOrg(database.db, ctx.orgId, (tx) =>
      mirrorTask(tx, taskId, `con_task_${taskId}` as ContactId, ctx.phone ?? orgNumber(ctx.orgId), null),
    );
  }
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

export async function contactPhone(database: TestDatabaseHandle, orgId: OrgId, contact: ContactId): Promise<E164> {
  return withOrg(database.db, orgId, async (tx) => {
    const found = await new DbContacts().get(tx, contact);
    if (found === null) throw new Error(`no contact ${contact}`);
    return found.phone;
  });
}

/** The task an outbound call runs for, made by FakeTaskService (TaskService.get), with its calls.tasks row. */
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

/** A text chat's conversation, which the chat module owns: only what a hand-off needs to name it. */
export async function startConversation(database: TestDatabaseHandle, orgId: OrgId, id: string): Promise<void> {
  await ensureOrg(database, orgId);
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'chat', async (db) => {
      await sql`insert into chat.widgets (id, org_id, public_key, name, websites, color, texts, answer_level)
        values (${`chw_${id}`}, ${orgId}, ${`wk_${id}`}, 'Website', '{}', '#1f6feb', '[]', 'instant')
        on conflict do nothing`.execute(db);
      await sql`insert into chat.conversations (id, org_id, widget_id, session_hash, session_expires_at, language, last_message_at)
        values (${id}, ${orgId}, ${`chw_${id}`}, ${Buffer.from(id)}, now(), 'en', now()) on conflict do nothing`.execute(
        db,
      );
    }),
  );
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
    seedAppointment: async (orgId, seed) => {
      await ensureOrg(database, orgId);
      const id = newId('appointment');
      const startsAt = new Date(h.clock.now().getTime() + 2 * 86_400_000);
      h.appointments.add(orgId, {
        id,
        contactId: seed.contact,
        serviceId: 'svc_verification',
        staffId: null,
        name: seed.name,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 30 * 60_000),
        status: 'booked',
        reminderCall: false,
        callId: null,
        createdAt: h.clock.now(),
      } as unknown as AppointmentRecord);
      return id;
    },
    seedOutboundTask: (orgId, seed) => seedOutboundTask(database, h, orgId, seed),
    codesSent: (orgId) =>
      h.texting.codes().flatMap((text) => (text.from === orgNumber(orgId) ? [{ to: text.to, code: text.code }] : [])),
    subjectProof: (orgId, callId) =>
      inOrg(orgId, async (tx) => {
        const row = await scoped(tx, (db) =>
          db.selectFrom('calls.verifications').select('proof').where('call_id', '=', callId).executeTakeFirst(),
        );
        return row?.proof ?? null;
      }),
    startCall: (ctx) => startCall(database, ctx),
  };
}
