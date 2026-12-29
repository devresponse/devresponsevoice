// Safety-net voicemails as messages (IN-10; contracts MessageService.recordVoicemail, Q147 and Q266;
// QUESTIONS.md Q19), beyond the MessageService contract: the row and its contact, the API's `source`,
// `message.created` and the voicemail's own staff email queued in the import's transaction, the
// database's check that a voicemail has no call, and the voicemail email job's run.

import { type CallContext, type Mail, voicemailMessageBody } from '@devresponse/voice-contracts';
import { FakeMailer, FakePeopleDirectory } from '@devresponse/voice-contracts/fakes';
import { orgDb, platformDb, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { Kysely } from 'kysely';
import { messageJson } from '../src/message-api.ts';
import { type StaffEmailDeps, sendVoicemailEmail } from '../src/staff-emails.ts';
import type { AppointmentTables } from '../src/tables.ts';
import {
  clearAppointments,
  ensureOrg,
  type Harness,
  harness,
  memoryLogger,
  seedContact,
  startCall,
} from './helpers.ts';

type Db = AppointmentTables & VoiceDatabase;

const database = useTestDatabase();
const ORG = 'org_voicemails';
const CALLER = '+15145550192';
const ORIGIN = 'https://voice.example.test';
const READER = 'reader@example.test';
const RECEIVED = new Date('2026-12-05T14:32:10.250Z');

let h: Harness;
let log: ReturnType<typeof memoryLogger>;
let people: FakePeopleDirectory;
let mailer: FakeMailer;

function deps(more: Partial<Omit<StaffEmailDeps, 'send'>> = {}): Omit<StaffEmailDeps, 'send'> {
  return {
    db: database.db as Kysely<VoiceDatabase>,
    people,
    sendMail: (mail: Mail) => mailer.send(mail),
    logger: log.logger,
    now: h.clock.now,
    uiOrigin: ORIGIN,
    ...more,
  };
}

async function record(from: string | null = CALLER, durationSeconds: number | null = 42) {
  return withOrg(database.db, ORG, (tx) =>
    h.messages.recordVoicemail(tx, { from, receivedAt: RECEIVED, durationSeconds }),
  );
}

async function row(id: string) {
  return withOrg(database.db, ORG, (tx) =>
    orgDb<Db>(tx).selectFrom('messages').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
  );
}

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  await ensureOrg(database, ORG);
  log = memoryLogger();
  h = harness({ logger: log.logger });
  people = new FakePeopleDirectory();
  people.setPeople(ORG, 'call_readers', [{ userId: 'usr_reader', email: READER, name: 'Reader' }]);
  mailer = new FakeMailer();
});

describe('recordVoicemail beyond the contract', () => {
  it("stores a voicemail with no call, linked to the contact the caller's number belongs to, and the API shows it as one", async () => {
    const contact = await seedContact(database, ORG, { phone: CALLER, name: 'Jane Doe' });
    const message = await record();
    const stored = await row(message.id);
    expect(stored).toMatchObject({
      source: 'voicemail',
      call_id: null,
      contact_id: contact,
      from_number: CALLER,
      callback_number: CALLER,
      name: null,
      body: voicemailMessageBody(42),
      urgent: false,
      callback: 'not_requested',
      callback_task_id: null,
      handled_at: null,
    });
    expect(stored.created_at).toEqual(RECEIVED);
    expect(messageJson(stored)).toMatchObject({
      id: message.id,
      source: 'voicemail',
      call_id: null,
      status: 'new',
      created_at: RECEIVED.toISOString(),
    });
  });

  it('emits message.created with no call, and queues the voicemail\'s staff email in the same transaction, with IDs only (10.5; 10.4 "Staff emails")', async () => {
    const message = await record();
    expect(h.events.forOrg(ORG).map((event) => ({ type: event.type, data: event.data }))).toEqual([
      {
        type: 'message.created',
        data: { message_id: message.id, call_id: null, urgent: false, callback_task_id: null },
      },
    ]);
    expect(h.sentJobs).toEqual([
      {
        name: 'appointments.voicemail_email',
        data: { orgId: ORG, messageId: message.id },
        singletonKey: message.id,
        inTx: true,
      },
    ]);
  });

  it('a voicemail rolled back with its import leaves no message (W1-SAFE writes its own row in the same transaction)', async () => {
    let id = '';
    await expect(
      withOrg(database.db, ORG, async (tx) => {
        id = (await h.messages.recordVoicemail(tx, { from: CALLER, receivedAt: RECEIVED, durationSeconds: 3 })).id;
        throw new Error('the import failed after the message');
      }),
    ).rejects.toThrow('the import failed after the message');
    const left = await withOrg(database.db, ORG, (tx) =>
      orgDb<Db>(tx).selectFrom('messages').select('id').where('id', '=', id).execute(),
    );
    expect(left).toEqual([]);
  });

  it('a message taken on a call says so, and still does once its call is deleted (8: the message stays; contracts Q266)', async () => {
    const ctx: CallContext = {
      orgId: ORG,
      agentId: `agt_${ORG}`,
      callId: 'call_voicemails_1',
      direction: 'inbound',
      taskId: null,
      phone: CALLER,
      keypad: true,
    };
    await startCall(database, ctx);
    const output = await withOrg(database.db, ORG, (tx) => h.messages.takeMessage(tx, ctx, { body: 'Hello.' }));
    expect(await row(output.message_id)).toMatchObject({ source: 'call', call_id: ctx.callId });
    await withPlatform(database.db, (tx) => platformDb(tx).deleteFrom('calls').where('id', '=', ctx.callId).execute());
    expect(await row(output.message_id)).toMatchObject({ source: 'call', call_id: null });
    expect(messageJson(await row(output.message_id)).source).toBe('call');
  });

  it('the database refuses a voicemail with a call, and a source it does not know', async () => {
    const ctx: CallContext = {
      orgId: ORG,
      agentId: `agt_${ORG}`,
      callId: 'call_voicemails_2',
      direction: 'inbound',
      taskId: null,
      phone: CALLER,
      keypad: true,
    };
    await startCall(database, ctx);
    const insert = (id: string, source: string, callId: string | null) =>
      withOrg(database.db, ORG, (tx) =>
        orgDb<Db>(tx)
          .insertInto('messages')
          .values({ id, org_id: ORG, call_id: callId, body: 'x', callback: 'not_requested', source })
          .execute(),
      );
    await expect(insert('msg_vm_call', 'voicemail', ctx.callId)).rejects.toThrow(/messages_voicemail_no_call/);
    await expect(insert('msg_vm_other', 'email', null)).rejects.toThrow(/messages_source_check/);
  });
});

