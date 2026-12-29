// The team's work on conversations (/v1/inbox/conversations): the list with its filters and saved
// views, one conversation with its items, status, snooze and assignee, notes, read state, labels and
// replies. Everything runs as the inbox module in the organization's transaction (`scoped`), and
// writes only the inbox schema: a reply and a close go out as inbox events for the channel modules.

import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { type Expression, type SqlBool, sql } from 'kysely';
import {
  type ConversationRow,
  emitConversationClosed,
  emitConversationUpdated,
  emitNoteCreated,
  emitReplyRequested,
  type OpenRequest,
} from './events.ts';
import { emailNorm, identityOfKey } from './identity.ts';
import {
  type AuthorKind,
  addOwnItem,
  type Delivery,
  type InboxChannel,
  type ItemKind,
  previewOf,
} from './projection.ts';
import { type InboxTrx, inboxId, scoped } from './scope.ts';

export const STATUSES = ['open', 'snoozed', 'done', 'spam', 'trash'] as const;
export type Status = (typeof STATUSES)[number];
const ACTIVE: readonly string[] = ['open', 'snoozed'];

export type Sort = 'newest' | 'oldest' | 'needs_action';

/** What the list filters by: query parameters, over a saved view's filter. */
export interface ConversationFilter {
  status?: Status[];
  assignee?: string;
  channel?: InboxChannel;
  needs_action?: boolean;
  label_id?: string;
  contact_id?: string;
  unread?: boolean;
  starred?: boolean;
  q?: string;
}

const iso = (at: Date | null): string | null => at?.toISOString() ?? null;

export interface ConversationJson {
  id: string;
  contact_id: string | null;
  identity: string | null;
  person_name: string | null;
  status: Status;
  assignee_id: string | null;
  snoozed_until: string | null;
  subject: string | null;
  preview: string | null;
  channels: InboxChannel[];
  item_count: number;
  first_item_at: string | null;
  last_item_at: string | null;
  last_incoming_at: string | null;
  needs_action: boolean;
  unread: boolean;
  starred: boolean;
  label_ids: string[];
  status_changed_at: string;
  created_at: string;
  updated_at: string;
}

interface ReadState {
  last_read_at: Date;
  starred: boolean;
}

