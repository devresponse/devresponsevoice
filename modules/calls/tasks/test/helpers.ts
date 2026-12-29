// Test helpers: the TaskService over the test database, with a clock the test moves and the contracts'
// fakes for every other domain (AGENTS.md rule 3). Two stand-ins are not fakes of the contracts:
// `DbContacts` reads and writes core's `core.contacts` and their phone identities, which
// `calls.tasks.contact_id` references, as W1-API's ContactService does; and `SubjectStore` keeps the messages and appointments a task's
// subject names, answering `get` as W1-APPT's services do, since this package can't write their
// tables.

import type {
  AppointmentId,
  CallTaskId,
  ConsentService,
  ContactId,
  ContactRecord,
  ContactService,
  E164,
  MayCallResult,
  MessageCallback,
  MessageId,
  OrgId,
  OrgTransaction,
} from '@devresponse/voice-contracts';
import { FakeConsentService, type FakeEventSink } from '@devresponse/voice-contracts/fakes';
import type { TaskServiceDriver } from '@devresponse/voice-contracts/suites';
import { newId } from '@devresponse/voice-core';
import { type AllTables, inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { ModuleEventSink, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Transaction } from 'kysely';
import type { TaskDeps, TaskMessage } from '../src/deps.ts';
import { PostgresTaskService, type TaskMayCall } from '../src/service.ts';

/** The callback delay the tests build the service with (contracts Q111). */
export const CALLBACK_DELAY_SECONDS = 900;

/** A clock a test sets and moves by hand. */
export class ManualClock {
  #ms = Date.parse('2026-12-07T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date | string): void {
    this.#ms = new Date(at).getTime();
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** ContactService over `core.contacts` and their phone identities, as W1-API's: one per organization and number. */
export class DbContacts implements Pick<ContactService, 'get' | 'findOrCreate'> {
  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    return inModule(tx, 'core', (trx) => findContact(trx, tx.orgId, { id }));
  }

  async findOrCreate(tx: OrgTransaction, input: { phone: E164; name?: string | null }): Promise<ContactRecord> {
    return inModule(tx, 'core', async (trx) => {
      const found = await findContact(trx, tx.orgId, { phone: input.phone });
      if (found !== null) return found;
      const id = await insertContact(trx, tx.orgId, { phone: input.phone, name: input.name ?? null });
      const created = await findContact(trx, tx.orgId, { id });
      if (created === null) throw new Error('the contact just made is gone');
      return created;
    });
  }
}

/** A contact with the number as its primary phone identity, inside `inModule(tx, 'core')`. */
export async function insertContact(
  trx: Transaction<AllTables>,
  orgId: OrgId,
  seed: { phone: E164; name: string | null },
): Promise<ContactId> {
  const id = newId('contact');
  await trx.insertInto('core.contacts').values({ id, org_id: orgId, display_name: seed.name }).execute();
  await trx
    .insertInto('core.contact_identities')
    .values({
      id: newId('contact'),
      org_id: orgId,
      contact_id: id,
      kind: 'phone',
      value: seed.phone,
      value_norm: seed.phone,
      is_primary: true,
      source_module: 'core',
    })
    .execute();
  return id;
}

export async function findContact(
  trx: Transaction<AllTables>,
  orgId: OrgId,
  where: { id?: string; phone?: string },
): Promise<ContactRecord | null> {
  let query = trx
    .selectFrom('core.contacts as c')
    .innerJoin('core.contact_identities as i', (join) =>
      join.onRef('i.org_id', '=', 'c.org_id').onRef('i.contact_id', '=', 'c.id').on('i.kind', '=', 'phone'),
    )
    .select([
      'c.id',
      'i.value_norm as phone',
      'c.display_name',
      'c.timezone',
      'c.locale',
      'c.blocked_at',
      'c.created_at',
    ])
    .where('c.org_id', '=', orgId);
  if (where.id !== undefined) query = query.where('c.id', '=', where.id);
  if (where.phone !== undefined) query = query.where('i.value_norm', '=', where.phone);
  const row = await query.orderBy('i.is_primary', 'desc').limit(1).executeTakeFirst();
  if (row === undefined) return null;
  return {
    id: row.id,
    phone: row.phone as E164,
    name: row.display_name,
    email: null,
    timeZone: row.timezone,
    locale: row.locale,
    blockedAt: row.blocked_at,
    createdAt: row.created_at,
  };
}

/** Sets one of the organization's calls settings, making its `calls.org_settings` row if needed. */
export async function setCallsSetting(
  database: TestDatabaseHandle,
  orgId: OrgId,
  settings: { auto_callback?: boolean; transcript_retention_days?: number | null },
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx
        .insertInto('calls.org_settings')
        .values({ org_id: orgId, ...settings })
        .onConflict((oc) => oc.column('org_id').doUpdateSet(settings))
        .execute(),
    ),
  );
}

/** The messages and appointments a task's subject names, per organization. */
export class SubjectStore {
  readonly #messages = new Map<string, TaskMessage>();
  readonly #appointments = new Map<string, ContactId>();

  addMessage(orgId: OrgId, message: TaskMessage): MessageId {
    const id = newId('message');
    this.#messages.set(`${orgId} ${id}`, { ...message });
    return id;
  }