describe('the voicemail email', () => {
  it("emails each call reader that a voicemail is waiting, with a link to the messages and none of the caller's details", async () => {
    await seedContact(database, ORG, { phone: CALLER, name: 'Jane Doe' });
    const message = await record();
    expect(await sendVoicemailEmail(deps(), { orgId: ORG, messageId: message.id })).toBe('sent');
    const [mail] = mailer.sent;
    expect(mail?.to).toEqual([READER]);
    expect(mail?.subject).toBe('A caller left a voicemail');
    expect(mail?.text).toContain(`${ORIGIN}/messages`);
    expect(mail?.tag).toBe('staff_email');
    expect(mail?.idempotencyKey).toBe(`appointments.voicemail_email:${message.id}:usr_reader`);
    const everything = JSON.stringify(mail);
    for (const secret of ['Jane', 'Doe', CALLER, '5550192', '42 seconds']) expect(everything).not.toContain(secret);
  });

  it('sends each reader a mail of their own, each with its own key', async () => {
    const other = 'other@example.test';
    people.setPeople(ORG, 'call_readers', [
      { userId: 'usr_reader', email: READER, name: 'Reader' },
      { userId: 'usr_other', email: other, name: null },
    ]);
    const message = await record();
    expect(await sendVoicemailEmail(deps(), { orgId: ORG, messageId: message.id })).toBe('sent');
    expect(mailer.sent.map((mail) => mail.to)).toEqual([[READER], [other]]);
    expect(new Set(mailer.sent.map((mail) => mail.idempotencyKey)).size).toBe(2);
  });

  it("with nobody to email, logs the operator's error line, the same as a call's, and sends nothing", async () => {
    people.setPeople(ORG, 'call_readers', []);
    const message = await record();
    expect(await sendVoicemailEmail(deps(), { orgId: ORG, messageId: message.id })).toBe('no_recipients');
    expect(mailer.sent).toEqual([]);
    const errors = log.lines.filter((line) => line.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.msg).toBe('no call readers to tell that a call left something waiting');
  });

  it('a message gone since, or one taken on a call, has nothing to tell', async () => {
    expect(await sendVoicemailEmail(deps(), { orgId: ORG, messageId: 'msg_gone' })).toBe('no_message');
    const ctx: CallContext = {
      orgId: ORG,
      agentId: `agt_${ORG}`,
      callId: 'call_voicemails_3',
      direction: 'inbound',
      taskId: null,
      phone: CALLER,
      keypad: true,
    };
    await startCall(database, ctx);
    const output = await withOrg(database.db, ORG, (tx) => h.messages.takeMessage(tx, ctx, { body: 'Hello.' }));
    expect(await sendVoicemailEmail(deps(), { orgId: ORG, messageId: output.message_id })).toBe('no_message');
    expect(mailer.sent).toEqual([]);
  });

  it("another organization's voicemail doesn't exist for the job run as this one (12)", async () => {
    const message = await record();
    await ensureOrg(database, 'org_voicemails_other');
    expect(await sendVoicemailEmail(deps(), { orgId: 'org_voicemails_other', messageId: message.id })).toBe(
      'no_message',
    );
  });

  it('throws when the people lookup or the email fails, so the job is retried', async () => {
    const message = await record();
    people.setKitDown(true);
    await expect(sendVoicemailEmail(deps(), { orgId: ORG, messageId: message.id })).rejects.toThrow();
    people.setKitDown(false);
    const failing = deps({
      sendMail: async () => {
        throw new Error('email vendor down');
      },
    });
    await expect(sendVoicemailEmail(failing, { orgId: ORG, messageId: message.id })).rejects.toThrow(
      'email vendor down',
    );
    expect(await sendVoicemailEmail(deps(), { orgId: ORG, messageId: message.id })).toBe('sent');
  });

  it('without VOICE_UI_ORIGIN, sends with no links and warns', async () => {
    const message = await record();
    await sendVoicemailEmail(deps({ uiOrigin: undefined }), { orgId: ORG, messageId: message.id });
    expect(mailer.sent[0]?.text).not.toContain('http');
    expect(log.lines.some((line) => line.level === 'warn')).toBe(true);
  });
});
