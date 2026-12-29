// Conversations and their messages (design 21.3 to 21.6): a visitor's, found by the hash of the session
// token, and the organization's own view of them.

import { createHash, randomBytes } from 'node:crypto';
import { ApiProblem } from '@devresponse/voice-api-kit';
import {
  CHAT_LIMITS,
  type ChatAnsweredBy,
  type ChatAnswering,
  type ChatLanguage,
  type ChatModelUsage,
  type ChatPublicMessage,
  type ChatSource,
  DomainError,
  type OrgId,
  type OrgTransaction,
  type PaidBy,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';
import { contactFor } from './contacts.ts';
import {
  CHAT_EVENTS,
  DELETED_COLUMNS,
  emitConversation,
  emitDeleted,
  emitHandoffsDeleted,
  emitMessages,
} from './events.ts';
import { type ChatTrx, scoped } from './scope.ts';
import type { ChatConversationsTable, ChatMessagesTable, WidgetTexts } from './tables.ts';
import type { LiveWidget, WidgetRow } from './widgets.ts';
export type ConversationRow = Selectable<ChatConversationsTable>;
export type MessageRow = Selectable<ChatMessagesTable>;

const DAY_MS = 86_400_000;
/** How long an answer may hold its conversation: longer than any answer takes (answer.ts). */
export const ANSWERING_MS = 90_000;

const hashOf = (token: string) => createHash('sha256').update(token).digest();

/** The page without its query and fragment, which can hold personal data; null for anything but a web page. */
export function pageOf(url: string | undefined): string | null {
  if (url === undefined || !URL.canParse(url)) return null;
  const page = new URL(url);
  if (page.protocol !== 'https:' && page.protocol !== 'http:') return null;
  return `${page.origin}${page.pathname}`.slice(0, 500);
}

export function languageOf(texts: readonly WidgetTexts[], asked: ChatLanguage | undefined): ChatLanguage {
  return texts.find((one) => one.language === asked)?.language ?? texts[0]?.language ?? 'en';
}

export async function startConversation(
  db: Kysely<VoiceDatabase>,
  live: LiveWidget,
  input: { language?: ChatLanguage | undefined; page_url?: string | undefined },
  now: Date,
) {
  const token = `cs_${randomBytes(32).toString('base64url')}`;
  const id = newId('chatConversation');
  const expiresAt = new Date(now.getTime() + CHAT_LIMITS.SESSION_DAYS * DAY_MS);
  await withOrg(db, live.orgId, (tx) =>
    scoped(tx, async (trx) => {
      const visitor = { id, channel: 'web', channel_conversation: null, visitor_phone: null, visitor_email: null };
      await trx
        .insertInto('chat.conversations')
        .values({
          id,
          org_id: live.orgId,
          widget_id: live.widget.id,
          session_hash: hashOf(token),
          session_expires_at: expiresAt,
          language: languageOf(live.widget.texts, input.language),
          page_url: pageOf(input.page_url),
          contact_id: await contactFor(trx, visitor),
          last_message_at: now,
          created_at: now,
        })
        .execute();
      await emitConversation(tx, trx, CHAT_EVENTS.conversationStarted, id);
    }),
  );
  return { session_token: token, conversation_id: id, expires_at: expiresAt.toISOString() };
}

/** A visitor's session, with the widget it belongs to. */
export interface Session {
  orgId: OrgId;
  orgName: string;
  conversation: ConversationRow;
  widget: Pick<WidgetRow, 'id' | 'agent_id' | 'answer_level'>;
}

/**
 * The session of a bearer token, looked up as the platform to find the organization (21.5); null when it
 * is unknown or expired, or the widget can't be shown any more.
 */
export async function findSession(db: Kysely<VoiceDatabase>, token: string, now: Date): Promise<Session | null> {
  if (!/^cs_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return withPlatform(db, async (tx) => {
    const row = await scoped(tx, (trx) =>
      trx
        .selectFrom('chat.conversations as c')
        .innerJoin('chat.widgets as w', (join) =>
          join.onRef('w.org_id', '=', 'c.org_id').onRef('w.id', '=', 'c.widget_id'),
        )
        .innerJoin('core.orgs as orgs', 'orgs.id', 'c.org_id')
        .selectAll('c')
        .select(['orgs.name as org_name', 'w.agent_id', 'w.answer_level'])
        .where('c.session_hash', '=', hashOf(token))
        .where('c.session_expires_at', '>', now)
        .where('w.enabled', '=', true)
        .where('w.deleted_at', 'is', null)
        .where('orgs.kit_status', '=', 'active')
        .where('orgs.operator_suspended_at', 'is', null)
        .executeTakeFirst(),
    );
    if (row === undefined) return null;
    const { org_name, agent_id, answer_level, ...conversation } = row;
    return {
      orgId: conversation.org_id as OrgId,
      orgName: org_name,
      conversation,
      widget: { id: conversation.widget_id, agent_id, answer_level },
    };
  });
}

export interface TakenQuestion {
  history: Array<Pick<MessageRow, 'sender' | 'text'>>;
  answering: ChatAnswering;
  /** Set when this message is the first the team has to answer. */
  waitingSince: Date | null;
}

/** Who answers now: the team until a day after it last wrote (contracts Q276), then the agent again. */
export function answeringNow(row: Pick<ConversationRow, 'answering' | 'staff_at'>, now: Date): ChatAnswering {
  const until = (row.staff_at?.getTime() ?? 0) + CHAT_LIMITS.STAFF_HOURS * 3_600_000;
  return row.answering === 'staff' && now.getTime() < until ? 'staff' : 'agent';
}

/**
 * Stores the visitor's message and, unless the team answers, marks the conversation as being answered,
 * in one transaction under the conversation's lock: one answer at a time, whichever copy serves it, and
 * a message sent twice (the same client ID) is refused rather than answered twice.
 */
export async function takeQuestion(
  tx: OrgTransaction,
  session: Session,
  message: { id: string; text: string },
  now: Date,
): Promise<TakenQuestion> {
  return scoped(tx, (db) => takeQuestionIn(tx, db, session, message, now));
}

async function takeQuestionIn(
  tx: OrgTransaction,
  db: ChatTrx,
  session: Session,
  message: { id: string; text: string },
  now: Date,
): Promise<TakenQuestion> {
  const row = await db
    .selectFrom('chat.conversations')
    .select(['message_count', 'answering_until', 'answering', 'staff_at', 'waiting_since'])
    .where('id', '=', session.conversation.id)
    .forUpdate()
    .executeTakeFirst();
  if (row === undefined) throw new ApiProblem('unauthorized', { detail: 'This chat has ended. Start a new one.' });
  const sent = await db
    .selectFrom('chat.messages')
    .select((eb) => [
      eb.fn.countAll<string>().filterWhere('sender', '=', 'visitor').as('visitor'),
      eb.fn.countAll<string>().filterWhere('client_id', '=', message.id).as('same'),
    ])
    .where('conversation_id', '=', session.conversation.id)
    .executeTakeFirstOrThrow();
  if (Number(sent.same) > 0) throw new ApiProblem('conflict', { detail: 'This message was already sent.' });
  if (row.answering_until !== null && row.answering_until > now) {
    throw new ApiProblem('conflict', { detail: 'The last message is still being answered.' });
  }
  if (Number(sent.visitor) >= CHAT_LIMITS.MESSAGES_PER_CONVERSATION) {
    throw new ApiProblem('rate_limited', { detail: 'This chat is full. Start a new one.' });
  }
  const answering = answeringNow(row, now);
  const waitingSince = answering === 'staff' && row.waiting_since === null ? now : null;
  const history = await db
    .selectFrom('chat.messages')
    .select(['sender', 'text'])
    .where('conversation_id', '=', session.conversation.id)
    .orderBy('seq', 'desc')
    .limit(8)
    .execute();
  const messageId = newId('chatMessage');
  await db
    .insertInto('chat.messages')
    .values({
      id: messageId,
      org_id: session.orgId,
      conversation_id: session.conversation.id,
      seq: row.message_count + 1,
      sender: 'visitor',
      text: message.text,
      client_id: message.id,
      created_at: now,
    })
    .execute();
  await db
    .updateTable('chat.conversations')
    .set({
      message_count: row.message_count + 1,
      last_message_at: now,
      ...(answering === 'agent' ? { answering, answering_until: new Date(now.getTime() + ANSWERING_MS) } : {}),
      ...(waitingSince === null ? {} : { waiting_since: waitingSince }),
    })
    .where('id', '=', session.conversation.id)
    .execute();
  await emitMessages(tx, db, CHAT_EVENTS.messageCreated, [messageId]);
  // Who answers changed back to the agent once the team's time was up, or the team now has a message waiting.
  if (answering !== row.answering || waitingSince !== null) {
    await emitConversation(tx, db, CHAT_EVENTS.conversationUpdated, session.conversation.id);
  }
  return { history: history.reverse(), answering, waitingSince };
}

export interface StoredAnswer {
  id: string;
  text: string;
  answeredBy: ChatAnsweredBy;
  sources: ChatSource[];
  ai: { model: string; paidBy: PaidBy; usage: ChatModelUsage | null } | null;
}

/** Stores the answer, or nothing when there is none, and lets the next message in. */
export async function finishAnswer(
  tx: OrgTransaction,
  session: Session,
  answer: StoredAnswer | null,
  now: Date,
): Promise<void> {
  await scoped(tx, async (db) => {
    const row = await db
      .updateTable('chat.conversations')
      .set({
        answering_until: null,
        ...(answer === null ? {} : { message_count: sql`message_count + 1`, last_message_at: now }),
      })
      .where('id', '=', session.conversation.id)
      .returning('message_count')
      .executeTakeFirst();
    // The organization erased the conversation while it was being answered: there is nothing to add to.
    if (row === undefined || answer === null) return;
    await db
      .insertInto('chat.messages')
      .values({
        id: answer.id,
        org_id: session.orgId,
        conversation_id: session.conversation.id,
        seq: row.message_count,
        sender: 'agent',
        text: answer.text,
        answered_by: answer.answeredBy,
        sources: JSON.stringify(answer.sources),
        model: answer.ai?.model ?? null,
        paid_by: answer.ai?.paidBy ?? null,
        input_tokens: answer.ai?.usage?.inputTokens ?? null,
        cached_input_tokens: answer.ai?.usage?.cachedInputTokens ?? null,
        output_tokens: answer.ai?.usage?.outputTokens ?? null,
        delivery: session.conversation.channel === 'web' ? null : 'waiting',
        created_at: now,
      })
      .execute();
    await emitMessages(tx, db, CHAT_EVENTS.messageCreated, [answer.id]);
  });
}

export function messagesAfter(tx: OrgTransaction, conversationId: string, after: number): Promise<MessageRow[]> {
  return scoped(tx, (trx) =>
    trx
      .selectFrom('chat.messages')
      .selectAll()
      .where('conversation_id', '=', conversationId)
      .where('seq', '>', after)
      .orderBy('seq')
      .execute(),
  );
}

/** What a visitor's client asks for: the messages after `after`, who answers now, and whether they wait. */
export async function publicConversation(tx: OrgTransaction, id: string, after: number, now: Date) {
  const row = await scoped(tx, (trx) =>
    trx
      .selectFrom('chat.conversations')
      .select(['answering', 'staff_at', 'waiting_since'])
      .where('id', '=', id)
      .executeTakeFirst(),
  );
  return {
    items: await publicMessages(tx, id, after),
    answering: row === undefined ? ('agent' as const) : answeringNow(row, now),
    waiting: row !== undefined && row.waiting_since !== null,
  };
}

/** Keeps what a visitor says of an answer of theirs. */
export async function rateAnswer(
  tx: OrgTransaction,
  conversationId: string,
  id: string,
  helpful: boolean | null,
): Promise<void> {
  const rated = await scoped(tx, (trx) =>
    trx
      .updateTable('chat.messages')
      .set({ helpful })
      .where('id', '=', id)
      .where('conversation_id', '=', conversationId)
      .where('sender', '=', 'agent')
      .executeTakeFirst(),
  );
  if (rated.numUpdatedRows === 0n) throw new DomainError('not_found', 'No answer with that ID in this chat.');
}

/** The conversation as its visitor sees it: no model, no tokens. */
export async function publicMessages(tx: OrgTransaction, id: string, after: number): Promise<ChatPublicMessage[]> {
  return (await messagesAfter(tx, id, after)).map((row) => ({
    id: row.id,
    seq: row.seq,
    sender: row.sender,
    text: row.text,
    answered_by: row.answered_by,
    sources: row.sources,
    helpful: row.helpful,
    created_at: row.created_at.toISOString(),
  }));
}

// The organization's view (21.4) --------------------------------------------------------------------

type Listed = ConversationRow & { first_message: string | null };

const listed = (trx: ChatTrx) =>
  trx
    .selectFrom('chat.conversations as c')
    .selectAll('c')
    .select((eb) =>
      eb
        .selectFrom('chat.messages as m')
        .select(sql<string>`left(m.text, 200)`.as('text'))
        .whereRef('m.org_id', '=', 'c.org_id')
        .whereRef('m.conversation_id', '=', 'c.id')
        .where('m.sender', '=', 'visitor')
        .orderBy('m.seq')
        .limit(1)
        .as('first_message'),
    );

export function conversationJson(row: Listed, now: Date) {
  return {
    id: row.id,
    widget_id: row.widget_id,
    channel: row.channel,
    language: row.language,
    page_url: row.page_url,
    message_count: row.message_count,
    first_message: row.first_message,
    answering: answeringNow(row, now),
    waiting_since: row.waiting_since?.toISOString() ?? null,
    visitor_name: row.visitor_name,
    visitor_phone: row.visitor_phone,
    visitor_email: row.visitor_email,
    session_expires_at: row.session_expires_at.toISOString(),
    created_at: row.created_at.toISOString(),
    last_message_at: row.last_message_at.toISOString(),
  };
}

/** Conversations with at least one message, the latest first. */
export async function listConversations(
  tx: OrgTransaction,
  options: {
    limit: number;
    widgetId?: string;
    unanswered?: boolean;
    unhelpful?: boolean;
    waiting?: boolean;
    after?: { at: Date; id: string };
  },
): Promise<{ items: Listed[]; next: { at: Date; id: string } | null }> {
  return scoped(tx, (trx) => listIn(trx, options));
}

async function listIn(
  trx: ChatTrx,
  options: Parameters<typeof listConversations>[1],
): Promise<{ items: Listed[]; next: { at: Date; id: string } | null }> {
  let query = listed(trx)
    // Somebody who only opened the chat in a messaging app got a greeting, and asked nothing.
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('chat.messages as v')
          .select('v.id')
          .whereRef('v.org_id', '=', 'c.org_id')
          .whereRef('v.conversation_id', '=', 'c.id')
          .where('v.sender', '=', 'visitor'),
      ),
    )
    .orderBy('c.last_message_at', 'desc')
    .orderBy('c.id', 'desc')
    .limit(options.limit + 1);
  if (options.widgetId !== undefined) query = query.where('c.widget_id', '=', options.widgetId);
  if (options.waiting) query = query.where('c.waiting_since', 'is not', null);
  if (options.unhelpful) {
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom('chat.messages as u')
          .select('u.id')
          .whereRef('u.org_id', '=', 'c.org_id')
          .whereRef('u.conversation_id', '=', 'c.id')
          .where('u.helpful', '=', false),
      ),
    );
  }
  if (options.unanswered) {
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom('chat.messages as u')
          .select('u.id')
          .whereRef('u.org_id', '=', 'c.org_id')
          .whereRef('u.conversation_id', '=', 'c.id')
          .where('u.answered_by', '=', 'none'),
      ),
    );
  }
  const { after } = options;
  if (after !== undefined) {
    query = query.where((eb) =>
      eb.or([
        eb('c.last_message_at', '<', after.at),
        eb.and([eb('c.last_message_at', '=', after.at), eb('c.id', '<', after.id)]),
      ]),
    );
  }
  const rows = await query.execute();
  const items = rows.slice(0, options.limit);
  const last = items.at(-1);
  return { items, next: rows.length > options.limit && last ? { at: last.last_message_at, id: last.id } : null };
}

