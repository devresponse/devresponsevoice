// The team in a conversation (design 21.1 level 3): what a visitor leaves for it, its replies, who
// answers, and the email that tells staff a visitor waits (10.4 "Staff emails": a link, and none of the
// visitor's details or words).

import { ApiProblem, env as apiKitEnv, domain, jobServices, type Services } from '@devresponse/voice-api-kit';
import {
  CHAT_LIMITS,
  type ChatAnswering,
  type ChatConversationChannel,
  type ChatRequestInput,
  type ChatRequestKind,
  chatPhone,
  DomainError,
  E164Schema,
  type Mail,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { withOrg } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { z } from 'zod';
import { contactFor } from './contacts.ts';
import {
  type ConversationRow,
  conversationJson,
  getListed,
  messageJson,
  messagesAfter,
  type Session,
} from './conversations.ts';
import { CHAT_EVENTS, emitConversation, emitHandoff, emitMessages } from './events.ts';
import { type ChatTrx, scoped } from './scope.ts';
import { WORDS } from './texts.ts';
import { plain } from './words.ts';

/** How long the team has to answer a visitor's message in the chat before an email says that they wait. */
export const WAITING_EMAIL_AFTER_MS = 5 * 60_000;

// What a visitor wants from the team --------------------------------------------------------------

const TEAM =
  /\b(?:(?:speak|talk|chat|connect(?: me)?|transfer(?: me)?|put me through) (?:to|with) (?:(?:a|an|the|your|some|real|live|actual) )*(?:human|person|people|agent|representative|rep|someone|somebody|staff|team|manager|operator|owner)|(?:real|live|actual) (?:human|person|agent)|leave (?:(?:you|them) )?a message|call me(?: back)?|parler (?:a|avec) (?:(?:un|une|des|votre|vos|quelqu'un de|la|le|l') ?)*(?:quelqu'un|humain|personne|agent|agente|conseiller|conseillere|representant|representante|equipe|responsable|gerant|gerante)|laisser un message|rappele[rz][ -]moi|me rappeler|vraie personne)\b/;
const APPOINTMENT =
  /\b(?:(?:book|make|schedule|set up|get|need|want|request|reserve|arrange) (?:me )?(?:an? |the |my )?(?:\w+ )?(?:appointment|booking|visit|consultation|time slot|slot|reservation)|(?:prendre|avoir|fixer|obtenir|reserver|demander|veux|voudrais|besoin d'un|faire une?) (?:un |une |mon )?(?:rendez-vous|rendez vous|rdv|reservation|consultation|visite))\b/;

/** The form that fits what the visitor asks for; null when they ask for neither. */
export function wantedRequest(question: string): ChatRequestKind | null {
  const text = plain(question);
  if (APPOINTMENT.test(text)) return 'appointment';
  return TEAM.test(text) ? 'message' : null;
}

/** The one word a messaging app's visitor is told to write for the team, and what else people write for it. */
const TEAM_WORD =
  /^(?:(?:the|your|a|l'|votre|une?) ?)?(?:team|staff|human|person|agent|representative|equipe|humain|personne|conseiller|conseillere)(?: please| s'il vous plait| svp)?[\s!.?]*$/;

/** As `wantedRequest`, in a messaging app, which has no form. */
export function wantedInApp(text: string): ChatRequestKind | null {
  return TEAM_WORD.test(plain(text).trim()) ? 'message' : wantedRequest(text);
}

// Requests -----------------------------------------------------------------------------------------

/** What the visitor sees as their own words: never the contact details, which aren't part of the talk. */
function visitorText(input: ChatRequestInput, words: (typeof WORDS)['en']): string {
  if (input.kind === 'message') return input.text;
  return [
    words.askedAppointment,
    ...(input.service === undefined ? [] : [`${words.forService} ${input.service}`]),
    `${words.when} ${input.preferred_time}`,
    ...(input.text === '' ? [] : ['', input.text]),
  ].join('\n');
}

/** What staff read in the list of messages, in English as the staff emails are. */
export function requestBody(input: ChatRequestInput): string {
  return visitorText(input, WORDS.en);
}

/**
 * Keeps what the visitor left, as a hand-off request for the team (chat.handoff_requests, published as
 * `chat.handoff.requested.v1` and the public `message.created`) and in the conversation, and emails the
 * team. Answers how many messages the conversation had before.
 */
export function takeRequest(
  s: Services,
  tx: OrgTransaction,
  session: Session,
  input: ChatRequestInput,
): Promise<number> {
  return scoped(tx, (db) => takeRequestIn(s, tx, db, session, input));
}

async function takeRequestIn(
  s: Services,
  tx: OrgTransaction,
  db: ChatTrx,
  session: Session,
  input: ChatRequestInput,
): Promise<number> {
  const { id } = session.conversation;
  const now = s.now();
  const words = WORDS[session.conversation.language];
  const row = await db.selectFrom('chat.conversations').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (row === undefined) throw new ApiProblem('unauthorized', { detail: 'This chat has ended. Start a new one.' });
  const same = await db
    .selectFrom('chat.messages')
    .select('id')
    .where('conversation_id', '=', id)
    .where('client_id', '=', input.id)
    .executeTakeFirst();
  if (same !== undefined) throw new ApiProblem('conflict', { detail: 'This was already sent.' });
  if (row.request_count >= CHAT_LIMITS.REQUESTS_PER_CONVERSATION) {
    throw new ApiProblem('rate_limited', { detail: 'The team already has your messages.' });
  }
  const phone = input.phone === undefined ? null : chatPhone(input.phone);
  const email = input.email ?? null;
  // The request schema's own rules; a breach is a bug here, before anything is written.
  if (phone !== null && !E164Schema.safeParse(phone).success) throw new TypeError('a chat gives an E.164 number');
  if (phone === null && email === null) throw new TypeError('a hand-off request has a phone or an email');
  const handoffId = await recordHandoff(s, tx, db, {
    conversationId: id,
    name: input.name,
    phone,
    email,
    body: requestBody(input),
    now,
  });
  const visitorId = newId('chatMessage');
  const answerId = newId('chatMessage');
  await db
    .insertInto('chat.messages')
    .values([
      {
        id: visitorId,
        org_id: tx.orgId,
        conversation_id: id,
        seq: row.message_count + 1,
        sender: 'visitor',
        text: visitorText(input, words),
        client_id: input.id,
        created_at: now,
      },
      {
        id: answerId,
        org_id: tx.orgId,
        conversation_id: id,
        seq: row.message_count + 2,
        sender: 'agent',
        text: input.kind === 'appointment' ? words.appointmentSent : words.messageSent,
        answered_by: 'instant',
        created_at: now,
      },
    ])
    .execute();
  const visitor = { phone: phone ?? row.visitor_phone, email: email ?? row.visitor_email };
  await db
    .updateTable('chat.conversations')
    .set({
      message_count: row.message_count + 2,
      last_message_at: now,
      request_count: row.request_count + 1,
      waiting_since: row.waiting_since ?? now,
      visitor_name: input.name,
      visitor_phone: visitor.phone,
      visitor_email: visitor.email,
      // The visitor only typed them, so the link is never proof of who writes (contacts.ts).
      contact_id: await contactFor(db, {
        id,
        channel: row.channel,
        channel_conversation: row.channel_conversation,
        visitor_phone: visitor.phone,
        visitor_email: visitor.email,
      }),
    })
    .where('id', '=', id)
    .execute();
  await emitMessages(tx, db, CHAT_EVENTS.messageCreated, [visitorId, answerId]);
  await emitConversation(tx, db, CHAT_EVENTS.conversationUpdated, id);
  await emitHandoff(tx, db, CHAT_EVENTS.handoffRequested, handoffId);
  await queueStaffEmail(s, tx, id, { why: input.kind, at: now });
  return row.message_count;
}

/**
 * Stores what a visitor left for the team (design 21.1 level 3; contracts Q276) and publishes it as
 * `message.created` (with `call_id` null), as the messages service did for the chat until the module
 * split. It isn't urgent and asks for no callback: nobody verified the number. It isn't filed under a
 * contact either (contact_id null), for the same reason; the conversation's link is in the events.
 * Inside the chat module.
 */
async function recordHandoff(
  s: Services,
  tx: OrgTransaction,
  db: ChatTrx,
  input: { conversationId: string; name: string; phone: string | null; email: string | null; body: string; now: Date },
): Promise<string> {
  const id = newId('message', input.now.getTime());
  await db
    .insertInto('chat.handoff_requests')
    .values({
      id,
      org_id: tx.orgId,
      conversation_id: input.conversationId,
      contact_id: null,
      name: input.name,
      phone: input.phone,
      email: input.email,
      body: input.body,
      urgent: false,
      created_at: input.now,
      updated_at: input.now,
    })
    .execute();
  await domain(s, 'events').emit(tx, {
    type: 'message.created',
    data: { message_id: id, call_id: null, urgent: false, callback_task_id: null },
  });
  return id;
}

// The team's side ----------------------------------------------------------------------------------

async function lockConversation(db: ChatTrx, id: string): Promise<ConversationRow> {
  const row = await db.selectFrom('chat.conversations').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'No chat conversation with that ID in this organization.');
  return row;
}

/** Stores the team's message. In a messaging app it then waits for the app (`queueAppChat`). */
export async function reply(tx: OrgTransaction, id: string, message: { text: string; author: string }, now: Date) {
  const stored = await scoped(tx, (db) => replyIn(tx, db, id, message, now));
  return messageJson(stored);
}

async function replyIn(
  tx: OrgTransaction,
  db: ChatTrx,
  id: string,
  message: { text: string; author: string },
  now: Date,
) {
  const row = await lockConversation(db, id);
  const inApp = row.channel !== 'web';
  if (inApp && row.channel_id === null) {
    throw new DomainError(
      'conflict',
      "The app this chat is in is no longer connected, so the visitor can't get a reply.",
    );
  }
  if (row.session_expires_at <= now) {
    throw new DomainError('conflict', "The visitor's chat has ended, so they can't read a reply.");
  }
  const messageId = newId('chatMessage');
  await db
    .insertInto('chat.messages')
    .values({
      id: messageId,
      org_id: tx.orgId,
      conversation_id: id,
      seq: row.message_count + 1,
      sender: 'staff',
      text: message.text,
      author_id: message.author,
      delivery: inApp ? 'waiting' : null,
      created_at: now,
    })
    .execute();
  await db
    .updateTable('chat.conversations')
    .set({
      message_count: sql`message_count + 1`,
      last_message_at: now,
      answering: 'staff',
      staff_at: now,
      waiting_since: null,
      answered_seq: row.message_count,
    })
    .where('id', '=', id)
    .execute();
  await emitMessages(tx, db, CHAT_EVENTS.messageCreated, [messageId]);
  await emitConversation(tx, db, CHAT_EVENTS.conversationUpdated, id);
  const [stored] = await messagesAfter(tx, id, row.message_count);
  if (stored === undefined) throw new Error('the reply was not stored');
  return stored;
}

export async function setAnswering(tx: OrgTransaction, id: string, answering: ChatAnswering, now: Date) {
  await scoped(tx, async (db) => {
    await lockConversation(db, id);
    await db
      .updateTable('chat.conversations')
      .set(answering === 'staff' ? { answering, staff_at: now } : { answering, staff_at: null, waiting_since: null })
      .where('id', '=', id)
      .execute();
    await emitConversation(tx, db, CHAT_EVENTS.conversationUpdated, id);
  });
  return conversationJson(await getListed(tx, id), now);
}

// The email ----------------------------------------------------------------------------------------

const WhySchema = z.enum(['message', 'appointment', 'waiting']);
type Why = z.infer<typeof WhySchema>;

export const staffEmailJob = defineJob({
  name: 'chat.staff_email',
  data: z.strictObject({
    orgId: z.string().min(1),
    conversationId: z.string().min(1),
    why: WhySchema,
    /** When the visitor asked, or began to wait. */
    at: z.iso.datetime(),
  }),
  policy: 'stately',
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const outcome = await sendStaffEmail(jobServices(job), job.data);
    job.logger.info('chat staff email', { conversation_id: job.data.conversationId, outcome });
  },
});
type StaffEmailData = z.infer<typeof staffEmailJob.data>;

/**
 * Queues the staff email in `tx`. It enters the chat module itself (jobs.send runs only inside the
 * sending module's inModule), so callers in or out of `scoped` may call it.
 */
export async function queueStaffEmail(
  s: Services,
  tx: OrgTransaction,
  conversationId: string,
  { why, at }: { why: Why; at: Date },
): Promise<void> {
  await scoped(tx, () =>
    s.jobs.send(
      staffEmailJob,
      { orgId: tx.orgId, conversationId, why, at: at.toISOString() },
      {
        tx,
        singletonKey: `${conversationId}:${at.getTime()}`,
        ...(why === 'waiting' ? { startAfter: new Date(at.getTime() + WAITING_EMAIL_AFTER_MS) } : {}),
      },
    ),
  );
}

const SUBJECTS: Readonly<Record<Why, string>> = {
  message: 'A chat visitor left a message',
  appointment: 'A chat visitor asks for an appointment',
  waiting: 'A chat visitor waits for your answer',
};

export function staffMail(
  why: Why,
  conversationId: string,
  origin: string | undefined,
  channel: ChatConversationChannel = 'web',
): Pick<Mail, 'subject' | 'text'> {
  const where =
    origin === undefined
      ? 'Open the chats in DevResponse Voice.'
      : `See it and answer: ${origin}/chats/${encodeURIComponent(conversationId)}`;
  return {
    subject: SUBJECTS[why],
    text: `${SUBJECTS[why]} ${channel === 'web' ? 'on your website' : 'in a messaging app'}.\n${where}\n\nThe details are in DevResponse Voice, never in this email.\n`,
  };
}

/** The job's run. Throws to be retried; each reader's own key keeps a retry from sending twice. */
export async function sendStaffEmail(
  s: Services,
  input: StaffEmailData,
  origin: string | undefined = apiKitEnv.read().VOICE_UI_ORIGIN,
): Promise<'sent' | 'answered' | 'no_recipients' | 'gone'> {
  const orgId = input.orgId as OrgId;
  const row = await withOrg(s.db, orgId, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('chat.conversations')
        .select(['waiting_since', 'channel'])
        .where('id', '=', input.conversationId)
        .executeTakeFirst(),
    ),
  );
  if (row === undefined) return 'gone';
  if (input.why === 'waiting' && row.waiting_since?.toISOString() !== new Date(input.at).toISOString()) {
    return 'answered';
  }
  const readers = await domain(s, 'people').list(orgId, 'call_readers');
  if (readers.length === 0) {
    s.logger.error('no call readers to tell that a chat visitor waits', {
      org_id: orgId,
      conversation_id: input.conversationId,
    });
    return 'no_recipients';
  }
  if (origin === undefined) s.logger.warn('VOICE_UI_ORIGIN is not set, so the staff email has no link', {});
  const mail = staffMail(input.why, input.conversationId, origin, row.channel);
  for (const person of readers) {
    await domain(s, 'failover').withFailover('email', (mailer) =>
      mailer.send({
        to: [person.email],
        ...mail,
        tag: 'staff_email',
        idempotencyKey: `chat.staff_email:${input.conversationId}:${input.at}:${person.userId}`,
      }),
    );
  }
  return 'sent';
}