  addAppointment(orgId: OrgId, contactId: ContactId): AppointmentId {
    const id = newId('appointment');
    this.#appointments.set(`${orgId} ${id}`, contactId);
    return id;
  }

  readonly messages = {
    get: async (tx: OrgTransaction, id: MessageId): Promise<TaskMessage | null> => {
      const found = this.#messages.get(`${tx.orgId} ${id}`);
      return found === undefined ? null : { ...found };
    },
  };

  readonly appointments = {
    get: async (tx: OrgTransaction, id: AppointmentId): Promise<{ contactId: ContactId } | null> => {
      const contactId = this.#appointments.get(`${tx.orgId} ${id}`);
      return contactId === undefined ? null : { contactId };
    },
  };
}

/** mayCall answers a test sets per organization and number; allows otherwise. */
export class MayCallStub {
  readonly #answers = new Map<string, MayCallResult>();
  readonly asked: Array<{ orgId: OrgId; phone: E164 }> = [];

  set(orgId: OrgId, phone: E164, answer: MayCallResult): void {
    this.#answers.set(`${orgId} ${phone}`, structuredClone(answer));
  }

  readonly mayCall: TaskMayCall = (tx, task) => {
    this.asked.push({ orgId: tx.orgId, phone: task.phone });
    return structuredClone(this.#answers.get(`${tx.orgId} ${task.phone}`) ?? { allow: true });
  };
}

/** One test's service with everything it reads. */
export interface Harness {
  clock: ManualClock;
  events: FakeEventSink;
  consent: FakeConsentService;
  subjects: SubjectStore;
  mayCall: MayCallStub;
  deps: TaskDeps;
  service: PostgresTaskService;
}

export function harness(options: { mayCall?: TaskMayCall } = {}): Harness {
  const clock = new ManualClock();
  const events = new ModuleEventSink({ now: clock.now });
  const consent = new FakeConsentService({ now: clock.now });
  const subjects = new SubjectStore();
  const mayCall = new MayCallStub();
  const contacts = new DbContacts();
  const deps: TaskDeps = {
    now: clock.now,
    contacts: () => contacts,
    messages: () => subjects.messages,
    appointments: () => subjects.appointments,
    consent: () => consent,
    events: () => events,
  };
  const service = new PostgresTaskService({
    callbackDelaySeconds: CALLBACK_DELAY_SECONDS,
    mayCall: options.mayCall ?? mayCall.mayCall,
    deps,
  });
  return { clock, events, consent, subjects, mayCall, deps, service };
}

/** Removes every task and contact, and the organizations' calls settings (auto-callback on again), between tests. */
export async function clearTasks(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await inModule(tx, 'calls', async (trx) => {
      await trx.deleteFrom('calls.tasks').execute();
      await trx.deleteFrom('calls.org_settings').execute();
      await trx.deleteFrom('calls.outbox').execute();
    });
    await inModule(tx, 'core', async (trx) => {
      await trx.deleteFrom('core.contacts').execute();
    });
  });
}

/** Seeds the organizations once, ignoring those that exist. */
export async function seedOrgs(database: TestDatabaseHandle, ...orgIds: OrgId[]): Promise<void> {
  await database.ready();
  for (const id of orgIds) {
    const exists = await withPlatform(database.db, (tx) =>
      inModule(tx, 'core', (trx) => trx.selectFrom('core.orgs').select('id').where('id', '=', id).executeTakeFirst()),
    );
    if (exists === undefined) await database.seedOrg(id);
  }
}

/** The contract suite's driver over the harness and the test database. */
export function taskDriver(database: TestDatabaseHandle, h: Harness): TaskServiceDriver {
  const consent: Pick<ConsentService, 'recordFromCall' | 'history'> = h.consent;
  return {
    inTransaction: (orgId, work) => database.driver.inTransaction(orgId, work),
    setNow: (at) => h.clock.set(at),
    seedContact: (orgId, seed) =>
      withOrg(database.db, orgId, (tx) =>
        inModule(tx, 'core', (trx) => insertContact(trx, orgId, { phone: seed.phone, name: seed.name })),
      ),
    seedAppointment: (orgId, seed) => h.subjects.addAppointment(orgId, seed.contact),
    seedMessage: (orgId, seed) =>
      h.subjects.addMessage(orgId, {
        callbackNumber: seed.callbackNumber ?? seed.from,
        callback: (seed.callback ?? 'not_requested') satisfies MessageCallback,
      }),
    setAutoCallback: (orgId, on) => setCallsSetting(database, orgId, { auto_callback: on }),
    setMayCallAnswer: (orgId, phone, answer) => h.mayCall.set(orgId, phone, answer),
    recordPreference: (ctx, input) =>
      database.driver.inTransaction(ctx.orgId, (tx) => consent.recordFromCall(tx, ctx, input)),
    consentHistory: (orgId, phone) => database.driver.inTransaction(orgId, (tx) => consent.history(tx, phone)),
    contactByPhone: (orgId, phone) =>
      withOrg(database.db, orgId, async (tx) => {
        const found = await inModule(tx, 'core', (trx) => findContact(trx, orgId, { phone }));
        return found === null ? null : { id: found.id, name: found.name };
      }),
    cancelTask: (orgId, id: CallTaskId) => withOrg(database.db, orgId, (tx) => h.service.cancel(tx, id)),
    seedCampaign: () => newId('campaign'),
  };
}
