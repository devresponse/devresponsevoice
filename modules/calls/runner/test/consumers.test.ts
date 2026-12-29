// The contact link consumer (src/consumers.ts) through the event relay, on Postgres 18: core's
// contact events set, move and clear calls.calls.contact_id as the old voice_link_contact_calls
// trigger did, in the event's organization only, and an event applied late links nothing.

import { createLogger } from '@devresponse/voice-core';
import { emit, inModule, withOrg } from '@devresponse/voice-db';
import { sendNothing, untilRelayable, useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobContext, relayOnce } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { consumers } from '../src/consumers.ts';
import { asOrg, asPlatform, CALLER, callId, clearCalls, ensureOrg, insertCall } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_links_a';
const OTHER_ORG = 'org_links_b';
/** Another fictional number (555-01xx). */
const NEW_NUMBER = '+15145550177';

const job: JobContext<unknown> = {
  id: 'job_1',
  name: 'events.relay',
  data: {},
  orgId: null,
  attempt: 1,
  signal: new AbortController().signal,
  logger: createLogger({ write: () => {} }),
  get db() {
    return database.db;
  },
  send: sendNothing(),
  services: undefined,
};

beforeEach(async () => {
  await clearCalls(database);
  await asPlatform(database.db, (db) => db.deleteFrom('core.outbox').execute(), 'core');
  await asPlatform(database.db, (db) => db.deleteFrom('calls.consumed_events').execute());
  for (const org of [ORG, OTHER_ORG]) await ensureOrg(database, org);
});

/** Writes a contact with phone identities in core, as core's contacts service does. */
async function contact(orgId: string, id: string, phones: string[]): Promise<void> {
  await asOrg(
    database.db,
    orgId,
    async (db) => {
      await db.insertInto('core.contacts').values({ id, org_id: orgId, display_name: id }).execute();
      for (const phone of phones) await identity(db, orgId, id, phone);
    },
    'core',
  );
}

async function identity(
  db: Parameters<Parameters<typeof asOrg>[2]>[0],
  orgId: string,
  contactId: string,
  phone: string,
): Promise<void> {
  await db
    .insertInto('core.contact_identities')
    .values({
      id: `ci_${contactId}_${phone.slice(-4)}`,
      org_id: orgId,
      contact_id: contactId,
      kind: 'phone',
      value: phone,
      value_norm: phone,
      source_module: 'core',
    })
    .execute();
}

/** Emits one core.contact.*.v1 event in the organization's core outbox. */
async function emitContact(
  orgId: string,
  verb: 'created' | 'updated' | 'merged' | 'deleted',
  payload: { contact_id: string; identities: { kind: string; value_norm: string }[]; merged_into_id?: string },
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'core', () =>
      emit(tx, {
        type: `core.contact.${verb}.v1`,
        aggregateType: 'contact',
        aggregateId: payload.contact_id,
        aggregateVersion: 1,
        payload,
      }),
    ),
  );
}

async function relay(): Promise<void> {
  await untilRelayable(database);
  const result = await relayOnce({ db: database.db, consumers, job, failures: new Map(), modules: ['core'] });
  expect(result.held).toEqual([]);
}

/** Writes an inbound call from `from`, with no contact. */
async function inboundFrom(orgId: string, from: string): Promise<string> {
  const id = callId();
  await withOrg(database.db, orgId, async (tx) => {
    await insertCall(tx, id);
    await inModule(tx, 'calls', (db) =>
      db.updateTable('calls.calls').set({ from_number: from }).where('id', '=', id).execute(),
    );
  });
  return id;
}

async function links(orgId: string): Promise<Record<string, string | null>> {
  const rows = await asOrg(database.db, orgId, (db) =>
    db.selectFrom('calls.calls').select(['id', 'contact_id']).execute(),
  );
  return Object.fromEntries(rows.map((row) => [row.id, row.contact_id]));
}

const phone = (value: string) => ({ kind: 'phone', value_norm: value });

