// The totals of `GET /v1/dashboard` (design 10.4 "Dashboard"; NF-21; QUESTIONS.md Q35). It reads tables of
// W1-APPT, W1-KNOW, W2-TASK and W2-CHAT, only to count their rows, in the organization's own transaction,
// so row-level security keeps every figure to one organization.

import {
  type LocalDate,
  type OrgTransaction,
  type RouteGroup,
  referenceOpenSpans,
  type Weekday,
  WeekdaySchema,
} from '@devresponse/voice-contracts';
import { orgDb } from '@devresponse/voice-db';
import { type RawBuilder, sql } from 'kysely';
import { z } from 'zod';
import { orgTimeZone } from './usage-audit.ts';

const LISTED = 5;
const LATEST = 3;

export interface DashboardOptions {
  days: number;
  now: Date;
  /** Whether the token may read every one of these groups. */
  may: (...groups: RouteGroup[]) => boolean;
}

interface Period {
  days: number;
  zone: string;
  from: Date;
  to: Date;
  previousFrom: Date;
  previousTo: Date;
  firstDay: LocalDate;
  lastDay: LocalDate;
}

type Rows = <T>(query: RawBuilder<T>) => Promise<T[]>;
type Numbers<K extends string> = Record<K, number>;

/** The last `days` days in the organization's zone up to `now`, and as long a span the same days earlier. */
async function periodOf(rows: Rows, zone: string, now: Date, days: number): Promise<Period> {
  const [row] = await rows(sql<{
    start: Date;
    previous_from: Date;
    previous_to: Date;
    first_day: LocalDate;
    last_day: LocalDate;
  }>`
    WITH t AS (SELECT ${now}::timestamptz AT TIME ZONE ${zone} AS wall),
    d AS (SELECT wall, date_trunc('day', wall) - make_interval(days => ${days - 1}) AS first FROM t)
    SELECT first AT TIME ZONE ${zone} AS start,
      (first - make_interval(days => ${days})) AT TIME ZONE ${zone} AS previous_from,
      (wall - make_interval(days => ${days})) AT TIME ZONE ${zone} AS previous_to,
      to_char(first, 'YYYY-MM-DD') AS first_day,
      to_char(wall, 'YYYY-MM-DD') AS last_day
    FROM d`);
  if (row === undefined) throw new Error('the period query answered no row');
  return {
    days,
    zone,
    from: row.start,
    to: now,
    previousFrom: row.previous_from,
    previousTo: row.previous_to,
    firstDay: row.first_day,
    lastDay: row.last_day,
  };
}

const within = (column: RawBuilder<unknown>, p: Period) =>
  sql<boolean>`(${column} >= ${p.from} AND ${column} <= ${p.to})`;
const before = (column: RawBuilder<unknown>, p: Period) =>
  sql<boolean>`(${column} >= ${p.previousFrom} AND ${column} <= ${p.previousTo})`;
const count = (condition: RawBuilder<boolean>) => sql<number>`count(*) FILTER (WHERE ${condition})::int`;

/** Incoming calls that were answered: the ones every figure about calls counts. */
const ANSWERED = sql<boolean>`(c.direction = 'inbound' AND c.answered_at IS NOT NULL)`;

/** A chat counts once its visitor wrote; opening one in a messaging app only gets a greeting (modules/chat/service). */
const VISITOR_WROTE = sql<boolean>`EXISTS (SELECT 1 FROM chat_messages v
  WHERE v.org_id = c.org_id AND v.conversation_id = c.id AND v.sender = 'visitor')`;

/** The period's chats. A chat's last message is never before it began, which lets the index narrow them. */
const chatsOf = (p: Period) => sql`(SELECT * FROM chat_conversations c
  WHERE c.last_message_at >= ${p.from} AND ${within(sql`c.created_at`, p)} AND ${VISITOR_WROTE})`;

const HoursPayload = z.object({
  weekly: z.array(z.object({ day: WeekdaySchema, opens: z.string(), closes: z.string() })),
});
const ClosurePayload = z.object({ startDate: z.string(), endDate: z.string() });

