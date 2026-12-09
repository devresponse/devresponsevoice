// The staff emails (W1-APPT; design 10.4 "Staff emails", 12 "Staff emails"; contracts Q241, Q243;
// QUESTIONS.md Q18). After a call that leaves a message, books, moves or cancels an appointment, or
// asks for a change that waits for the staff, the organization's call readers get a short email that
// something is waiting, with a link to it, marked urgent when a message was. It carries none of the
// caller's details or words.
//
// The change queues `appointments.staff_email` in its own transaction ({ tx, singletonKey: callId },
// policy `stately`), so the job exists only if the change commits. The job waits for the call to end
// (`calls.ended_at`), sending itself again a minute later while it hasn't, then counts what the call
// left and emails what no earlier email for the call told (`call_staff_emails`). Recipients come from
// `PeopleDirectory.list(orgId, 'call_readers')`: a lookup error throws, so the job is retried; an
// empty list logs an error line. The mail goes through W1-FAIL's failover with an idempotency key.
//
// A voicemail the safety net recorded (IN-10) has no call to wait for: recordVoicemail queues
// `appointments.voicemail_email` for the message in W1-SAFE's import transaction, and that job emails
// the call readers at once, one mail each, that a voicemail is waiting (QUESTIONS.md Q19).

import { env as apiKitEnv, domain, jobServices, type Services } from '@devresponse/voice-api-kit';
import type { CallId, Mail, MessageId, OrgId, OrgTransaction, PeopleDirectory } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { orgDb, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import { defineJob, type JobSender } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { AppointmentTables } from './tables.ts';

type Db = AppointmentTables & VoiceDatabase;

/** How long after the call's start the job stops waiting for `ended_at` and emails anyway (QUESTIONS.md Q18). */
export const STAFF_EMAIL_WAIT_LIMIT_MS = 6 * 3_600_000;
/** How long the job waits before it looks again at a call that hasn't ended. */
export const STAFF_EMAIL_RECHECK_MS = 60_000;

export const staffEmailJob = defineJob({
  name: 'appointments.staff_email',
  data: z.strictObject({ orgId: z.string().min(1), callId: z.string().min(1) }),
  // At most one waiting and one running per call (singletonKey: callId).
  policy: 'stately',
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const services = jobServices(job);
    const outcome = await sendStaffEmail(staffEmailDeps(services, job.logger, job.send), job.data);
    job.logger.info('staff email', { call_id: job.data.callId, outcome });
  },
});

/**
 * The staff email for one safety-net voicemail (10.4 "Staff emails": "for each voicemail the safety
 * net records"; QUESTIONS.md Q19). At most one waiting and one running per message.
 */
export const voicemailEmailJob = defineJob({
  name: 'appointments.voicemail_email',
  data: z.strictObject({ orgId: z.string().min(1), messageId: z.string().min(1) }),
  policy: 'stately',
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const services = jobServices(job);
    const outcome = await sendVoicemailEmail(staffEmailDeps(services, job.logger, job.send), job.data);
    job.logger.info('voicemail email', { message_id: job.data.messageId, outcome });
  },
});

/** Queues the call's staff email in the change's own transaction (10.4 "Staff emails"). */
export async function queueStaffEmail(jobs: { send: JobSender }, tx: OrgTransaction, callId: CallId): Promise<void> {
  await jobs.send(staffEmailJob, { orgId: tx.orgId, callId }, { tx, singletonKey: callId });
}

/** Queues a voicemail's staff email in recordVoicemail's transaction (10.4 "Staff emails"; IN-10). */
export async function queueVoicemailEmail(
  jobs: { send: JobSender },
  tx: OrgTransaction,
  messageId: MessageId,
): Promise<void> {
  await jobs.send(voicemailEmailJob, { orgId: tx.orgId, messageId }, { tx, singletonKey: messageId });
}

/** What the job's run reads; tests pass their own. */
export interface StaffEmailDeps {
  db: Kysely<VoiceDatabase>;
  people: Pick<PeopleDirectory, 'list'>;
  /** Sends one mail through the `email` dependency under W1-FAIL's failover (7.3). */
  sendMail: (mail: Mail) => Promise<void>;
  /** Sends the job again, to look at a call that hasn't ended later. */
  send: JobSender;
  logger: Logger;
  now: () => Date;
  /** VOICE_UI_ORIGIN, such as https://voice.devresponse.com; undefined leaves the links out. */
  uiOrigin: string | undefined;
}

const uiOrigins = new WeakMap<Services, string | undefined>();

/**
 * Sets the Voice UI's origin the links use, for one `Services` (tests, or a server that has read it
 * already). Without it, the API kit's VOICE_UI_ORIGIN is read when an email is sent.
 */
export function useUiOrigin(services: Services, origin: string | undefined): void {
  uiOrigins.set(services, origin);
}