describe('calls_contact_links', () => {
  it('an outbound call names the contact its task calls as soon as it is written, whoever writes it', async () => {
    const outbound = callId();
    // insertCall writes no contact_id, as a dialer may not: the calls baseline's trigger takes the task's.
    await withOrg(database.db, ORG, (tx) => insertCall(tx, outbound, { direction: 'outbound', taskId: 'task_links' }));
    expect(await links(ORG)).toEqual({ [outbound]: `con_${ORG}` });
    // Another contact with the callee's number later doesn't take it: the call was to the task's contact.
    await contact(ORG, 'con_sam', [CALLER]);
    await emitContact(ORG, 'created', { contact_id: 'con_sam', identities: [phone(CALLER)] });
    await relay();
    expect(await links(ORG)).toEqual({ [outbound]: `con_${ORG}` });
  });

  it("links a new contact's earlier calls, inbound and outbound, by number, in its organization only", async () => {
    const inbound = await inboundFrom(ORG, CALLER);
    const outbound = callId();
    await withOrg(database.db, ORG, (tx) => insertCall(tx, outbound, { direction: 'outbound', taskId: 'task_links' }));
    // An outbound call loses its contact only when that contact is deleted; then it is unlinked.
    await asOrg(database.db, ORG, (db) =>
      db.updateTable('calls.calls').set({ contact_id: null }).where('id', '=', outbound).execute(),
    );
    const stranger = await inboundFrom(ORG, NEW_NUMBER);
    const elsewhere = await inboundFrom(OTHER_ORG, CALLER);
    await contact(ORG, 'con_sam', [CALLER]);
    await emitContact(ORG, 'created', { contact_id: 'con_sam', identities: [phone(CALLER)] });
    await relay();
    expect(await links(ORG)).toEqual({ [inbound]: 'con_sam', [outbound]: 'con_sam', [stranger]: null });
    expect(await links(OTHER_ORG)).toEqual({ [elsewhere]: null });
    // Applied once: the same event again changes nothing.
    await relay();
    expect((await links(ORG))[stranger]).toBeNull();
  });

  it('a changed number takes its unlinked calls, and the calls of the old number keep the contact', async () => {
    const before = await inboundFrom(ORG, CALLER);
    await contact(ORG, 'con_sam', [CALLER]);
    await emitContact(ORG, 'created', { contact_id: 'con_sam', identities: [phone(CALLER)] });
    await relay();
    const later = await inboundFrom(ORG, NEW_NUMBER);
    await asOrg(
      database.db,
      ORG,
      async (db) => {
        await db.deleteFrom('core.contact_identities').where('contact_id', '=', 'con_sam').execute();
        await identity(db, ORG, 'con_sam', NEW_NUMBER);
      },
      'core',
    );
    await emitContact(ORG, 'updated', { contact_id: 'con_sam', identities: [phone(NEW_NUMBER)] });
    await relay();
    expect(await links(ORG)).toEqual({ [before]: 'con_sam', [later]: 'con_sam' });
  });

  it("moves a merged contact's calls to the contact it was merged into, which takes its numbers' unlinked calls", async () => {
    const first = await inboundFrom(ORG, CALLER);
    await contact(ORG, 'con_old', [CALLER]);
    await contact(ORG, 'con_keep', []);
    await emitContact(ORG, 'created', { contact_id: 'con_old', identities: [phone(CALLER)] });
    await relay();
    const unlinked = await inboundFrom(ORG, CALLER);
    await asOrg(
      database.db,
      ORG,
      async (db) => {
        await db
          .updateTable('core.contact_identities')
          .set({ contact_id: 'con_keep' })
          .where('contact_id', '=', 'con_old')
          .execute();
        await db.updateTable('core.contacts').set({ merged_into_id: 'con_keep' }).where('id', '=', 'con_old').execute();
      },
      'core',
    );
    await emitContact(ORG, 'merged', {
      contact_id: 'con_old',
      identities: [phone(CALLER)],
      merged_into_id: 'con_keep',
    });
    await relay();
    expect(await links(ORG)).toEqual({ [first]: 'con_keep', [unlinked]: 'con_keep' });
  });

  it("a deleted contact's calls stay, without the link; a late event for it links nothing", async () => {
    const call = await inboundFrom(ORG, CALLER);
    await contact(ORG, 'con_gone', [CALLER]);
    // Deleted before the relay applies its created event.
    await emitContact(ORG, 'created', { contact_id: 'con_gone', identities: [phone(CALLER)] });
    await asOrg(
      database.db,
      ORG,
      (db) => db.deleteFrom('core.contacts').where('id', '=', 'con_gone').execute(),
      'core',
    );
    await emitContact(ORG, 'deleted', { contact_id: 'con_gone', identities: [phone(CALLER)] });
    await relay();
    expect(await links(ORG)).toEqual({ [call]: null });

    await contact(ORG, 'con_here', [CALLER]);
    await emitContact(ORG, 'created', { contact_id: 'con_here', identities: [phone(CALLER)] });
    await relay();
    expect(await links(ORG)).toEqual({ [call]: 'con_here' });
    await emitContact(ORG, 'deleted', { contact_id: 'con_here', identities: [phone(CALLER)] });
    await relay();
    expect(await links(ORG)).toEqual({ [call]: null });
  });
});