/** When the organization was open in the period, by the contracts' one reading; null with no hours set. */
async function openSpans(rows: Rows, p: Period) {
  const facts = await rows(sql<{ kind: string; payload: unknown }>`
    SELECT kind, payload FROM org_facts WHERE kind IN ('hours', 'closure')`);
  const weekly = facts.flatMap((fact) =>
    fact.kind === 'hours' ? (HoursPayload.safeParse(fact.payload).data?.weekly ?? []) : [],
  );
  if (weekly.length === 0) return null;
  const closures = facts.flatMap((fact) => {
    const parsed = fact.kind === 'closure' ? ClosurePayload.safeParse(fact.payload) : undefined;
    return parsed?.success ? [{ ...parsed.data, note: null }] : [];
  });
  return referenceOpenSpans({ timeZone: p.zone, weekly, closures }, p.from.getTime(), p.to.getTime() + 1);
}

async function callTotals(rows: Rows, p: Period) {
  const spans = await openSpans(rows, p);
  const starts = (spans ?? []).map(([start]) => new Date(start).toISOString());
  const ends = (spans ?? []).map(([, end]) => new Date(end).toISOString());
  const [calls] = await rows(sql<
    Numbers<
      | 'answered'
      | 'seconds'
      | 'finished'
      | 'transferred'
      | 'silence'
      | 'call_limit'
      | 'going'
      | 'outside'
      | 'hidden'
      | 'repeat'
    >
  >`
    SELECT count(*)::int AS answered,
      coalesce(sum(billed_seconds), 0)::int AS seconds,
      ${count(sql`outcome = 'completed'`)} AS finished,
      ${count(sql`outcome = 'transferred'`)} AS transferred,
      ${count(sql`outcome = 'silence'`)} AS silence,
      ${count(sql`outcome = 'call_limit'`)} AS call_limit,
      ${count(sql`outcome IS NULL AND ended_at IS NULL`)} AS going,
      ${count(sql`NOT EXISTS (SELECT 1 FROM unnest(${starts}::timestamptz[], ${ends}::timestamptz[]) AS s(opens, closes)
        WHERE started_at >= s.opens AND started_at < s.closes)`)} AS outside,
      ${count(sql`from_number IS NULL`)} AS hidden,
      ${count(sql`from_number IS NOT NULL AND same_number > 1`)} AS repeat
    FROM (SELECT c.*, count(*) OVER (PARTITION BY c.from_number) AS same_number
      FROM calls c WHERE ${ANSWERED} AND ${within(sql`c.started_at`, p)}) c`);
  const [other] = await rows(sql<Numbers<'previous' | 'voicemails'>>`
    SELECT (SELECT count(*)::int FROM calls c WHERE ${ANSWERED} AND ${before(sql`c.started_at`, p)}) AS previous,
      (SELECT count(*)::int FROM messages WHERE source = 'voicemail' AND ${within(sql`created_at`, p)}) AS voicemails`);
  if (calls === undefined || other === undefined) throw new Error('the call totals answered no row');
  const { answered, finished, transferred, silence, call_limit, going, hidden, repeat } = calls;
  return {
    answered,
    previous_answered: other.previous,
    seconds: calls.seconds,
    outside_hours: spans === null ? null : calls.outside,
    voicemails: other.voicemails,
    endings: {
      finished,
      transferred,
      silence,
      call_limit,
      in_progress: going,
      other: answered - finished - transferred - silence - call_limit - going,
    },
    callers: { once: answered - hidden - repeat, repeat, hidden },
  };
}

