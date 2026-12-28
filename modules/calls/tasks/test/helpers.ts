// Test helpers: the TaskService over the test database, with a clock the test moves and the contracts'
// fakes for every other domain (AGENTS.md rule 3). Two stand-ins are not fakes of the contracts:
// `DbContacts` reads and writes F2's `contacts` table, which `call_tasks.contact_id` references, as
// W1-API's ContactService does; and `SubjectStore` keeps the messages and appointments a task's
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
import { FakeConsentService, FakeEventSink } from '@devresponse/voice-contracts/fakes';
import type { TaskServiceDriver } from '@devresponse/voice-contracts/suites';
import { newId } from '@devresponse/voice-core';
import { orgDb, platformDb, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { TaskDeps, TaskMessage } from '../src/deps.ts';
import { PostgresTaskService, type TaskMayCall } from '../src/service.ts';
import type { TaskTables } from '../src/tables.ts';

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

/** ContactService over F2's `contacts` table, as W1-API's: one per organization and number. */
export class DbContacts implements Pick<ContactService, 'get' | 'findOrCreate'> {
  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    const row = await orgDb(tx).selectFrom('contacts').selectAll().where('id', '=', id).executeTakeFirst();
    return row === undefined ? null : toContact(row);
  }

  async findOrCreate(tx: OrgTransaction, input: { phone: E164; name?: string | null }): Promise<ContactRecord> {
    const found = await orgDb(tx).selectFrom('contacts').selectAll().where('e164', '=', input.phone).executeTakeFirst();
    if (found !== undefined) return toContact(found);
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
  const events = new FakeEventSink({ now: clock.now });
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

/** Removes every task and contact, and turns auto-callback back on, between tests. */
export async function clearTasks(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await platformDb<TaskTables & VoiceDatabase>(tx).deleteFrom('call_tasks').execute();
    await platformDb(tx).deleteFrom('contacts').execute();
    await platformDb(tx).updateTable('orgs').set({ auto_callback: true }).execute();
  });
}

/** Seeds the organizations once, ignoring those that exist. */
export async function seedOrgs(database: TestDatabaseHandle, ...orgIds: OrgId[]): Promise<void> {
  await database.ready();
  for (const id of orgIds) {
    const exists = await withPlatform(database.db, (tx) =>
      platformDb(tx).selectFrom('orgs').select('id').where('id', '=', id).executeTakeFirst(),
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
      withOrg(database.db, orgId, async (tx) => {
        const id = newId('contact');
        await orgDb(tx)
          .insertInto('contacts')
          .values({ id, org_id: orgId, e164: seed.phone, name: seed.name })
          .execute();
        return id;
      }),
    seedAppointment: (orgId, seed) => h.subjects.addAppointment(orgId, seed.contact),
    seedMessage: (orgId, seed) =>
      h.subjects.addMessage(orgId, {
        callbackNumber: seed.callbackNumber ?? seed.from,
        callback: (seed.callback ?? 'not_requested') satisfies MessageCallback,
      }),
    setAutoCallback: (orgId, on) =>
      withOrg(database.db, orgId, (tx) =>
        orgDb(tx).updateTable('orgs').set({ auto_callback: on }).where('id', '=', orgId).execute(),
      ),
    setMayCallAnswer: (orgId, phone, answer) => h.mayCall.set(orgId, phone, answer),
    recordPreference: (ctx, input) =>
      database.driver.inTransaction(ctx.orgId, (tx) => consent.recordFromCall(tx, ctx, input)),
    consentHistory: (orgId, phone) => database.driver.inTransaction(orgId, (tx) => consent.history(tx, phone)),
    contactByPhone: (orgId, phone) =>
      withOrg(database.db, orgId, async (tx) => {
        const row = await orgDb(tx)
          .selectFrom('contacts')
          .select(['id', 'name'])
          .where('e164', '=', phone)
          .executeTakeFirst();
        return row ?? null;
      }),
    cancelTask: (orgId, id: CallTaskId) => withOrg(database.db, orgId, (tx) => h.service.cancel(tx, id)),
    seedCampaign: () => newId('campaign'),
  };
}