function uiOrigin(services: Services): string | undefined {
  return uiOrigins.has(services) ? uiOrigins.get(services) : apiKitEnv.read().VOICE_UI_ORIGIN;
}

function staffEmailDeps(services: Services, logger: Logger, send: JobSender): StaffEmailDeps {
  return {
    db: services.db,
    people: domain(services, 'people'),
    sendMail: (mail: Mail) => domain(services, 'failover').withFailover('email', (mailer) => mailer.send(mail)),
    send,
    logger,
    now: services.now,
    uiOrigin: uiOrigin(services),
  };
}

/** What a call left that staff are told about, as counts (IDs and counts only). */
export interface CallLeft {
  messages: number;
  urgentMessages: number;
  bookings: number;
  /** Moves, cancellations and changes that wait for the staff (`appointment_tool_changes`). */
  changes: number;
}

export type StaffEmailOutcome = 'waiting_for_call' | 'nothing_new' | 'sent' | 'no_recipients' | 'no_call';

/** The job's run: waits for the call to end, then emails what is new. Throws to be retried. */
export async function sendStaffEmail(
  deps: StaffEmailDeps,
  input: { orgId: OrgId; callId: CallId },
): Promise<StaffEmailOutcome> {
  const now = deps.now();
  const call = await withOrg(deps.db, input.orgId, (tx) =>
    orgDb(tx).selectFrom('calls').select(['started_at', 'ended_at']).where('id', '=', input.callId).executeTakeFirst(),
  );
  // A call deleted since: its records went with it, and there is nothing to tell.
  if (call === undefined) return 'no_call';
  if (call.ended_at === null && now.getTime() - call.started_at.getTime() < STAFF_EMAIL_WAIT_LIMIT_MS) {
    await deps.send(staffEmailJob, input, {
      singletonKey: input.callId,
      startAfter: new Date(now.getTime() + STAFF_EMAIL_RECHECK_MS),
    });
    return 'waiting_for_call';
  }
  if (call.ended_at === null) {
    deps.logger.warn('a call never ended; its staff email goes now', { call_id: input.callId });
  }

  const { left, told } = await withOrg(deps.db, input.orgId, async (tx) => ({
    left: await callLeft(tx, input.callId),
    told: await orgDb<Db>(tx)
      .selectFrom('call_staff_emails')
      .select(['messages', 'bookings', 'changes'])
      .where('call_id', '=', input.callId)
      .executeTakeFirst(),
  }));
  const fresh = {
    messages: Math.max(0, left.messages - (told?.messages ?? 0)),
    bookings: Math.max(0, left.bookings - (told?.bookings ?? 0)),
    changes: Math.max(0, left.changes - (told?.changes ?? 0)),
  };
  if (fresh.messages + fresh.bookings + fresh.changes === 0) return 'nothing_new';

  // A lookup error throws, so the job is retried (contracts Q243).
  const readers = await deps.people.list(input.orgId, 'call_readers');
  let outcome: 'sent' | 'no_recipients';
  if (readers.length === 0) {
    deps.logger.error('no call readers to tell that a call left something waiting', {
      org_id: input.orgId,
      call_id: input.callId,
    });
    outcome = 'no_recipients';
  } else {
    if (deps.uiOrigin === undefined) {
      deps.logger.warn('VOICE_UI_ORIGIN is not set, so the staff email has no links', { call_id: input.callId });
    }
    const urgent = fresh.messages > 0 && left.urgentMessages > 0;
    // One mail per reader, so no reader sees the others' addresses. A retry after a partial send
    // repeats every reader, and each reader's own key keeps the adapter from sending twice.
    const mail = staffMail(input.callId, fresh, urgent, deps.uiOrigin);
    for (const person of readers) {
      await deps.sendMail({
        to: [person.email],
        ...mail,
        tag: 'staff_email',
        idempotencyKey: `appointments.staff_email:${input.callId}:${left.messages}:${left.bookings}:${left.changes}:${person.userId}`,
      });
    }
    outcome = 'sent';
  }
  await withOrg(deps.db, input.orgId, (tx) =>
    orgDb<Db>(tx)
      .insertInto('call_staff_emails')
      .values({
        org_id: input.orgId,
        call_id: input.callId,
        messages: left.messages,
        bookings: left.bookings,
        changes: left.changes,
        outcome,
        sent_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'call_id']).doUpdateSet({
          messages: left.messages,
          bookings: left.bookings,
          changes: left.changes,
          outcome,
          sent_at: now,
        }),
      )
      .execute(),
  );
  return outcome;
}