const notFound = () => new DomainError('not_found', 'No chat conversation with that ID in this organization.');

export async function getListed(tx: OrgTransaction, id: string): Promise<Listed> {
  const row = await scoped(tx, (trx) => listed(trx).where('c.id', '=', id).executeTakeFirst());
  if (row === undefined) throw notFound();
  return row;
}

export function messageJson(message: MessageRow) {
  return {
    id: message.id,
    seq: message.seq,
    sender: message.sender,
    text: message.text,
    answered_by: message.answered_by,
    sources: message.sources,
    model: message.model,
    author_id: message.author_id,
    helpful: message.helpful,
    delivery: message.delivery,
    created_at: message.created_at.toISOString(),
  };
}

export async function getConversation(tx: OrgTransaction, id: string, now: Date) {
  const row = await getListed(tx, id);
  return { ...conversationJson(row, now), messages: (await messagesAfter(tx, id, 0)).map(messageJson) };
}

/**
 * Erases a conversation for good; its messages go with it, and so does what the visitor left for the
 * team (chat.handoff_requests). Emits `chat.handoff.deleted.v1` for each hand-off, then
 * `chat.conversation.deleted.v1`.
 */
export async function eraseConversation(tx: OrgTransaction, id: string): Promise<void> {
  await scoped(tx, async (trx) => {
    const found = await trx
      .selectFrom('chat.conversations')
      .select('id')
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (found === undefined) throw notFound();
    await emitHandoffsDeleted(tx, trx, [id]);
    const gone = await trx
      .deleteFrom('chat.conversations')
      .where('id', '=', id)
      .returning(DELETED_COLUMNS)
      .executeTakeFirst();
    if (gone === undefined) throw notFound();
    await emitDeleted(tx, [gone]);
  });
}