describe('calls_contact_links on a merge (review item 27)', () => {
  beforeEach(async () => {
    await asPlatform(database.db, async (db) => {
      await db.deleteFrom('calls.voicemails').execute();
      await db.deleteFrom('calls.callback_requests').execute();
    });
  });

  /** Writes one of everything this module keeps for a contact, on call `call`. */
  async function keepFor(contactId: string, call: string, tag: string): Promise<void> {
    await asOrg(database.db, ORG, async (db) => {
      await db
        .insertInto('calls.voicemails')
        .values({ id: `vm_${tag}`, org_id: ORG, contact_id: contactId, source: 'agent', received_at: new Date() })
        .execute();
      await db
        .insertInto('calls.callback_requests')
        .values({ id: `cb_${tag}`, org_id: ORG, contact_id: contactId, body: 'Call me back.' })
        .execute();
      await db
        .insertInto('calls.tasks')
        .values({
          id: `task_${tag}`,
          org_id: ORG,
          contact_id: contactId,
          phone: CALLER,
          purpose: 'appointment_reminder',
          goal: 'Remind the caller.',
          not_before: new Date('2026-12-01T00:00:00Z'),
          status: 'in_progress',
        })
        .execute();
      await db
        .insertInto('calls.verification_codes')
        .values({ org_id: ORG, contact_id: contactId, call_id: call })
        .execute();
      await db
        .insertInto('calls.verifications')
        .values({ org_id: ORG, call_id: call, attempts_left: 3 })
        .onConflict((oc) => oc.columns(['org_id', 'call_id']).doNothing())
        .execute();
      await db
        .insertInto('calls.verified_contacts')
        .values({ org_id: ORG, call_id: call, contact_id: contactId, method: 'pin', verified_at: new Date() })
        .execute();
      await db
        .insertInto('calls.contact_pins')
        .values({ org_id: ORG, contact_id: contactId, pin_hash: `hash_${tag}`, set_by: 'test' })
        .execute();
    });
  }

  async function holdings(contactId: string) {
    return asOrg(database.db, ORG, async (db) => {
      const ids = async (table: 'calls.voicemails' | 'calls.callback_requests' | 'calls.tasks') =>
        (await db.selectFrom(table).select('id').where('contact_id', '=', contactId).orderBy('id').execute()).map(
          (r) => r.id,
        );
      return {
        voicemails: await ids('calls.voicemails'),
        callbacks: await ids('calls.callback_requests'),
        tasks: await ids('calls.tasks'),
        codes: (
          await db
            .selectFrom('calls.verification_codes')
            .select('call_id')
            .where('contact_id', '=', contactId)
            .execute()
        ).length,
        verified: (
          await db.selectFrom('calls.verified_contacts').select('call_id').where('contact_id', '=', contactId).execute()
        ).length,
        pin: (
          await db
            .selectFrom('calls.contact_pins')
            .select('pin_hash')
            .where('contact_id', '=', contactId)
            .executeTakeFirst()
        )?.pin_hash,
      };
    });
  }

  async function merge(loser: string, into: string): Promise<void> {
    await asOrg(
      database.db,
      ORG,
      (db) => db.updateTable('core.contacts').set({ merged_into_id: into }).where('id', '=', loser).execute(),
      'core',
    );
  }

  it("moves everything of the merged contact's to the end of its merge chain; the survivor's PIN wins", async () => {
    for (const id of ['con_a', 'con_b', 'con_c']) await contact(ORG, id, []);
    const shared = await inboundFrom(ORG, CALLER);
    const other = await inboundFrom(ORG, NEW_NUMBER);
    await asOrg(database.db, ORG, (db) =>
      db.updateTable('calls.calls').set({ contact_id: 'con_a' }).where('id', '=', shared).execute(),
    );
    await keepFor('con_a', shared, 'a');
    await keepFor('con_c', other, 'c');
    // con_c was verified on the shared call the same way too: that row stays con_c's, once.
    await asOrg(database.db, ORG, (db) =>
      db
        .insertInto('calls.verified_contacts')
        .values({ org_id: ORG, call_id: shared, contact_id: 'con_c', method: 'pin', verified_at: new Date() })
        .execute(),
    );
    // con_a went into con_b, then con_b into con_c, before the first event was applied.
    await merge('con_a', 'con_b');
    await merge('con_b', 'con_c');
    await emitContact(ORG, 'merged', { contact_id: 'con_a', identities: [], merged_into_id: 'con_b' });
    await relay();
    expect(await links(ORG)).toEqual({ [shared]: 'con_c', [other]: null });
    expect(await holdings('con_a')).toEqual({
      voicemails: [],
      callbacks: [],
      tasks: [],
      codes: 0,
      verified: 0,
      pin: undefined,
    });
    expect(await holdings('con_c')).toEqual({
      voicemails: ['vm_a', 'vm_c'],
      callbacks: ['cb_a', 'cb_c'],
      tasks: ['task_a', 'task_c'],
      codes: 2,
      verified: 2,
      pin: 'hash_c',
    });
  });

  it('a survivor with no PIN takes the merged contact’s', async () => {
    for (const id of ['con_a', 'con_b']) await contact(ORG, id, []);
    const call = await inboundFrom(ORG, CALLER);
    await keepFor('con_a', call, 'a');
    await merge('con_a', 'con_b');
    await emitContact(ORG, 'merged', { contact_id: 'con_a', identities: [], merged_into_id: 'con_b' });
    await relay();
    expect((await holdings('con_b')).pin).toBe('hash_a');
    expect((await holdings('con_a')).pin).toBeUndefined();
  });
});
