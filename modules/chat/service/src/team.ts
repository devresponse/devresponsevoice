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
  type Mail,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { orgDb, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  type ConversationRow,
  conversationJson,
  getListed,
  messageJson,
  messagesAfter,
  type Session,
} from './conversations.ts';
import type { ChatTables } from './tables.ts';
import { WORDS } from './texts.ts';
import { plain } from './words.ts';

type Db = ChatTables & VoiceDatabase;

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
 * Keeps what the visitor left, for the messages list and the conversation, and emails the team. Answers
 * how many messages the conversation had before.
 */
export async function takeRequest(
  s: Services,
  tx: OrgTransaction,
  session: Session,
  input: ChatRequestInput,
): Promise<number> {
  const db = orgDb<Db>(tx);
  const { id } = session.conversation;
  const now = s.now();
  const words = WORDS[session.conversation.language];
  const row = await db.selectFrom('chat_conversations').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (row === undefined) throw new ApiProblem('unauthorized', { detail: 'This chat has ended. Start a new one.' });
  const same = await db
    .selectFrom('chat_messages')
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
  await domain(s, 'messages').recordChatMessage(tx, {
    conversationId: id,
    name: input.name,
    phone,
    email,
    body: requestBody(input),
  });
  await db
    .insertInto('chat_messages')
    .values([
      {
        id: newId('chatMessage'),
        org_id: tx.orgId,
        conversation_id: id,
        seq: row.message_count + 1,
        sender: 'visitor',
        text: visitorText(input, words),
        client_id: input.id,
        created_at: now,
      },
      {
        id: newId('chatMessage'),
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
    .updateTable('chat_conversations')
    .set({
      message_count: row.message_count + 2,
      last_message_at: now,
      request_count: row.request_count + 1,
      waiting_since: row.waiting_since ?? now,
      visitor_name: input.name,
      visitor_phone: visitor.phone,
      visitor_email: visitor.email,
      contact_id: await contactOf(tx, visitor),
    })
    .where('id', '=', id)
    .execute();
  await queueStaffEmail(s, tx, id, { why: input.kind, at: now });
  return row.message_count;
}

/**
 * The contact with the visitor's number, or else with their address, for the inbox. The visitor only
 * typed them, so the link is never proof of who writes, and nothing of the contact is shown to them.
 */
async function contactOf(
  tx: OrgTransaction,
  visitor: { phone: string | null; email: string | null },
): Promise<string | null> {
  const contacts = orgDb<Db>(tx).selectFrom('contacts').select('id');
  const byPhone =
    visitor.phone === null ? undefined : await contacts.where('e164', '=', visitor.phone).executeTakeFirst();
  if (byPhone !== undefined) return byPhone.id;
  const byEmail =
    visitor.email === null
      ? undefined
      : await contacts.where(sql`lower(email)`, '=', sql`lower(btrim(${visitor.email}))`).executeTakeFirst();
  return byEmail?.id ?? null;
}

// The team's side ----------------------------------------------------------------------------------

async function lockConversation(tx: OrgTransaction, id: string): Promise<ConversationRow> {
  const row = await orgDb<Db>(tx)
    .selectFrom('chat_conversations')
    .selectAll()
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'No chat conversation with that ID in this organization.');
  return row;
}

/** Stores the team's message. In a messaging app it then waits for the app (`queueAppChat`). */
export async function reply(tx: OrgTransaction, id: string, message: { text: string; author: string }, now: Date) {
  const db = orgDb<Db>(tx);
  const row = await lockConversation(tx, id);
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
  await db
    .insertInto('chat_messages')
    .values({
      id: newId('chatMessage'),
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
    .updateTable('chat_conversations')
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
  const [stored] = await messagesAfter(tx, id, row.message_count);
  if (stored === undefined) throw new Error('the reply was not stored');
  return messageJson(stored);
}

export async function setAnswering(tx: OrgTransaction, id: string, answering: ChatAnswering, now: Date) {
  await lockConversation(tx, id);
  await orgDb<Db>(tx)
    .updateTable('chat_conversations')
    .set(answering === 'staff' ? { answering, staff_at: now } : { answering, staff_at: null, waiting_since: null })
    .where('id', '=', id)
    .execute();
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

export async function queueStaffEmail(
  s: Services,
  tx: OrgTransaction,
  conversationId: string,
  { why, at }: { why: Why; at: Date },
): Promise<void> {
  await s.jobs.send(
    staffEmailJob,
    { orgId: tx.orgId, conversationId, why, at: at.toISOString() },
    {
      tx,
      singletonKey: `${conversationId}:${at.getTime()}`,
      ...(why === 'waiting' ? { startAfter: new Date(at.getTime() + WAITING_EMAIL_AFTER_MS) } : {}),
    },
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
    orgDb<Db>(tx)
      .selectFrom('chat_conversations')
      .select(['waiting_since', 'channel'])
      .where('id', '=', input.conversationId)
      .executeTakeFirst(),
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
