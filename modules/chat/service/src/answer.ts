// Answers one message (design 21.1, 21.3) as a stream of AG-UI events. No database transaction is open
// while an answer streams: the facts are read in one short transaction before it, and the answer is
// stored in another after it.
//
// On a widget with AI answers: the reply is counted and its credit held, the model asked, and its words
// passed on as they come. Whatever stops that before the first word (no credits, a limit, the model)
// leads to an instant answer instead. After the first word there is no going back: what the visitor saw
// is stored, and the run ends in an error. The credit is charged with the answer stored; an answer that
// broke off costs nothing.

import { domain, type Services } from '@devresponse/voice-api-kit';
import {
  CHAT_ANSWER_EVENT,
  type ChatModelAnswer,
  type ChatModelUsage,
  type ChatStreamEvent,
  type FoundPassage,
  isVendorError,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { withOrg } from '@devresponse/voice-db';
import {
  countInstantAnswer,
  countReply,
  giveBackReply,
  holdReply,
  type Reservation,
  releaseReply,
  reserveReply,
} from './allowance.ts';
import { finishAnswer, type MessageRow, type Session, type StoredAnswer } from './conversations.ts';
import { type Answer, courtesy, type Facts, instantAnswer, sourcesOf } from './instant.ts';
import { MAX_OUTPUT_TOKENS, PASSAGE_TOKENS, systemPrompt, turnsOf } from './prompt.ts';
import { scoped } from './scope.ts';
import { wantedRequest } from './team.ts';
import { WORDS } from './texts.ts';
import { meaningfulWords } from './words.ts';

/** How long the model's first word and its whole answer may take. */
export const FIRST_TEXT_TIMEOUT_MS = 10_000;
export const ANSWER_TIMEOUT_MS = 60_000;
/** The search takes a question of at most this many characters (contracts `SearchKnowledgeInputSchema`). */
const QUERY_MAX_CHARS = 500;

export interface Question {
  runId: string;
  text: string;
  /** The messages before it, oldest first. */
  history: ReadonlyArray<Pick<MessageRow, 'sender' | 'text'>>;
}

/** A follow-up such as "and on Sunday?" is searched for with the question before it. */
function searchQuery(question: Question): string {
  const before = question.history.filter((message) => message.sender === 'visitor').at(-1);
  const short = before !== undefined && meaningfulWords(question.text).length < 3;
  return (short ? `${question.text}\n${before.text}` : question.text).slice(0, QUERY_MAX_CHARS);
}

async function gather(s: Services, session: Session, query: string, keywordOnly: boolean) {
  const knowledge = domain(s, 'knowledge');
  return withOrg(s.db, session.orgId, async (tx) => {
    const ctx = { orgId: session.orgId };
    const hours = await knowledge.getOrgHours(tx, ctx, {});
    const { services } = await knowledge.getServices(tx, ctx, {});
    const agent = session.widget.agent_id === null ? undefined : await workingAgent(s, tx, session.widget.agent_id);
    // Last: a search that fails answers from the hours and services alone.
    let passages: FoundPassage[] = [];
    try {
      passages = await knowledge.findPassages(tx, { query, keywordOnly, maxTokens: PASSAGE_TOKENS });
    } catch (error) {
      s.logger.warn('chat: the knowledge search failed', { org_id: session.orgId, error });
    }
    const facts: Facts = { hours, services, passages };
    return { facts, agent: agent && { name: agent.name, extraInstructions: agent.extra_instructions } };
  });
}

/**
 * The widget's agent, or the organization's first one when the tier has room for fewer agents than there
 * are (docs/design/billing-design.md, section 3): the oldest keep working, as on calls.
 */
async function workingAgent(s: Services, tx: OrgTransaction, assignedId: string) {
  const limit = await domain(s, 'limits').limitOf(tx, 'agents');
  const agents = await scoped(tx, (trx) => {
    const live = trx
      .selectFrom('core.agents')
      .select(['id', 'name', 'extra_instructions'])
      .where('deleted_at', 'is', null);
    if (limit === null) return live.where('id', '=', assignedId).execute();
    return live.orderBy('created_at').orderBy('id').limit(limit).execute();
  });
  const assigned = agents.find((agent) => agent.id === assignedId);
  if (assigned !== undefined || agents.length === 0) return assigned;
  // Deleted: the widget has no agent, as before. Paused: the first one answers.
  const paused = await scoped(tx, (trx) =>
    trx
      .selectFrom('core.agents')
      .select('id')
      .where('id', '=', assignedId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst(),
  );
  return paused === undefined ? undefined : agents[0];
}

/** Counts a reply, holds its credit and asks the model; null when the answer has to be instant. */
async function openModel(
  s: Services,
  session: Session,
  question: Question,
  messageId: string,
  signal: AbortSignal,
): Promise<{ answer: ChatModelAnswer; vendor: string; reservation: Reservation; facts: Facts } | null> {
  const reservation = await reserveReply(s.db, session.orgId, s.now());
  if (reservation === null) return null;
  let held = false;
  try {
    held = await holdReply(s, session.orgId, messageId);
    if (!held) {
      await giveBackReply(s.db, reservation);
      return null;
    }
    const { facts, agent } = await gather(s, session, searchQuery(question), false);
    const { vendor, answer } = await domain(s, 'failover').withFailover(
      'llm.chat',
      async (model) => {
        const answer = await model.open({
          purpose: 'chat.answer',
          system: systemPrompt({
            orgName: session.orgName,
            agent: agent ?? null,
            facts,
            inApp: session.conversation.channel !== 'web',
          }),
          turns: turnsOf(question.history, question.text),
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          firstTextTimeoutMs: FIRST_TEXT_TIMEOUT_MS,
          timeoutMs: ANSWER_TIMEOUT_MS,
          signal,
        });
        return { vendor: model.id, answer };
      },
      { orgId: session.orgId },
    );
    return { answer, vendor, reservation, facts };
  } catch (error) {
    await giveBackReply(s.db, reservation);
    if (held) await releaseReply(s, session.orgId, messageId);
    s.logger.warn('chat: no AI answer, so an instant one', {
      org_id: session.orgId,
      kind: isVendorError(error) ? error.kind : 'internal',
      error,
    });
    return null;
  }
}

/** A run without an answer: the team answers this conversation, and writes when it can. */
export async function* noAnswer(session: Session, runId: string): AsyncGenerator<ChatStreamEvent, void, undefined> {
  const run = { threadId: session.conversation.id, runId };
  yield { type: 'RUN_STARTED', ...run };
  yield { type: 'RUN_FINISHED', ...run };
}

/**
 * The answer as events. `signal` ends when the visitor has gone: what was written by then is stored.
 * Never throws: every failure is a `RUN_ERROR`.
 */
export async function* answerEvents(
  s: Services,
  session: Session,
  question: Question,
  signal: AbortSignal,
): AsyncGenerator<ChatStreamEvent, void, undefined> {
  const { conversation, orgId } = session;
  const run = { threadId: conversation.id, runId: question.runId };
  const words = WORDS[conversation.language];
  const messageId = newId('chatMessage');
  let stored = false;
  // `by` is who made an AI answer, and whether it broke off.
  const store = async (
    answer: Omit<StoredAnswer, 'id'> | null,
    by?: { vendor: string; brokeOff: boolean },
  ): Promise<void> => {
    if (stored) return;
    stored = true;
    await withOrg(s.db, orgId, async (tx) => {
      await finishAnswer(tx, session, answer && { id: messageId, ...answer }, s.now());
      if (answer?.ai != null && by !== undefined) {
        await countReply(s, tx, messageId, { ...by, paidBy: answer.ai.paidBy });
      }
      if (answer?.answeredBy === 'instant') await countInstantAnswer(s, tx, messageId);
    });
  };

  try {
    yield { type: 'RUN_STARTED', ...run };
    // The forms are the website's; in a messaging app the team is told at once (app-chats.ts).
    const wanted = conversation.channel === 'web' ? wantedRequest(question.text) : null;
    let instant: Answer | null = courtesy(question.text, conversation.language);
    // Only the team can answer this, so no model is asked.
    if (wanted === 'message') instant = { text: words.offerMessage, answeredBy: 'instant', sources: [] };
    if (instant === null && session.widget.answer_level === 'ai') {
      const opened = await openModel(s, session, question, messageId, signal);
      if (opened !== null) {
        let text = '';
        let usage: ChatModelUsage | null = null;
        const ai = { model: opened.answer.model, paidBy: opened.answer.paidBy };
        let failed = false;
        const partial = async () => {
          const said = text.trim() !== '';
          const sources = sourcesOf(text, opened.facts.passages);
          await store(said ? { text, answeredBy: 'ai', sources, ai: { ...ai, usage } } : null, {
            vendor: opened.vendor,
            brokeOff: failed,
          });
          if (!said) await releaseReply(s, orgId, messageId);
        };
        try {
          for await (const event of opened.answer.events) {
            if (event.type === 'end') {
              usage = event.usage;
            } else {
              if (text === '') yield { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' };
              text += event.text;
              yield { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: event.text };
            }
          }
        } catch (error) {
          failed = true;
          s.logger.warn('chat: an AI answer broke off', {
            org_id: orgId,
            kind: isVendorError(error) ? error.kind : 'internal',
            error,
          });
        } finally {
          // Also when the visitor left and the stream was closed at a `yield`.
          if (signal.aborted) await partial();
        }
        if (signal.aborted) return;
        if (text.trim() !== '') {
          const sources = sourcesOf(text, opened.facts.passages);
          await partial();
          if (failed) {
            yield { type: 'RUN_ERROR', message: words.failed, code: 'answer_interrupted' };
            return;
          }
          yield { type: 'CUSTOM', name: CHAT_ANSWER_EVENT, value: { answeredBy: 'ai', sources, offer: wanted } };
          yield { type: 'TEXT_MESSAGE_END', messageId };
          yield { type: 'RUN_FINISHED', ...run };
          return;
        }
        // It ended without a word: refused, or empty. The visitor gets an instant answer.
        await giveBackReply(s.db, opened.reservation);
        await releaseReply(s, orgId, messageId);
      }
    }
    if (instant === null) {
      const { facts } = await gather(s, session, question.text.slice(0, QUERY_MAX_CHARS), true);
      instant = instantAnswer(question.text, conversation.language, facts);
      if (conversation.channel !== 'web') {
        if (instant.answeredBy === 'none') instant = { ...instant, text: words.nothingInApp };
      } else if (wanted === 'appointment' && instant.answeredBy === 'none') {
        instant = { text: words.offerAppointment, answeredBy: 'instant', sources: [] };
      }
    }
    await store({ ...instant, ai: null });
    yield { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' };
    yield { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: instant.text };
    yield {
      type: 'CUSTOM',
      name: CHAT_ANSWER_EVENT,
      value: {
        answeredBy: instant.answeredBy,
        sources: instant.sources,
        offer: wanted ?? (instant.answeredBy === 'none' ? 'message' : null),
      },
    };
    yield { type: 'TEXT_MESSAGE_END', messageId };
    yield { type: 'RUN_FINISHED', ...run };
  } catch (error) {
    s.logger.error('chat: a message could not be answered', { org_id: orgId, error });
    yield { type: 'RUN_ERROR', message: words.failed, code: 'unavailable' };
  } finally {
    // Whatever happened, the conversation takes the next message.
    await store(null).catch((error) => s.logger.error('chat: a conversation stays held', { org_id: orgId, error }));
  }
}