async function placedCallTotals(rows: Rows, p: Period) {
  const [row] = await rows(sql<Numbers<'reached' | 'voicemail' | 'no_answer' | 'not_connected' | 'scheduled'>>`
    SELECT ${count(sql`t.recent AND outcome IN ('completed', 'opted_out')`)} AS reached,
      ${count(sql`t.recent AND outcome = 'voicemail'`)} AS voicemail,
      ${count(sql`t.recent AND outcome = 'no_answer'`)} AS no_answer,
      ${count(sql`t.recent AND outcome IN ('busy', 'failed')`)} AS not_connected,
      ${count(sql`status = 'scheduled'`)} AS scheduled
    FROM (SELECT status, outcome, coalesce(${within(sql`last_attempt_at`, p)}, false) AS recent FROM call_tasks) t`);
  if (row === undefined) throw new Error('the call task totals answered no row');
  return row;
}

async function chatTotals(rows: Rows, p: Period) {
  const [chats] = await rows(sql<
    Numbers<'total' | 'web' | 'left_contact' | 'staff_joined' | 'unanswered'> & { previous: number; waiting: number }
  >`
    SELECT count(*)::int AS total,
      ${count(sql`c.channel = 'web'`)} AS web,
      ${count(sql`c.visitor_name IS NOT NULL OR c.visitor_phone IS NOT NULL OR c.visitor_email IS NOT NULL`)} AS left_contact,
      ${count(sql`EXISTS (SELECT 1 FROM chat_messages m
        WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND m.sender = 'staff')`)} AS staff_joined,
      ${count(sql`EXISTS (SELECT 1 FROM chat_messages m
        WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND m.answered_by = 'none')`)} AS unanswered,
      (SELECT count(*)::int FROM chat_conversations c
        WHERE c.last_message_at >= ${p.previousFrom} AND ${before(sql`c.created_at`, p)} AND ${VISITOR_WROTE}) AS previous,
      (SELECT count(*)::int FROM chat_conversations c WHERE c.waiting_since IS NOT NULL AND ${VISITOR_WROTE}) AS waiting
    FROM ${chatsOf(p)} c`);
  const [replies] = await rows(sql<Numbers<'instant' | 'ai' | 'none' | 'staff' | 'helpful' | 'unhelpful'>>`
    SELECT ${count(sql`m.answered_by = 'instant'`)} AS instant,
      ${count(sql`m.answered_by = 'ai'`)} AS ai,
      ${count(sql`m.answered_by = 'none'`)} AS none,
      ${count(sql`m.sender = 'staff'`)} AS staff,
      ${count(sql`m.helpful`)} AS helpful,
      ${count(sql`NOT m.helpful`)} AS unhelpful
    FROM ${chatsOf(p)} c JOIN chat_messages m ON m.org_id = c.org_id AND m.conversation_id = c.id`);
  if (chats === undefined || replies === undefined) throw new Error('the chat totals answered no row');
  const pages = await rows(sql<{ url: string; chats: number }>`
    SELECT split_part(split_part(page_url, '#', 1), '?', 1) AS url, count(*)::int AS chats
    FROM ${chatsOf(p)} c WHERE channel = 'web' AND page_url IS NOT NULL
    GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${LISTED}`);
  const channels = await rows(sql<{ channel: 'web' | 'telegram'; chats: number }>`
    SELECT channel, count(*)::int AS chats FROM ${chatsOf(p)} c GROUP BY 1 ORDER BY 2 DESC, 1`);
  const languages = await rows(sql<{ language: 'en' | 'fr'; chats: number }>`
    SELECT language, count(*)::int AS chats FROM ${chatsOf(p)} c GROUP BY 1 ORDER BY 2 DESC, 1`);
  const latest = await rows(sql<{
    id: string;
    channel: 'web' | 'telegram';
    created_at: Date;
    first_message: string;
  }>`
    SELECT c.id, c.channel, c.created_at, (SELECT left(v.text, 200) FROM chat_messages v
      WHERE v.org_id = c.org_id AND v.conversation_id = c.id AND v.sender = 'visitor' ORDER BY v.seq LIMIT 1) AS first_message
    FROM ${chatsOf(p)} c WHERE EXISTS (SELECT 1 FROM chat_messages m
      WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND m.answered_by = 'none')
    ORDER BY c.created_at DESC, c.id DESC LIMIT ${LATEST}`);
  const { helpful, unhelpful, instant, ai, staff, none } = replies;
  return {
    total: chats.total,
    previous_total: chats.previous,
    waiting_now: chats.waiting,
    staff_joined: chats.staff_joined,
    left_contact: chats.left_contact,
    helpful,
    unhelpful,
    replies: { instant, ai, staff, none },
    pages,
    pages_other: chats.web - pages.reduce((sum, page) => sum + page.chats, 0),
    channels,
    languages,
    unanswered: chats.unanswered,
    latest_unanswered: latest.map(({ created_at, ...chat }) => ({ ...chat, started_at: created_at.toISOString() })),
  };
}