export function conversationJson(
  row: ConversationRow,
  read: ReadState | null,
  labelIds: string[],
  personName: string | null,
): ConversationJson {
  return {
    id: row.id,
    contact_id: row.contact_id,
    identity: row.contact_id === null ? row.identity_key : null,
    person_name: personName,
    status: row.status as Status,
    assignee_id: row.assignee_id,
    snoozed_until: iso(row.snoozed_until),
    subject: row.subject,
    preview: row.preview,
    channels: ([...row.channels] as InboxChannel[]).sort(),
    item_count: row.item_count,
    first_item_at: iso(row.first_item_at),
    last_item_at: iso(row.last_item_at),
    last_incoming_at: iso(row.last_incoming_at),
    needs_action: row.needs_action,
    unread: row.last_incoming_at !== null && (read === null || row.last_incoming_at > read.last_read_at),
    starred: read?.starred ?? false,
    label_ids: labelIds,
    status_changed_at: row.status_changed_at.toISOString(),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * Who each conversation is with: the contact's name, else the name the person gave on the latest item of
 * theirs that has one (an email's From, a chat's form).
 */
async function personNames(trx: InboxTrx, ids: string[]): Promise<Map<string, string | null>> {
  const rows = await trx
    .selectFrom('inbox.conversations as c')
    .leftJoin('core.contacts as k', (join) =>
      join.onRef('k.org_id', '=', 'c.org_id').onRef('k.id', '=', 'c.contact_id'),
    )
    .select([
      'c.id',
      sql<string | null>`coalesce(nullif(btrim(k.display_name), ''), (
        select btrim(i.author_name) from inbox.items i
         where i.org_id = c.org_id and i.conversation_id = c.id
           and i.author_kind = 'contact' and btrim(i.author_name) <> ''
         order by i.occurred_at desc, i.id desc limit 1
      ))`.as('name'),
    ])
    .where('c.id', 'in', ids)
    .execute();
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** One page's names, labels and read state, for the caller. */
async function decorate(trx: InboxTrx, userId: string, rows: ConversationRow[]): Promise<ConversationJson[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const labels = await trx
    .selectFrom('inbox.conversation_labels as cl')
    .innerJoin('inbox.labels as l', (join) =>
      join.onRef('l.org_id', '=', 'cl.org_id').onRef('l.id', '=', 'cl.label_id'),
    )
    .select(['cl.conversation_id', 'cl.label_id'])
    .where('cl.conversation_id', 'in', ids)
    .orderBy('l.position')
    .orderBy('l.name')
    .execute();
  const reads = await trx
    .selectFrom('inbox.read_state')
    .select(['conversation_id', 'last_read_at', 'starred'])
    .where('user_id', '=', userId)
    .where('conversation_id', 'in', ids)
    .execute();
  const names = await personNames(trx, ids);
  const byConversation = new Map<string, string[]>();
  for (const one of labels) {
    const list = byConversation.get(one.conversation_id) ?? [];
    list.push(one.label_id);
    byConversation.set(one.conversation_id, list);
  }
  const readOf = new Map(reads.map((one) => [one.conversation_id, one]));
  return rows.map((row) =>
    conversationJson(row, readOf.get(row.id) ?? null, byConversation.get(row.id) ?? [], names.get(row.id) ?? null),
  );
}

async function findConversation(trx: InboxTrx, id: string, lock = false): Promise<ConversationRow | null> {
  let query = trx.selectFrom('inbox.conversations').selectAll().where('id', '=', id);
  if (lock) query = query.forUpdate();
  return (await query.executeTakeFirst()) ?? null;
}

async function requireConversation(trx: InboxTrx, id: string, lock = false): Promise<ConversationRow> {
  const row = await findConversation(trx, id, lock);
  if (row === null) throw new DomainError('not_found', 'There is no such conversation in this inbox.');
  return row;
}

/** The conversation as the caller sees it. */
export async function getConversationJson(tx: OrgTransaction, userId: string, id: string): Promise<ConversationJson> {
  return scoped(tx, async (trx) => {
    const [json] = await decorate(trx, userId, [await requireConversation(trx, id)]);
    if (json === undefined) throw new Error('unreachable');
    return json;
  });
}

// The list ----------------------------------------------------------------------------------------

/** Where a page ended: the sort key, the ID, and for `needs_action` the flag. */
export interface ListPosition {
  at: string;
  id: string;
  na?: number;
}

export interface ListQuery {
  filter: ConversationFilter;
  sort: Sort;
  limit: number;
  after?: ListPosition;
}

/** The sort key: the latest item's time, else when the conversation was made. */
const SORT_AT = sql<Date>`coalesce(c.last_item_at, c.created_at)`;

export async function listConversations(
  tx: OrgTransaction,
  userId: string,
  query: ListQuery,
): Promise<{ items: ConversationJson[]; next: ListPosition | null }> {
  return scoped(tx, async (trx) => {
    const f = query.filter;
    let select = trx
      .selectFrom('inbox.conversations as c')
      .leftJoin('inbox.read_state as r', (join) =>
        join.onRef('r.org_id', '=', 'c.org_id').onRef('r.conversation_id', '=', 'c.id').on('r.user_id', '=', userId),
      )
      .selectAll('c')
      .select(sql<string>`to_char(${SORT_AT} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position'));
    const statuses = f.status !== undefined && f.status.length > 0 ? f.status : ['open'];
    select = select.where('c.status', 'in', statuses);
    if (f.assignee !== undefined) {
      if (f.assignee === 'none') select = select.where('c.assignee_id', 'is', null);
      else select = select.where('c.assignee_id', '=', f.assignee === 'me' ? userId : f.assignee);
    }
    if (f.channel !== undefined) select = select.where(sql<SqlBool>`c.channels @> array[${f.channel}]::text[]`);
    if (f.needs_action !== undefined) select = select.where('c.needs_action', '=', f.needs_action);
    if (f.contact_id !== undefined) select = select.where('c.contact_id', '=', f.contact_id);
    if (f.label_id !== undefined) {
      const labelId = f.label_id;
      select = select.where((eb) =>
        eb.exists(
          eb
            .selectFrom('inbox.conversation_labels as cl')
            .select('cl.label_id')
            .whereRef('cl.org_id', '=', 'c.org_id')
            .whereRef('cl.conversation_id', '=', 'c.id')
            .where('cl.label_id', '=', labelId),
        ),
      );
    }
    const unread = sql<SqlBool>`(c.last_incoming_at is not null and c.last_incoming_at > coalesce(r.last_read_at, '-infinity'))`;
    if (f.unread === true) select = select.where(unread);
    if (f.unread === false) select = select.where(sql<SqlBool>`not ${unread}`);
    if (f.starred !== undefined) select = select.where(sql<SqlBool>`coalesce(r.starred, false) = ${f.starred}`);
    if (f.q !== undefined) {
      const words = f.q;
      select = select.where(
        sql<SqlBool>`(exists (
          select 1 from inbox.items i
           where i.org_id = c.org_id and i.conversation_id = c.id
             and i.search @@ websearch_to_tsquery('simple', ${words})
        ) or c.subject ilike ${`%${likeEscape(words)}%`})`,
      );
    }
    const after = query.after;
    if (after !== undefined) {
      const at = sql<Date>`${after.at}::timestamptz`;
      let cut: Expression<SqlBool>;
      if (query.sort === 'oldest') cut = sql<SqlBool>`(${SORT_AT}, c.id) > (${at}, ${after.id})`;
      else if (query.sort === 'needs_action')
        cut = sql<SqlBool>`(c.needs_action::int, ${SORT_AT}, c.id) < (${after.na ?? 0}, ${at}, ${after.id})`;
      else cut = sql<SqlBool>`(${SORT_AT}, c.id) < (${at}, ${after.id})`;
      select = select.where(cut);
    }
    if (query.sort === 'oldest') select = select.orderBy(SORT_AT, 'asc').orderBy('c.id', 'asc');
    else {
      if (query.sort === 'needs_action') select = select.orderBy('c.needs_action', 'desc');
      select = select.orderBy(SORT_AT, 'desc').orderBy('c.id', 'desc');
    }
    const rows = await select.limit(query.limit + 1).execute();
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const next =
      rows.length > query.limit && last !== undefined
        ? {
            at: last.position,
            id: last.id,
            ...(query.sort === 'needs_action' ? { na: last.needs_action ? 1 : 0 } : {}),
          }
        : null;
    const plain = page.map(({ position: _position, ...row }) => row as ConversationRow);
    return { items: await decorate(trx, userId, plain), next };
  });
}

function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

// One conversation with its items --------------------------------------------------------------------

export interface ItemJson {
  id: string;
  conversation_id: string;
  occurred_at: string;
  channel: InboxChannel;
  kind: ItemKind;
  source_module: string;
  source_id: string;
  source_thread_id: string;
  author_kind: AuthorKind;
  author_id: string | null;
  author_name: string | null;
  subject: string | null;
  preview: string | null;
  note_text: string | null;
  body_ref: string | null;
  attachments: unknown[];
  delivery: Delivery | null;
  needs_action: boolean;
  created_at: string;
  updated_at: string;
}

const ITEM_COLUMNS = [
  'id',
  'conversation_id',
  'occurred_at',
  'channel',
  'kind',
  'source_module',
  'source_id',
  'source_thread_id',
  'author_kind',
  'author_id',
  'author_name',
  'subject',
  'preview',
  'body_ref',
  'attachments',
  'delivery',
  'needs_action',
  'created_at',
  'updated_at',
] as const;

/** A note's whole text, which its row keeps to be searched (`addOwnItem`). */
const NOTE_TEXT = sql<string | null>`case when kind = 'note' then coalesce(search_text, preview) end`.as('note_text');

type ItemRow = {
  id: string;
  conversation_id: string;
  occurred_at: Date;
  channel: string;
  kind: string;
  source_module: string;
  source_id: string;
  source_thread_id: string;
  author_kind: string;
  author_id: string | null;
  author_name: string | null;
  subject: string | null;
  preview: string | null;
  note_text: string | null;
  body_ref: string | null;
  attachments: unknown;
  delivery: string | null;
  needs_action: boolean;
  created_at: Date;
  updated_at: Date;
};

export function itemJson(row: ItemRow): ItemJson {
  return {
    ...row,
    channel: row.channel as InboxChannel,
    kind: row.kind as ItemKind,
    author_kind: row.author_kind as AuthorKind,
    delivery: row.delivery as Delivery | null,
    occurred_at: row.occurred_at.toISOString(),
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export interface ItemPosition {
  at: string;
  id: string;
}

/** The conversation with its latest items, oldest first, and where the earlier ones start. */
export async function getConversationDetail(
  tx: OrgTransaction,
  userId: string,
  id: string,
  page: { limit: number; before?: ItemPosition },
): Promise<{ conversation: ConversationJson; items: ItemJson[]; older: ItemPosition | null }> {
  return scoped(tx, async (trx) => {
    const row = await requireConversation(trx, id);
    const [conversation] = await decorate(trx, userId, [row]);
    if (conversation === undefined) throw new Error('unreachable');
    let select = trx
      .selectFrom('inbox.items')
      .select(ITEM_COLUMNS)
      .select(NOTE_TEXT)
      .select(sql<string>`to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position'))
      .where('conversation_id', '=', id);
    const before = page.before;
    if (before !== undefined) {
      select = select.where(sql<SqlBool>`(occurred_at, id) < (${before.at}::timestamptz, ${before.id})`);
    }
    const rows = await select
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .limit(page.limit + 1)
      .execute();
    const shown = rows.slice(0, page.limit);
    const oldest = shown.at(-1);
    const older = rows.length > page.limit && oldest !== undefined ? { at: oldest.position, id: oldest.id } : null;
    const items = shown.reverse().map(({ position: _position, ...item }) => itemJson(item as ItemRow));
    return { conversation, items, older };
  });
}

// Status, snooze, assignee ---------------------------------------------------------------------------

export interface ConversationPatch {
  status?: Status;
  snoozed_until?: string | null;
  assignee_id?: string | null;
  subject?: string | null;
}

/** The voicemails, messages and chat requests in a conversation still waiting. */
async function openRequests(trx: InboxTrx, conversationId: string): Promise<OpenRequest[]> {
  const rows = await trx
    .selectFrom('inbox.items')
    .select(['source_module', 'source_id', 'channel'])
    .where('conversation_id', '=', conversationId)
    .where('needs_action', '=', true)
    .where('source_module', 'in', ['calls', 'chat'])
    .orderBy('occurred_at')
    .execute();
  return rows.map((row) => ({
    source_module: row.source_module,
    source_id: row.source_id,
    kind: row.channel === 'voicemail' ? 'voicemail' : row.source_module === 'calls' ? 'callback' : 'handoff',
  }));
}

/**
 * Reopening: another open conversation of the same contact (or identity) is folded into this one, so
 * the person still has one open conversation and the one the team reopened is it.
 */
async function foldOtherActive(trx: InboxTrx, row: ConversationRow): Promise<void> {
  let others = trx
    .selectFrom('inbox.conversations')
    .select('id')
    .where('id', '<>', row.id)
    .where('status', 'in', ['open', 'snoozed']);
  if (row.contact_id !== null) others = others.where('contact_id', '=', row.contact_id);
  else if (row.identity_key !== null)
    others = others.where('contact_id', 'is', null).where('identity_key', '=', row.identity_key);
  else return;
  for (const other of await others.execute()) {
    await sql`select inbox.merge_conversation(${row.org_id}, ${other.id}, ${row.id})`.execute(trx);
  }
}

export async function patchConversation(
  tx: OrgTransaction,
  userId: string,
  id: string,
  patch: ConversationPatch,
  now: Date,
  check?: (current: ConversationJson) => void,
): Promise<ConversationJson> {
  return scoped(tx, async (trx) => {
    const row = await requireConversation(trx, id, true);
    if (check !== undefined) {
      const [current] = await decorate(trx, userId, [row]);
      if (current !== undefined) check(current);
    }
    let status: string = row.status;
    let snoozedUntil: Date | null = row.snoozed_until;
    if (patch.snoozed_until !== undefined) {
      if (patch.snoozed_until === null) {
        snoozedUntil = null;
        if (status === 'snoozed' && patch.status === undefined) status = 'open';
      } else {
        const until = new Date(patch.snoozed_until);
        if (until.getTime() <= now.getTime()) {
          throw new DomainError('invalid_input', 'Snooze until a time in the future.');
        }
        snoozedUntil = until;
        if (patch.status === undefined) status = 'snoozed';
      }
    }
    if (patch.status !== undefined) {
      status = patch.status;
      if (status !== 'snoozed') snoozedUntil = null;
      else if (snoozedUntil === null || snoozedUntil.getTime() <= now.getTime()) {
        throw new DomainError('invalid_input', 'Say until when to snooze: snoozed_until, a time in the future.');
      }
    }
    const fields: string[] = [];
    const set: Record<string, unknown> = {};
    if (status !== row.status) {
      fields.push('status');
      set.status = status;
      set.status_changed_at = now;
    }
    if ((snoozedUntil?.getTime() ?? null) !== (row.snoozed_until?.getTime() ?? null)) {
      fields.push('snoozed_until');
      set.snoozed_until = snoozedUntil;
    }
    if (patch.assignee_id !== undefined && patch.assignee_id !== row.assignee_id) {
      fields.push('assignee_id');
      set.assignee_id = patch.assignee_id;
    }
    if (patch.subject !== undefined && patch.subject !== row.subject) {
      fields.push('subject');
      set.subject = patch.subject;
    }
    if (fields.length === 0) return (await decorate(trx, userId, [row]))[0] as ConversationJson;

    if (ACTIVE.includes(status) && !ACTIVE.includes(row.status)) await foldOtherActive(trx, row);
    const updated = await trx
      .updateTable('inbox.conversations')
      .set(set)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (status === 'done' && row.status !== 'done') {
      await emitConversationClosed(tx, updated, { by: userId, at: now, requests: await openRequests(trx, id) });
    } else {
      await emitConversationUpdated(tx, updated, { by: userId, fields, at: now });
    }
    return (await decorate(trx, userId, [updated]))[0] as ConversationJson;
  });
}

// Notes, read state, labels --------------------------------------------------------------------------

export async function addNote(
  tx: OrgTransaction,
  userId: string,
  conversationId: string,
  body: string,
  now: Date,
): Promise<ItemJson> {
  return scoped(tx, async (trx) => {
    await requireConversation(trx, conversationId);
    const noteId = inboxId('note', now.getTime());
    const itemId = await addOwnItem(tx, trx, {
      conversationId,
      sourceModule: 'inbox',
      sourceId: noteId,
      channel: 'note',
      kind: 'note',
      authorKind: 'staff',
      authorId: userId,
      preview: body,
      searchText: body,
      at: now,
    });
    if (itemId === null) throw new DomainError('not_found', 'There is no such conversation in this inbox.');
    await emitNoteCreated(tx, {
      noteId,
      itemId,
      conversationId,
      authorId: userId,
      preview: previewOf(body) ?? '',
      at: now,
    });
    const row = await trx
      .selectFrom('inbox.items')
      .select(ITEM_COLUMNS)
      .select(NOTE_TEXT)
      .where('id', '=', itemId)
      .executeTakeFirstOrThrow();
    return itemJson(row as ItemRow);
  });
}

export async function markRead(
  tx: OrgTransaction,
  userId: string,
  conversationId: string,
  change: { unread: boolean; starred?: boolean },
  now: Date,
): Promise<ConversationJson> {
  return scoped(tx, async (trx) => {
    await requireConversation(trx, conversationId);
    const readAt = change.unread ? sql<Date>`'-infinity'::timestamptz` : sql<Date>`${now}::timestamptz`;
    await trx
      .insertInto('inbox.read_state')
      .values({
        org_id: tx.orgId,
        user_id: userId,
        conversation_id: conversationId,
        last_read_at: readAt,
        starred: change.starred ?? false,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'user_id', 'conversation_id']).doUpdateSet((eb) => ({
          last_read_at: eb.ref('excluded.last_read_at'),
          starred: change.starred === undefined ? eb.ref('inbox.read_state.starred') : eb.ref('excluded.starred'),
        })),
      )
      .execute();
    return (await decorate(trx, userId, [await requireConversation(trx, conversationId)]))[0] as ConversationJson;
  });
}

async function requireLabel(trx: InboxTrx, id: string): Promise<void> {
  const found = await trx.selectFrom('inbox.labels').select('id').where('id', '=', id).executeTakeFirst();
  if (found === undefined) throw new DomainError('not_found', 'There is no such label.');
}

export async function addLabel(
  tx: OrgTransaction,
  userId: string,
  conversationId: string,
  labelId: string,
): Promise<ConversationJson> {
  return scoped(tx, async (trx) => {
    const row = await requireConversation(trx, conversationId);
    await requireLabel(trx, labelId);
    await trx
      .insertInto('inbox.conversation_labels')
      .values({ org_id: tx.orgId, conversation_id: conversationId, label_id: labelId, added_by: userId })
      .onConflict((oc) => oc.doNothing())
      .execute();
    return (await decorate(trx, userId, [row]))[0] as ConversationJson;
  });
}

export async function removeLabel(tx: OrgTransaction, conversationId: string, labelId: string): Promise<void> {
  await scoped(tx, async (trx) => {
    await requireConversation(trx, conversationId);
    await requireLabel(trx, labelId);
    await trx
      .deleteFrom('inbox.conversation_labels')
      .where('conversation_id', '=', conversationId)
      .where('label_id', '=', labelId)
      .execute();
  });
}

// Replies --------------------------------------------------------------------------------------------

export type ReplyChannel = 'sms' | 'email' | 'chat';

export interface ReplyInput {
  channel?: ReplyChannel;
  source_thread_id?: string;
  to?: string;
  subject?: string;
  body_text: string;
}

export interface ReplyJson {
  reply_id: string;
  conversation_id: string;
  channel: ReplyChannel;
  source_thread_id: string;
  status: 'requested';
  requested_at: string;
}

const E164 = /^\+[1-9]\d{1,14}$/;

/**
 * Hands a reply to the conversation's channel (inbox.reply.requested.v1). The thread is the one named,
 * else the latest thread of a channel that can answer; the channel module sends it and its message
 * event brings it back as an item. 409 when nothing in the conversation can be answered.
 */
export async function requestReply(
  tx: OrgTransaction,
  userId: string,
  conversationId: string,
  input: ReplyInput,
  now: Date,
): Promise<ReplyJson> {
  return scoped(tx, async (trx) => {
    const conversation = await requireConversation(trx, conversationId);
    let threads = trx
      .selectFrom('inbox.source_threads as st')
      .select([
        'st.source_module',
        'st.source_thread_id',
        'st.identity_key',
        (eb) =>
          eb
            .selectFrom('inbox.items as i')
            .select((inner) => inner.fn.max('i.occurred_at').as('latest'))
            .whereRef('i.org_id', '=', 'st.org_id')
            .whereRef('i.conversation_id', '=', 'st.conversation_id')
            .whereRef('i.source_module', '=', 'st.source_module')
            .whereRef('i.source_thread_id', '=', 'st.source_thread_id')
            .as('latest'),
      ])
      .where('st.conversation_id', '=', conversationId)
      .where('st.source_module', 'in', ['sms', 'email', 'chat']);
    if (input.channel !== undefined) threads = threads.where('st.source_module', '=', input.channel);
    if (input.source_thread_id !== undefined)
      threads = threads.where('st.source_thread_id', '=', input.source_thread_id);
    const candidates = await threads.execute();
    candidates.sort((a, b) => (b.latest?.getTime() ?? 0) - (a.latest?.getTime() ?? 0));
    const thread = candidates[0];
    if (thread === undefined) {
      throw new DomainError(
        'conflict',
        input.source_thread_id !== undefined || input.channel !== undefined
          ? 'This conversation has no such thread to reply in. Pick one of its SMS, email or chat threads.'
          : 'Nothing in this conversation can be answered from the inbox: it has no SMS, email or chat thread.',
      );
    }
    const channel = thread.source_module as ReplyChannel;
    const identity = identityOfKey(thread.identity_key);
    let to: string | null = null;
    let subject: string | null = null;
    if (channel === 'sms') {
      to = input.to ?? (identity?.kind === 'phone' ? identity.value : null);
      if (to === null || !E164.test(to)) {
        throw new DomainError('invalid_input', 'Say which number to text: `to`, in E.164 such as +15145550100.');
      }
    } else if (channel === 'email') {
      to = input.to === undefined ? (identity?.kind === 'email' ? identity.value : null) : emailNorm(input.to);
      if (to === null) throw new DomainError('invalid_input', 'Say which address to write to: `to`.');
      subject = input.subject ?? (await replySubject(trx, conversationId, thread.source_thread_id, conversation));
    } else if (input.to !== undefined) {
      throw new DomainError('invalid_input', 'A chat reply goes to the visitor of the chat: leave `to` out.');
    }
    const replyId = inboxId('reply', now.getTime());
    await emitReplyRequested(tx, {
      reply_id: replyId,
      conversation_id: conversationId,
      channel,
      source_module: channel,
      source_thread_id: thread.source_thread_id,
      contact_id: conversation.contact_id,
      to,
      subject,
      body_text: input.body_text,
      author_id: userId,
      author_name: null,
      requested_at: now.toISOString(),
    });
    return {
      reply_id: replyId,
      conversation_id: conversationId,
      channel,
      source_thread_id: thread.source_thread_id,
      status: 'requested',
      requested_at: now.toISOString(),
    };
  });
}

/** `Re: ` and the thread's latest subject, else the conversation's. */
async function replySubject(
  trx: InboxTrx,
  conversationId: string,
  threadId: string,
  conversation: ConversationRow,
): Promise<string | null> {
  const latest = await trx
    .selectFrom('inbox.items')
    .select('subject')
    .where('conversation_id', '=', conversationId)
    .where('source_module', '=', 'email')
    .where('source_thread_id', '=', threadId)
    .where('subject', 'is not', null)
    .orderBy('occurred_at', 'desc')
    .executeTakeFirst();
  const base = latest?.subject ?? conversation.subject;
  if (base === null || base === undefined) return null;
  return /^re:/i.test(base) ? base : `Re: ${base}`;
}