/** Counts what the call left (messages, bookings, changes), in the organization's transaction. */
export async function callLeft(tx: OrgTransaction, callId: CallId): Promise<CallLeft> {
  const db = orgDb<Db>(tx);
  const messages = await db
    .selectFrom('messages')
    .select((eb) => [
      eb.fn.countAll<string>().as('n'),
      eb.fn.count<string>('id').filterWhere('urgent', '=', true).as('urgent'),
    ])
    .where('call_id', '=', callId)
    .executeTakeFirstOrThrow();
  const bookings = await db
    .selectFrom('appointments')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('call_id', '=', callId)
    .executeTakeFirstOrThrow();
  const changes = await db
    .selectFrom('appointment_tool_changes')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('call_id', '=', callId)
    .where('result', 'in', ['rescheduled', 'cancelled', 'requested'])
    .executeTakeFirstOrThrow();
  return {
    messages: Number(messages.n),
    urgentMessages: Number(messages.urgent),
    bookings: Number(bookings.n),
    changes: Number(changes.n),
  };
}

/**
 * The email: what is waiting and where, never the caller's name, number or words (12 "Staff
 * emails"). A message opens on the messages screen, a booking or a change on its call. The paths
 * `/messages` and `/calls/{id}` are W1-UI's (QUESTIONS.md Q18).
 */
export function staffMail(
  callId: CallId,
  fresh: { messages: number; bookings: number; changes: number },
  urgent: boolean,
  origin: string | undefined,
): Pick<Mail, 'subject' | 'text'> {
  const lines: string[] = [];
  const plural = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`);
  if (fresh.messages > 0) {
    lines.push(
      `A caller left ${plural(fresh.messages, 'a message', 'messages')}${urgent ? ', marked urgent' : ''}.`,
      origin === undefined ? 'Open the messages in DevResponse Voice.' : `Read it: ${origin}/messages`,
    );
  }
  if (fresh.bookings + fresh.changes > 0) {
    const what: string[] = [];
    if (fresh.bookings > 0) what.push(`booked ${plural(fresh.bookings, 'an appointment', 'appointments')}`);
    if (fresh.changes > 0)
      what.push(`changed, cancelled or asked to change ${plural(fresh.changes, 'an appointment', 'appointments')}`);
    lines.push(
      `A call ${what.join(' and ')}.`,
      origin === undefined ? 'Open the call in DevResponse Voice.' : `See the call: ${origin}/calls/${callId}`,
    );
  }
  const subject =
    fresh.messages > 0 ? `${urgent ? 'Urgent: ' : ''}A caller left a message` : 'A call changed your appointments';
  return { subject, text: `${lines.join('\n')}\n\nThe details are in DevResponse Voice, never in this email.\n` };
}

export type VoicemailEmailOutcome = 'sent' | 'no_recipients' | 'no_message';

/**
 * The voicemail job's run: emails each call reader that a voicemail is waiting, with a link to the
 * messages and none of the caller's details (12 "Staff emails"). A message gone since (the retention
 * purge) has nothing to tell. Nobody to email logs the same error line as a call's email, the
 * operator's alert. A lookup or a mail that fails throws, so the job is retried, and each reader's own
 * idempotency key keeps a retry from sending them twice where the adapter honors it.
 */
export async function sendVoicemailEmail(
  deps: Omit<StaffEmailDeps, 'send'>,
  input: { orgId: OrgId; messageId: MessageId },
): Promise<VoicemailEmailOutcome> {
  const message = await withOrg(deps.db, input.orgId, (tx) =>
    orgDb<Db>(tx)
      .selectFrom('messages')
      .select('id')
      .where('id', '=', input.messageId)
      .where('source', '=', 'voicemail')
      .executeTakeFirst(),
  );
  if (message === undefined) return 'no_message';

  // A lookup error throws, so the job is retried (contracts Q243).
  const readers = await deps.people.list(input.orgId, 'call_readers');
  if (readers.length === 0) {
    deps.logger.error('no call readers to tell that a call left something waiting', {
      org_id: input.orgId,
      message_id: input.messageId,
    });
    return 'no_recipients';
  }
  if (deps.uiOrigin === undefined) {
    deps.logger.warn('VOICE_UI_ORIGIN is not set, so the staff email has no links', { message_id: input.messageId });
  }
  const mail = voicemailMail(deps.uiOrigin);
  for (const person of readers) {
    await deps.sendMail({
      to: [person.email],
      ...mail,
      tag: 'staff_email',
      idempotencyKey: `appointments.voicemail_email:${input.messageId}:${person.userId}`,
    });
  }
  return 'sent';
}

/**
 * The voicemail's email: that a voicemail is waiting and where, never the caller's number or anything
 * they said (12 "Staff emails"). It opens on the messages screen, W1-UI's `/messages` (QUESTIONS.md Q18).
 */
export function voicemailMail(origin: string | undefined): Pick<Mail, 'subject' | 'text'> {
  const lines = [
    'A caller left a voicemail while the agent could not take the call.',
    origin === undefined ? 'Open the messages in DevResponse Voice.' : `See it: ${origin}/messages`,
  ];
  return {
    subject: 'A caller left a voicemail',
    text: `${lines.join('\n')}\n\nThe details are in DevResponse Voice, never in this email.\n`,
  };
}