/** When each counted call and chat began, on the organization's clock. */
const conversations = (p: Period) => sql`(
  SELECT c.started_at AT TIME ZONE ${p.zone} AS wall, true AS call
    FROM calls c WHERE ${ANSWERED} AND ${within(sql`c.started_at`, p)}
  UNION ALL SELECT c.created_at AT TIME ZONE ${p.zone}, false FROM ${chatsOf(p)} c)`;

async function perDay(rows: Rows, p: Period) {
  return rows(sql<{ date: LocalDate; calls: number; chats: number }>`
    SELECT to_char(d, 'YYYY-MM-DD') AS date, ${count(sql`call`)} AS calls, ${count(sql`NOT call`)} AS chats
    FROM generate_series(${p.firstDay}::timestamp, ${p.lastDay}::timestamp, interval '1 day') AS d
    LEFT JOIN ${conversations(p)} AS a ON date_trunc('day', a.wall) = d
    GROUP BY d ORDER BY d`);
}

async function busiestTimes(rows: Rows, p: Period) {
  const found = await rows(sql<{ day: number } & Numbers<'morning' | 'afternoon' | 'evening' | 'night'>>`
    SELECT day, ${count(sql`hour >= 6 AND hour < 12`)} AS morning, ${count(sql`hour >= 12 AND hour < 17`)} AS afternoon,
      ${count(sql`hour >= 17 AND hour < 22`)} AS evening, ${count(sql`hour >= 22 OR hour < 6`)} AS night
    FROM (SELECT extract(isodow FROM wall)::int AS day, extract(hour FROM wall) AS hour FROM ${conversations(p)} AS a) AS a
    GROUP BY day`);
  return WeekdaySchema.options.map((weekday: Weekday, at) => {
    const row = found.find(({ day }) => day === at + 1);
    return {
      weekday,
      morning: row?.morning ?? 0,
      afternoon: row?.afternoon ?? 0,
      evening: row?.evening ?? 0,
      night: row?.night ?? 0,
    };
  });
}

async function appointmentTotals(rows: Rows, p: Period) {
  const [row] = await rows(sql<
    Numbers<'total' | 'previous' | 'confirmed' | 'booked' | 'requested' | 'cancelled' | 'to_approve'>
  >`
    SELECT ${count(sql`a.recent`)} AS total, ${count(before(sql`created_at`, p))} AS previous,
      ${count(sql`a.recent AND status = 'confirmed'`)} AS confirmed,
      ${count(sql`a.recent AND status = 'booked'`)} AS booked,
      ${count(sql`a.recent AND status = 'requested'`)} AS requested,
      ${count(sql`a.recent AND status = 'cancelled'`)} AS cancelled,
      ${count(sql`status = 'requested' AND starts_at > ${p.to}`)} AS to_approve
    FROM (SELECT *, ${within(sql`created_at`, p)} AS recent FROM appointments) a`);
  if (row === undefined) throw new Error('the appointment totals answered no row');
  const services = await rows(sql<{ service_id: string; name: string | null; appointments: number }>`
    SELECT a.service_id, max(f.payload ->> 'name') AS name, count(*)::int AS appointments
    FROM appointments a LEFT JOIN org_facts f ON f.org_id = a.org_id AND f.id = a.service_id
    WHERE ${within(sql`a.created_at`, p)} GROUP BY 1 ORDER BY 3 DESC, 2, 1 LIMIT ${LISTED}`);
  const { total, previous, confirmed, booked, requested, cancelled } = row;
  return {
    total,
    previous_total: previous,
    statuses: { confirmed, booked, requested, cancelled },
    services,
    services_other: total - services.reduce((sum, service) => sum + service.appointments, 0),
    to_approve_now: row.to_approve,
  };
}

