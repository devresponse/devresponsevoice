// The staff emails (10.4 "Staff emails"; 12 "Staff emails"; QUESTIONS.md Q18): queued in the change's
// own transaction, sent once the call ends, to the call readers, with links and none of the caller's
// details, only what no earlier email for the call told; and the retried booking of a confirmed row.
// Messages are the calls module's: a test writes them as takeMessage does (seedCallMessage), and the
// consumer of calls.callback.requested.v1 queues the email, as takeMessage did before.

import type { CallContext, Mail } from '@devresponse/voice-contracts';
import { FakeMailer, FakePeopleDirectory } from '@devresponse/voice-contracts/fakes';
import { inModule, type VoiceDatabase, type VoiceEvent, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { Kysely } from 'kysely';
import { callMessagesConsumer } from '../src/consumers.ts';
import { scoped } from '../src/db.ts';
import { STAFF_EMAIL_WAIT_LIMIT_MS, type StaffEmailDeps, sendStaffEmail } from '../src/staff-emails.ts';
import {
  appointmentDriver,
  clearAppointments,
  type Harness,
  harness,
  memoryLogger,
  seedCallMessage,
  seedContact,
  seedService,
  startCall,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_staff_emails';
const CALLER = '+15145550191';
const ORIGIN = 'https://voice.example.test';
const READER = 'reader@example.test';

let h: Harness;
let log: ReturnType<typeof memoryLogger>;
let people: FakePeopleDirectory;
let mailer: FakeMailer;
let resent: Array<{ data: unknown; startAfter: Date | undefined; singletonKey: string | undefined }>;
let ctx: CallContext;
let callNo = 0;

function deps(more: Partial<StaffEmailDeps> = {}): StaffEmailDeps {
  const send: JobSender = async (_definition, data, options) => {
    resent.push({ data, startAfter: options?.startAfter, singletonKey: options?.singletonKey });
    return 'job_again';
  };
  return {
    db: database.db as Kysely<VoiceDatabase>,
    people,
    sendMail: (mail: Mail) => mailer.send(mail),
    send,
    logger: log.logger,
    now: h.clock.now,
    uiOrigin: ORIGIN,
    ...more,
  };
}

/** Sets the call's row as the calls module's own code does (`calls.calls`). */
async function setCall(values: { ended_at?: Date; started_at?: Date }): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', (db) => db.updateTable('calls.calls').set(values).where('id', '=', ctx.callId).execute()),
  );
}

async function endCall(at = h.clock.now()): Promise<void> {
  await setCall({ ended_at: at });
}

async function take(body: string, urgent = false): Promise<void> {
  await seedCallMessage(database, ORG, ctx.callId, { name: 'Jane Doe', from: CALLER, body, urgent, at: h.clock.now() });
}

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  h = harness();
  log = memoryLogger();
  people = new FakePeopleDirectory();
  people.setPeople(ORG, 'call_readers', [{ userId: 'usr_reader', email: READER, name: 'Reader' }]);
  mailer = new FakeMailer();
  resent = [];
  callNo += 1;
  ctx = {
    orgId: ORG,
    agentId: `agt_${ORG}`,
    callId: `call_staff_${callNo}`,
    direction: 'inbound',
    taskId: null,
    phone: CALLER,
    keypad: true,
  };
  await startCall(database, ctx);
  await setCall({ started_at: h.clock.now() });
});

describe('queueing', () => {
  it('calls.callback.requested.v1 queues the call staff email in its transaction, one per call, with IDs only', async () => {
    await take('Please call me.');
    const event: VoiceEvent = {
      id: '1',
      module: 'calls',
      orgId: ORG,
      type: 'calls.callback.requested.v1',
      aggregateType: 'callback_request',
      aggregateId: 'msg_1',
      aggregateVersion: 1,
      occurredAt: h.clock.now().toISOString(),
      payload: { message_id: 'msg_1', call_id: ctx.callId, urgent: false },
    };
    await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (trx) =>
        callMessagesConsumer.handle(trx, event, {
          tx,
          // biome-ignore lint/suspicious/noExplicitAny: the consumer reads only the job's send
          job: h.deps.jobs() as any,
        }),
      ),
    );
    // A message with no call queues nothing.
    await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (trx) =>
        callMessagesConsumer.handle(
          trx,
          { ...event, payload: { message_id: 'msg_2', call_id: null } },
          {
            tx,
            // biome-ignore lint/suspicious/noExplicitAny: the consumer reads only the job's send
            job: h.deps.jobs() as any,
          },
        ),
      ),
    );
    expect(callMessagesConsumer.patterns).toEqual(['calls.callback.requested.v1']);
    expect(h.sentJobs).toEqual([
      {
        name: 'appointments.staff_email',
        data: { orgId: ORG, callId: ctx.callId },
        singletonKey: ctx.callId,
        inTx: true,
      },
    ]);
  });
});

