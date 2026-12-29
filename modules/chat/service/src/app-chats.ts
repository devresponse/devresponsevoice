// Conversations in messaging apps (design 21.7 step 4; contracts Q277). A webhook only stores what
// somebody wrote, in one short transaction with the job that answers it, so nothing is lost when a
// process stops and the app never waits for a model.
//
// `chat.app` works one conversation at a time: it sends what waits for the app, answers what nobody
// answered yet, and sends that. The conversation's row is locked while a message is stored and while the
// job looks for one, so a message is either seen by the run under way or gets a run of its own.

import { ApiProblem, jobServices, type Services } from '@devresponse/voice-api-kit';
import {
  CHAT_LIMITS,
  type ChatAnsweredBy,
  type ChatChannelMessage,
  type ChatDelivery,
  type ChatLanguage,
  isVendorError,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { answerEvents, type Question } from './answer.ts';
import {
  type ChannelRow,
  channelAdapter,
  channelByRoute,
  channelSecrets,
  isChannelSecret,
  noteChannel,
} from './channels.ts';
import { contactFor } from './contacts.ts';
import { answeringNow, type ConversationRow, languageOf, type Session } from './conversations.ts';
import { CHAT_EVENTS, emitConversation, emitMessages } from './events.ts';
import { CONVERSATION_LIMIT } from './limits.ts';
import { type ChatTrx, scoped } from './scope.ts';
import { queueStaffEmail, wantedInApp } from './team.ts';
import { WORDS } from './texts.ts';
import type { WidgetRow } from './widgets.ts';

/** A message the app didn't take for this long is given up: an answer a day late helps nobody. */
export const DELIVERY_MS = 24 * 3_600_000;
/** Runs that try for an answer before the visitor is told that something went wrong. */
const ANSWER_ATTEMPTS = 3;
/** Messages written before an answer are answered together; the most of them the model is given, in characters. */
const QUESTION_MAX_CHARS = 4_000;
const HISTORY = 8;

// What somebody wrote --------------------------------------------------------------------------------

/** Takes a webhook request. Throws a 404 for an unknown address and a 401 without the secret. */
export async function takeWebhook(
  s: Services,
  routeToken: string,
  request: { headers: Readonly<Record<string, string>>; body: Uint8Array },
): Promise<void> {
  const found = await channelByRoute(s.db, routeToken);
  if (found === null) throw new ApiProblem('not_found', { detail: 'Nothing is connected at this address.' });
  const { channel, live } = found;
  const messages = channelAdapter(s, channel.kind).receive({
    ...request,
    isSecret: (value) => isChannelSecret(channel, value),
  });
  if (messages === null) throw new ApiProblem('unauthorized', { detail: "The request isn't from the app." });
  // Switched off: the app would only send it again.
  if (!live) return;
  for (const message of messages) {
    const outcome = await withOrg(s.db, channel.org_id as OrgId, (tx) => takeMessage(s, tx, channel.id, message));
    s.logger.info('chat app message', { org_id: channel.org_id, channel_id: channel.id, kind: channel.kind, outcome });
  }
}

type Taken = 'taken' | 'repeated' | 'too_many' | 'gone';

function takeMessage(s: Services, tx: OrgTransaction, channelId: string, message: ChatChannelMessage): Promise<Taken> {
  return scoped(tx, (db) => takeMessageIn(s, tx, db, channelId, message));
}

async function takeMessageIn(
  s: Services,
  tx: OrgTransaction,
  db: ChatTrx,
  channelId: string,
  message: ChatChannelMessage,
): Promise<Taken> {
  const now = s.now();
  // One message of an account at a time, for as long as this takes: two first messages make one conversation.
  const channel = await db
    .selectFrom('chat.channels')
    .selectAll()
    .where('id', '=', channelId)
    .forUpdate()
    .executeTakeFirst();
  if (channel === undefined) return 'gone';
  const counts = await db
    .selectFrom('chat.messages as m')
    .innerJoin('chat.conversations as c', (join) =>
      join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'),
    )
    .select((eb) => [
      eb.fn.countAll<string>().filterWhere('m.client_id', '=', message.id).as('same'),
      eb.fn
        .countAll<string>()
        .filterWhere('m.created_at', '>', new Date(now.getTime() - CONVERSATION_LIMIT.windowMs))
        .as('lately'),
    ])
    .where('c.channel_id', '=', channel.id)
    .where('c.channel_conversation', '=', message.conversation)
    // Each thing somebody sends leaves one message with its ID: theirs, or the chat's answer to it.
    .where('m.client_id', 'is not', null)
    .executeTakeFirstOrThrow();
  if (Number(counts.same) > 0) return 'repeated';
  if (Number(counts.lately) >= CONVERSATION_LIMIT.limit) return 'too_many';

  const widget = await db
    .selectFrom('chat.widgets')
    .selectAll()
    .where('id', '=', channel.widget_id)
    .executeTakeFirstOrThrow();
  const found = await openConversation(db, channel, message.conversation, now);
  const conversation = found ?? (await newConversation(s, tx, db, channel, widget, message, now));
  const words = WORDS[conversation.language];
  const answering = answeringNow(conversation, now);
  const text = message.text?.trim() ?? '';
  let seq = conversation.message_count;
  const added: string[] = [];
  const add = async (row: { sender: 'visitor' | 'agent'; text: string; client_id?: string }): Promise<void> => {
    seq += 1;
    const id = newId('chatMessage');
    added.push(id);
    await db
      .insertInto('chat.messages')
      .values({
        id,
        org_id: tx.orgId,
        conversation_id: conversation.id,
        seq,
        created_at: now,
        ...(row.sender === 'agent' ? { answered_by: 'instant' as const, delivery: 'waiting' as const } : {}),
        ...row,
      })
      .execute();
  };
  const set: Partial<Omit<ConversationRow, 'version'>> = {};

  if (found === undefined || message.opened) {
    const greeting = await greetingIn(db, tx.orgId, widget, conversation.language);
    await add({ sender: 'agent', text: greeting, ...(message.opened ? { client_id: message.id } : {}) });
  }
  if (!message.opened && text === '') {
    await add({ sender: 'agent', text: words.onlyText, client_id: message.id });
  } else if (!message.opened && text.length > CHAT_LIMITS.MESSAGE_MAX_CHARS) {
    await add({ sender: 'agent', text: words.tooLong(CHAT_LIMITS.MESSAGE_MAX_CHARS), client_id: message.id });
  } else if (!message.opened) {
    await add({ sender: 'visitor', text, client_id: message.id });
    if (answering === 'staff') {
      set.answered_seq = seq;
      if (conversation.waiting_since === null) {
        set.waiting_since = now;
        await queueStaffEmail(s, tx, conversation.id, { why: 'waiting', at: now });
      }
    } else {
      set.answering = 'agent';
      const wanted = wantedInApp(text);
      if (wanted !== null) {
        // The app keeps the conversation, so the team answers in it: no form, no contact details.
        await add({ sender: 'agent', text: wanted === 'appointment' ? words.teamForAppointment : words.teamTold });
        set.answered_seq = seq;
        set.answering = 'staff';
        set.staff_at = now;
        set.waiting_since = now;
        set.request_count = conversation.request_count + 1;
        // Past the limit they still reach the team, in the list of those who wait, without another email.
        if (conversation.request_count < CHAT_LIMITS.REQUESTS_PER_CONVERSATION) {
          await queueStaffEmail(s, tx, conversation.id, { why: wanted, at: now });
        }
      }
    }
  }
  const visitorName = conversation.visitor_name ?? message.name?.slice(0, CHAT_LIMITS.REQUEST_FIELD_MAX_CHARS) ?? null;
  await db
    .updateTable('chat.conversations')
    .set({
      ...set,
      message_count: seq,
      last_message_at: now,
      session_expires_at: answerableUntil(s, channel, now),
      visitor_name: visitorName,
    })
    .where('id', '=', conversation.id)
    .execute();
  if (found === undefined) {
    await emitConversation(tx, db, CHAT_EVENTS.conversationStarted, conversation.id);
  } else if (
    (set.answering !== undefined && set.answering !== conversation.answering) ||
    set.waiting_since !== undefined ||
    visitorName !== conversation.visitor_name
  ) {
    await emitConversation(tx, db, CHAT_EVENTS.conversationUpdated, conversation.id);
  }
  await emitMessages(tx, db, CHAT_EVENTS.messageCreated, added);
  await queueAppChat(s, tx, conversation.id);
  return 'taken';
}

/** How long the app lets us answer from now, and at most as long as the conversation is kept. */
function answerableUntil(s: Services, channel: ChannelRow, now: Date): Date {
  const kept = CHAT_LIMITS.RETENTION_DAYS * 86_400_000;
  return new Date(now.getTime() + Math.min(channelAdapter(s, channel.kind).answerWindowMs ?? kept, kept));
}

/** The conversation somebody goes on with: their latest, unless it is full. */
async function openConversation(
  db: ChatTrx,
  channel: ChannelRow,
  person: string,
  now: Date,
): Promise<ConversationRow | undefined> {
  const row = await db
    .selectFrom('chat.conversations')
    .selectAll()
    .where('channel_id', '=', channel.id)
    .where('channel_conversation', '=', person)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .forUpdate()
    .executeTakeFirst();
  // While the team answers, or a message waits for it, a full conversation still goes on.
  if (row === undefined || answeringNow(row, now) === 'staff' || row.waiting_since !== null) return row;
  const { written } = await db
    .selectFrom('chat.messages')
    .select((eb) => eb.fn.countAll<string>().as('written'))
    .where('conversation_id', '=', row.id)
    .where('sender', '=', 'visitor')
    .executeTakeFirstOrThrow();
  return Number(written) >= CHAT_LIMITS.MESSAGES_PER_CONVERSATION ? undefined : row;
}

/** A new conversation, linked to the contact core knows the person's account in the app by. */
async function newConversation(
  s: Services,
  tx: OrgTransaction,
  db: ChatTrx,
  channel: ChannelRow,
  widget: WidgetRow,
  message: ChatChannelMessage,
  now: Date,
): Promise<ConversationRow> {
  const spoken = message.language?.slice(0, 2).toLowerCase();
  const id = newId('chatConversation');
  const contactId = await contactFor(db, {
    id,
    channel: channel.kind,
    channel_conversation: message.conversation,
    visitor_phone: null,
    visitor_email: null,
  });
  return db
    .insertInto('chat.conversations')
    .values({
      id,
      org_id: tx.orgId,
      widget_id: widget.id,
      channel: channel.kind,
      channel_id: channel.id,
      channel_conversation: message.conversation,
      session_hash: null,
      session_expires_at: answerableUntil(s, channel, now),
      language: languageOf(widget.texts, spoken === 'fr' || spoken === 'en' ? spoken : undefined),
      contact_id: contactId,
      last_message_at: now,
      created_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** The widget's greeting, that the assistant is automated (21.6), and how to reach the team. */
async function greetingIn(db: ChatTrx, orgId: string, widget: WidgetRow, language: ChatLanguage): Promise<string> {
  const words = WORDS[language];
  const own = widget.texts.find((one) => one.language === language)?.greeting ?? null;
  if (own !== null) return `${own}\n\n${words.automated} ${words.writeTeam}`;
  const org = await db.selectFrom('core.orgs').select('name').where('id', '=', orgId).executeTakeFirstOrThrow();
  return `${words.greeting(org.name)}\n\n${words.writeTeam}`;
}

// The job ---------------------------------------------------------------------------------------------

export const appChatJob = defineJob({
  name: 'chat.app',
  data: z.strictObject({ orgId: z.string().min(1), conversationId: z.string().min(1) }),
  policy: 'stately',
  // Longer than DELIVERY_MS in all, so that the last run finds what to give up.
  retry: { limit: 36, delaySeconds: 5, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 300,
  concurrency: 10,
  async run(job) {
    const outcome = await runAppChat(jobServices(job), job.data, job.attempt);
    job.logger.info('chat app conversation', { conversation_id: job.data.conversationId, outcome });
  },
});
type AppChatData = z.infer<typeof appChatJob.data>;

/**
 * Has the conversation worked: sent what waits, answered what waits. In the transaction that stored it;
 * it enters the chat module itself (jobs.send runs only inside the sending module's inModule).
 */
export async function queueAppChat(
  s: Services,
  tx: OrgTransaction,
  conversationId: string,
  startAfter?: Date,
): Promise<void> {
  await scoped(tx, () =>
    s.jobs.send(
      appChatJob,
      { orgId: tx.orgId, conversationId },
      { tx, singletonKey: conversationId, ...(startAfter === undefined ? {} : { startAfter }) },
    ),
  );
}

interface Work {
  session: Session;
  channel: ChannelRow;
  person: string;
}

/** The conversation with its connection, as the platform for the organization's status; null when it can't be answered. */
async function findWork(s: Services, data: AppChatData): Promise<Work | null> {
  return withPlatform(s.db, (tx) => scoped(tx, (db) => findWorkIn(db, data)));
}

async function findWorkIn(db: ChatTrx, data: AppChatData): Promise<Work | null> {
  const row = await db
    .selectFrom('chat.conversations as c')
    .innerJoin('chat.widgets as w', (join) => join.onRef('w.org_id', '=', 'c.org_id').onRef('w.id', '=', 'c.widget_id'))
    .innerJoin('core.orgs as orgs', 'orgs.id', 'c.org_id')
    .selectAll('c')
    .select(['orgs.name as org_name', 'w.agent_id', 'w.answer_level'])
    .where('c.org_id', '=', data.orgId)
    .where('c.id', '=', data.conversationId)
    .where('w.enabled', '=', true)
    .where('w.deleted_at', 'is', null)
    .where('orgs.kit_status', '=', 'active')
    .where('orgs.operator_suspended_at', 'is', null)
    .executeTakeFirst();
  if (row === undefined || row.channel_id === null || row.channel_conversation === null) return null;
  const channel = await db
    .selectFrom('chat.channels')
    .selectAll()
    .where('org_id', '=', data.orgId)
    .where('id', '=', row.channel_id)
    .executeTakeFirst();
  if (channel === undefined) return null;
  const { org_name, agent_id, answer_level, ...conversation } = row;
  return {
    session: {
      orgId: conversation.org_id as OrgId,
      orgName: org_name,
      conversation,
      widget: { id: conversation.widget_id, agent_id, answer_level },
    },
    channel,
    person: row.channel_conversation,
  };
}

/** The job's run. Throws to be retried. */
export async function runAppChat(
  s: Services,
  data: AppChatData,
  attempt = 1,
): Promise<'done' | 'gone' | 'key_refused' | 'later'> {
  const work = await findWork(s, data);
  if (work === null) {
    await withOrg(s.db, data.orgId as OrgId, (tx) => giveUp(tx, data.conversationId));
    return 'gone';
  }
  const { key } = await channelSecrets(s, work.channel);
  for (;;) {
    const sent = await deliver(s, work, key);
    if (sent !== 'done') return sent;
    const question = await withOrg(s.db, work.session.orgId, (tx) =>
      scoped(tx, (db) => nextQuestion(s, db, work.session)),
    );
    if (question === null) return 'done';
    await answer(s, work, key, question, attempt);
  }
}

interface AppQuestion extends Question {
  /** The last message it answers. */
  seq: number;
}

/** What nobody answered yet, as one question; null when there is nothing, or the team answers. */
async function nextQuestion(s: Services, db: ChatTrx, session: Session): Promise<AppQuestion | null> {
  const row = await db
    .selectFrom('chat.conversations')
    .select(['answering', 'staff_at', 'answered_seq', 'message_count'])
    .where('id', '=', session.conversation.id)
    .forUpdate()
    .executeTakeFirst();
  if (row === undefined || answeringNow(row, s.now()) === 'staff') return null;
  const waiting = await db
    .selectFrom('chat.messages')
    .select(['seq', 'text'])
    .where('conversation_id', '=', session.conversation.id)
    .where('sender', '=', 'visitor')
    .where('seq', '>', row.answered_seq)
    .orderBy('seq')
    .execute();
  const first = waiting[0];
  const last = waiting.at(-1);
  if (first === undefined || last === undefined) return null;
  const history = await db
    .selectFrom('chat.messages')
    .select(['sender', 'text'])
    .where('conversation_id', '=', session.conversation.id)
    .where('seq', '<', first.seq)
    .orderBy('seq', 'desc')
    .limit(HISTORY)
    .execute();
  return {
    runId: `run_${last.seq}`,
    text: waiting
      .map((one) => one.text)
      .join('\n')
      .slice(-QUESTION_MAX_CHARS),
    history: history.reverse(),
    seq: last.seq,
  };
}

async function answer(s: Services, work: Work, key: string, question: AppQuestion, attempt: number): Promise<void> {
  const { session, channel, person } = work;
  // Only a sign of life: an answer comes without it too.
  await channelAdapter(s, channel.kind)
    .typing(key, person)
    .catch((error) => s.logger.debug('chat: the app was not told that an answer comes', { error }));
  let stored = false;
  // The person can't be seen to leave, so nothing stops the answer but its own time limit (answer.ts).
  for await (const event of answerEvents(s, session, question, new AbortController().signal)) {
    if (event.type === 'TEXT_MESSAGE_START') stored = true;
  }
  if (!stored && attempt < ANSWER_ATTEMPTS) throw new Error('chat: no answer could be made; trying again');
  await withOrg(s.db, session.orgId, (tx) =>
    scoped(tx, async (db) => {
      if (!stored) await addAnswer(tx, db, session, WORDS[session.conversation.language].failed, 'none', s.now());
      await db
        .updateTable('chat.conversations')
        .set((eb) => ({ answered_seq: eb.fn<number>('greatest', ['answered_seq', eb.val(question.seq)]) }))
        .where('id', '=', session.conversation.id)
        .execute();
    }),
  );
}

async function addAnswer(
  tx: OrgTransaction,
  db: ChatTrx,
  session: Session,
  text: string,
  answeredBy: ChatAnsweredBy,
  now: Date,
): Promise<void> {
  const row = await db
    .updateTable('chat.conversations')
    .set((eb) => ({ message_count: eb('message_count', '+', 1), last_message_at: now }))
    .where('id', '=', session.conversation.id)
    .returning('message_count')
    .executeTakeFirst();
  if (row === undefined) return;
  const id = newId('chatMessage');
  await db
    .insertInto('chat.messages')
    .values({
      id,
      org_id: tx.orgId,
      conversation_id: session.conversation.id,
      seq: row.message_count,
      sender: 'agent',
      text,
      answered_by: answeredBy,
      delivery: 'waiting',
      created_at: now,
    })
    .execute();
  await emitMessages(tx, db, CHAT_EVENTS.messageCreated, [id]);
}

/** A model writes **bold** now and then, though it is told not to; an app would show the marks. */
const withoutBold = (text: string): string => text.replaceAll(/\*\*(?=\S)([^*\n]+)\*\*/g, '$1');

/** Sends what waits, in order. A message is sent again only when the app didn't say that it took it. */
async function deliver(s: Services, work: Work, key: string): Promise<'done' | 'gone' | 'key_refused' | 'later'> {
  const { session, channel, person } = work;
  const { orgId, conversation } = session;
  const adapter = channelAdapter(s, channel.kind);
  const mark = (id: string, delivery: ChatDelivery) =>
    withOrg(s.db, orgId, (tx) => scoped(tx, (db) => markDelivery(tx, db, [id], delivery)));
  for (;;) {
    const next = await withOrg(s.db, orgId, (tx) =>
      scoped(tx, (db) =>
        db
          .selectFrom('chat.messages')
          .select(['id', 'sender', 'text', 'created_at'])
          .where('conversation_id', '=', conversation.id)
          .where('delivery', '=', 'waiting')
          .orderBy('seq')
          .limit(1)
          .executeTakeFirst(),
      ),
    );
    if (next === undefined) return 'done';
    if (s.now().getTime() - next.created_at.getTime() > DELIVERY_MS) {
      await mark(next.id, 'failed');
      continue;
    }
    try {
      await adapter.send(key, {
        conversation: person,
        text: next.sender === 'agent' ? withoutBold(next.text) : next.text,
      });
    } catch (error) {
      if (!isVendorError(error)) throw error;
      s.logger.warn('chat: a messaging app did not take a message', {
        org_id: orgId,
        channel_id: channel.id,
        kind: error.kind,
        error,
      });
      switch (error.kind) {
        case 'auth':
          await withOrg(s.db, orgId, async (tx) => {
            await noteChannel(tx, channel.id, s.now());
            await giveUp(tx, conversation.id);
          });
          return 'key_refused';
        // They blocked the account, or left: neither this message nor the next arrives.
        case 'not_found':
          await withOrg(s.db, orgId, (tx) => giveUp(tx, conversation.id));
          return 'gone';
        case 'invalid_request':
          await mark(next.id, 'failed');
          continue;
        default:
          if (error.retryAfterMs === undefined) throw error;
          await withOrg(s.db, orgId, (tx) =>
            queueAppChat(s, tx, conversation.id, new Date(s.now().getTime() + (error.retryAfterMs ?? 0))),
          );
          return 'later';
      }
    }
    await mark(next.id, 'sent');
    if (channel.failed_at !== null) {
      await withOrg(s.db, orgId, (tx) => noteChannel(tx, channel.id, null));
      channel.failed_at = null;
    }
  }
}

/** Sets the delivery of messages, and emits `chat.chat_message.updated.v1` for each one that changed. */
async function markDelivery(
  tx: OrgTransaction,
  db: ChatTrx,
  ids: readonly string[],
  delivery: ChatDelivery,
): Promise<void> {
  if (ids.length === 0) return;
  const changed = await db
    .updateTable('chat.messages')
    .set({ delivery })
    .where('id', 'in', ids)
    .where('delivery', 'is distinct from', delivery)
    .returning('id')
    .execute();
  await emitMessages(
    tx,
    db,
    CHAT_EVENTS.messageUpdated,
    changed.map((row) => row.id),
  );
}

/** Nothing that waits will arrive, and no automated answer is owed for what was written so far. */
function giveUp(tx: OrgTransaction, conversationId: string): Promise<void> {
  return scoped(tx, async (db) => {
    const waiting = await db
      .selectFrom('chat.messages')
      .select('id')
      .where('conversation_id', '=', conversationId)
      .where('delivery', '=', 'waiting')
      .execute();
    await markDelivery(
      tx,
      db,
      waiting.map((row) => row.id),
      'failed',
    );
    await db
      .updateTable('chat.conversations')
      .set((eb) => ({ answered_seq: eb.ref('message_count') }))
      .where('id', '=', conversationId)
      .execute();
  });
}