async function messageTotals(rows: Rows, p: Period) {
  const wanted = sql<boolean>`callback <> 'not_requested'`;
  const [row] = await rows(sql<
    Numbers<
      | 'total'
      | 'previous_total'
      | 'by_chat'
      | 'handled'
      | 'urgent'
      | 'callbacks'
      | 'new_total'
      | 'new_urgent'
      | 'new_callbacks'
    >
  >`
    SELECT ${count(sql`m.recent`)} AS total, ${count(before(sql`created_at`, p))} AS previous_total,
      ${count(sql`m.recent AND source = 'chat'`)} AS by_chat,
      ${count(sql`m.recent AND handled_at IS NOT NULL`)} AS handled,
      ${count(sql`m.recent AND urgent`)} AS urgent,
      ${count(sql`m.recent AND ${wanted}`)} AS callbacks,
      ${count(sql`handled_at IS NULL`)} AS new_total,
      ${count(sql`handled_at IS NULL AND urgent`)} AS new_urgent,
      ${count(sql`handled_at IS NULL AND ${wanted}`)} AS new_callbacks
    FROM (SELECT *, ${within(sql`created_at`, p)} AS recent FROM messages) m`);
  if (row === undefined) throw new Error('the message totals answered no row');
  const { new_total, new_urgent, new_callbacks, ...period } = row;
  return {
    ...period,
    by_phone: row.total - row.by_chat,
    new_now: { total: new_total, urgent: new_urgent, callbacks: new_callbacks },
  };
}

async function contactTotals(rows: Rows, p: Period) {
  const [row] = await rows(sql<Numbers<'total' | 'added'>>`
    SELECT count(*)::int AS total, ${count(within(sql`created_at`, p))} AS added FROM contacts`);
  return row ?? { total: 0, added: 0 };
}

/** Every agent the organization has, and any other that worked in the period (one deleted since, or none). */
async function agentTotals(rows: Rows, p: Period) {
  return rows(sql<
    { agent_id: string | null; name: string | null } & Numbers<
      'calls' | 'chats' | 'seconds' | 'messages' | 'handed_over'
    >
  >`
    WITH work AS (
      SELECT c.agent_id, 1 AS calls, 0 AS chats, c.billed_seconds AS seconds, 0 AS messages,
          (c.outcome IS NOT DISTINCT FROM 'transferred')::int AS handed_over
        FROM calls c WHERE ${ANSWERED} AND ${within(sql`c.started_at`, p)}
      UNION ALL SELECT w.agent_id, 0, 1, 0, 0, EXISTS (SELECT 1 FROM chat_messages m
          WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND m.sender = 'staff')::int
        FROM ${chatsOf(p)} c JOIN chat_widgets w ON w.org_id = c.org_id AND w.id = c.widget_id
      UNION ALL SELECT coalesce(c.agent_id, w.agent_id), 0, 0, 0, 1, 0
        FROM messages m
        LEFT JOIN calls c ON c.org_id = m.org_id AND c.id = m.call_id
        LEFT JOIN chat_conversations v ON v.org_id = m.org_id AND v.id = m.chat_conversation_id
        LEFT JOIN chat_widgets w ON w.org_id = v.org_id AND w.id = v.widget_id
        WHERE m.source <> 'voicemail' AND (c.id IS NOT NULL OR v.id IS NOT NULL) AND ${within(sql`m.created_at`, p)}
      UNION ALL SELECT id, 0, 0, 0, 0, 0 FROM agents WHERE deleted_at IS NULL)
    SELECT work.agent_id, max(a.name) AS name, sum(calls)::int AS calls, sum(chats)::int AS chats,
      sum(seconds)::int AS seconds, sum(messages)::int AS messages, sum(handed_over)::int AS handed_over
    FROM work LEFT JOIN agents a ON a.id = work.agent_id
    GROUP BY work.agent_id
    ORDER BY sum(calls) + sum(chats) DESC, max(a.name), work.agent_id`);
}