describe('the job', () => {
  it('waits for the call to end, looking again a minute later', async () => {
    await take('Please call me.');
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('waiting_for_call');
    expect(mailer.sent).toEqual([]);
    expect(resent).toEqual([
      {
        data: { orgId: ORG, callId: ctx.callId },
        startAfter: new Date(h.clock.now().getTime() + 60_000),
        singletonKey: ctx.callId,
      },
    ]);
  });

  it("emails the call readers once the call ends: a link, urgent when a message was, and none of the caller's details", async () => {
    await take('My card number is in this message.', true);
    await endCall();
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('sent');
    const [mail] = mailer.sent;
    expect(mail?.to).toEqual([READER]);
    expect(mail?.subject).toBe('Urgent: A caller left a message');
    expect(mail?.text).toContain(`${ORIGIN}/messages`);
    expect(mail?.idempotencyKey).toBe(`appointments.staff_email:${ctx.callId}:1:0:0:usr_reader`);
    const everything = JSON.stringify(mail);
    for (const secret of ['Jane', 'Doe', CALLER, '5550191', 'card number']) expect(everything).not.toContain(secret);
  });

  it('tells only what is new: a second run sends nothing, a later message is told on its own', async () => {
    await take('First.');
    await endCall();
    await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId });
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('nothing_new');
    await take('Second.');
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('sent');
    expect(mailer.sent).toHaveLength(2);
    expect(mailer.sent[1]?.idempotencyKey).toBe(`appointments.staff_email:${ctx.callId}:2:0:0:usr_reader`);
  });

  it('sends each reader a mail of their own, so no reader sees the others', async () => {
    const other = 'other@example.test';
    people.setPeople(ORG, 'call_readers', [
      { userId: 'usr_reader', email: READER, name: 'Reader' },
      { userId: 'usr_other', email: other, name: null },
    ]);
    await take('Hello.');
    await endCall();
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('sent');
    expect(mailer.sent.map((mail) => mail.to)).toEqual([[READER], [other]]);
    expect(new Set(mailer.sent.map((mail) => mail.idempotencyKey)).size).toBe(2);
  });

  it('a booking links to its call', async () => {
    const contact = await seedContact(database, ORG, { phone: CALLER, name: 'Jane Doe' });
    const service = await seedService(database, h, ORG, { name: 'Haircut', booking: 'book' });
    await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (db) =>
        db
          .insertInto('appointments.appointments')
          .values({
            id: 'appt_staff_email',
            org_id: ORG,
            contact_id: contact,
            service_id: service,
            staff_id: null,
            name: 'Jane Doe',
            starts_at: new Date('2026-12-10T15:00:00Z'),
            ends_at: new Date('2026-12-10T15:30:00Z'),
            status: 'booked',
            source_module: 'calls',
            source_id: ctx.callId,
          })
          .execute(),
      ),
    );
    await endCall();
    await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId });
    const [mail] = mailer.sent;
    expect(mail?.subject).toBe('A call changed your appointments');
    expect(mail?.text).toContain(`${ORIGIN}/calls/${ctx.callId}`);
    expect(mail?.text).toContain('booked an appointment');
  });

  it('with nobody to email, logs an error line and records it, so it is not tried again', async () => {
    people.setPeople(ORG, 'call_readers', []);
    await take('Hello.');
    await endCall();
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('no_recipients');
    expect(log.lines.filter((line) => line.level === 'error')).toHaveLength(1);
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('nothing_new');
  });

  it('throws when the people lookup fails, so the job is retried, and records nothing', async () => {
    people.setKitDown(true);
    await take('Hello.');
    await endCall();
    await expect(sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).rejects.toThrow();
    people.setKitDown(false);
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('sent');
  });

  it('throws when the email fails, so the job is retried', async () => {
    await take('Hello.');
    await endCall();
    const failing = deps({
      sendMail: async () => {
        throw new Error('email vendor down');
      },
    });
    await expect(sendStaffEmail(failing, { orgId: ORG, callId: ctx.callId })).rejects.toThrow('email vendor down');
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('sent');
  });

  it('without VOICE_UI_ORIGIN, sends with no links and warns', async () => {
    await take('Hello.');
    await endCall();
    await sendStaffEmail(deps({ uiOrigin: undefined }), { orgId: ORG, callId: ctx.callId });
    expect(mailer.sent[0]?.text).not.toContain('http');
    expect(log.lines.some((line) => line.level === 'warn')).toBe(true);
  });

  it('a call that never ended is emailed once the wait limit passes', async () => {
    await take('Hello.');
    h.clock.advance(STAFF_EMAIL_WAIT_LIMIT_MS + 1);
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: ctx.callId })).toBe('sent');
  });

  it('a call deleted since has nothing to tell', async () => {
    expect(await sendStaffEmail(deps(), { orgId: ORG, callId: 'call_gone' })).toBe('no_call');
  });
});

describe('a retried booking', () => {
  it('answers booked for an appointment confirmed since, never requested', async () => {
    const driver = appointmentDriver(database, h);
    await driver.setNow(new Date('2026-12-07T14:00:00Z'));
    const service = await driver.seedService(ORG, { name: 'Haircut', booking: 'book' });
    await driver.seedOpenings(ORG, {
      service,
      staff: null,
      date: '2026-12-08',
      slots: [{ start: '10:00', end: '10:30' }],
    });
    const openings = await withOrg(database.db, ORG, (tx) =>
      h.appointments.findOpenings(tx, ctx, { service: 'Haircut', date_from: '2026-12-08', date_to: '2026-12-08' }),
    );
    const slot = openings.slots[0]?.id ?? '';
    const input = { service: 'Haircut', slot, name: 'Jane Doe', mode: 'book' as const };
    const first = await withOrg(database.db, ORG, (tx) => h.appointments.bookAppointment(tx, ctx, input));
    await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (db) =>
        db
          .updateTable('appointments.appointments')
          .set({ status: 'confirmed' })
          .where('id', '=', first.appointment_id)
          .execute(),
      ),
    );
    const again = await withOrg(database.db, ORG, (tx) => h.appointments.bookAppointment(tx, ctx, input));
    expect(again).toEqual({ appointment_id: first.appointment_id, status: 'booked' });
    // The booking queued the call's staff email.
    expect(h.sentJobs.map((job) => job.name)).toContain('appointments.staff_email');
  });
});