async function setupNow(rows: Rows) {
  const [row] = await rows(sql<
    Numbers<
      'numbers' | 'numbers_without_agent' | 'chat_widgets' | 'chat_widgets_on' | 'chat_websites' | 'faqs' | 'services'
    >
  >`
    SELECT (SELECT count(*)::int FROM phone_numbers) AS numbers,
      (SELECT count(*)::int FROM phone_numbers WHERE agent_id IS NULL) AS numbers_without_agent,
      (SELECT count(*)::int FROM chat_widgets WHERE deleted_at IS NULL) AS chat_widgets,
      (SELECT count(*)::int FROM chat_widgets WHERE deleted_at IS NULL AND enabled) AS chat_widgets_on,
      (SELECT count(DISTINCT site)::int FROM chat_widgets, unnest(websites) AS site
        WHERE deleted_at IS NULL AND enabled) AS chat_websites,
      (SELECT count(*)::int FROM org_facts WHERE kind = 'faq') AS faqs,
      (SELECT count(*)::int FROM org_facts WHERE kind = 'service') AS services`);
  if (row === undefined) throw new Error('the setup query answered no row');
  const channels = await rows(sql<{ id: string; kind: 'telegram'; name: string; failing: boolean }>`
    SELECT id, kind, name, failed_at IS NOT NULL AS failing FROM chat_channels ORDER BY created_at, id`);
  return { ...row, chat_channels: channels };
}

async function documentsNow(rows: Rows) {
  const [row] = await rows(sql<Numbers<'ready' | 'failed'>>`
    SELECT ${count(sql`status = 'ready'`)} AS ready, ${count(sql`status = 'failed'`)} AS failed FROM kb_docs`);
  const latest = await rows(sql<{ id: string; title: string | null }>`
    SELECT id, title FROM kb_docs WHERE status = 'failed' ORDER BY updated_at DESC, id LIMIT ${LATEST}`);
  return { ready: row?.ready ?? 0, failed: row?.failed ?? 0, latest_failed: latest };
}

/** Everything the dashboard shows, each section null when `may` refuses the lists it counts. */
export async function dashboardTotals(tx: OrgTransaction, options: DashboardOptions) {
  const { may } = options;
  const db = orgDb(tx);
  const rows: Rows = async (query) => (await query.execute(db)).rows;
  const p = await periodOf(rows, await orgTimeZone(tx), options.now, options.days);
  const conversationsToo = may('calls', 'chat.conversations');
  return {
    period: {
      days: p.days,
      time_zone: p.zone,
      first_day: p.firstDay,
      last_day: p.lastDay,
      from: p.from.toISOString(),
      to: p.to.toISOString(),
      previous_from: p.previousFrom.toISOString(),
      previous_to: p.previousTo.toISOString(),
    },
    calls: may('calls', 'messages') ? await callTotals(rows, p) : null,
    placed_calls: may('call_tasks') ? await placedCallTotals(rows, p) : null,
    chats: may('chat.conversations') ? await chatTotals(rows, p) : null,
    days: conversationsToo ? await perDay(rows, p) : null,
    busiest: conversationsToo ? await busiestTimes(rows, p) : null,
    appointments: may('appointments') ? await appointmentTotals(rows, p) : null,
    messages: may('messages') ? await messageTotals(rows, p) : null,
    contacts: may('contacts') ? await contactTotals(rows, p) : null,
    agents: conversationsToo && may('agents', 'messages') ? await agentTotals(rows, p) : null,
    setup: may('numbers', 'chat.widgets', 'chat.channels', 'facts') ? await setupNow(rows) : null,
    documents: may('knowledge') ? await documentsNow(rows) : null,
  };
}
