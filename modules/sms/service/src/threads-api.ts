// What /v1/sms reads (routes.ts): an organization's threads, the latest first, and a thread's texts,
// the latest first, each a cursor page. Inside the sms module, as the organization.

import { ApiProblem } from '@devresponse/voice-api-kit';
import type { OrgTransaction } from '@devresponse/voice-contracts';
import { directionOf } from './events.ts';
import { scoped } from './scope.ts';

export interface Position {
  at: string;
  id: string;
}

export interface ThreadJson {
  id: string;
  phone_number_id: string;
  number: string | null;
  other_number: string;
  contact_id: string | null;
  person_name: string | null;
  last_message_at: string;
  opted_out_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface MessageJson {
  id: string;
  thread_id: string;
  direction: 'incoming' | 'outgoing';
  body: string;
  status: 'received' | 'queued' | 'sending' | 'sent' | 'delivered' | 'undelivered' | 'failed';
  error_code: string | null;
  segments: number;
  purpose: 'verification' | 'reply' | 'notice' | null;
  sent_by: { kind: 'staff' | 'agent' | 'system'; id: string | null } | null;
  occurred_at: string;
  status_at: string;
}

export async function pageThreads(
  tx: OrgTransaction,
  filter: { contactId?: string | undefined },
  page: { limit: number; after?: Position | undefined },
): Promise<{ items: ThreadJson[]; next: Position | null }> {
  return scoped(tx, async (trx) => {
    let query = trx
      .selectFrom('sms.threads as t')
      .leftJoin('core.phone_numbers as n', (join) =>
        join.onRef('n.org_id', '=', 't.org_id').onRef('n.id', '=', 't.phone_number_id'),
      )
      .leftJoin('core.contacts as k', (join) =>
        join.onRef('k.org_id', '=', 't.org_id').onRef('k.id', '=', 't.contact_id'),
      )
      .select([
        't.id',
        't.phone_number_id',
        'n.e164 as number',
        't.other_e164',
        't.contact_id',
        'k.display_name',
        't.last_message_at',
        't.opted_out_at',
        't.created_at',
        't.updated_at',
      ])
      .where('t.org_id', '=', tx.orgId);
    if (filter.contactId !== undefined) query = query.where('t.contact_id', '=', filter.contactId);
    const after = page.after;
    if (after !== undefined) {
      query = query.where((eb) =>
        eb.or([
          eb('t.last_message_at', '<', new Date(after.at)),
          eb.and([eb('t.last_message_at', '=', new Date(after.at)), eb('t.id', '<', after.id)]),
        ]),
      );
    }
    const rows = await query
      .orderBy('t.last_message_at', 'desc')
      .orderBy('t.id', 'desc')
      .limit(page.limit + 1)
      .execute();
    const items = rows.slice(0, page.limit).map((row) => ({
      id: row.id,
      phone_number_id: row.phone_number_id,
      number: row.number,
      other_number: row.other_e164,
      contact_id: row.contact_id,
      person_name: row.display_name?.trim() || null,
      last_message_at: row.last_message_at.toISOString(),
      opted_out_at: row.opted_out_at?.toISOString() ?? null,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    }));
    const last = items.at(-1);
    return {
      items,
      next: rows.length > page.limit && last !== undefined ? { at: last.last_message_at, id: last.id } : null,
    };
  });
}

export async function pageMessages(
  tx: OrgTransaction,
  threadId: string,
  page: { limit: number; after?: Position | undefined },
): Promise<{ items: MessageJson[]; next: Position | null }> {
  return scoped(tx, async (trx) => {
    const thread = await trx.selectFrom('sms.threads').select('id').where('id', '=', threadId).executeTakeFirst();
    if (thread === undefined) throw new ApiProblem('not_found', { detail: 'There is no such text thread.' });
    let query = trx
      .selectFrom('sms.messages')
      .select([
        'id',
        'thread_id',
        'direction',
        'body',
        'status',
        'error_code',
        'segments',
        'purpose',
        'sent_by_kind',
        'sent_by_id',
        'occurred_at',
        'status_at',
      ])
      .where('org_id', '=', tx.orgId)
      .where('thread_id', '=', threadId);
    const after = page.after;
    if (after !== undefined) {
      query = query.where((eb) =>
        eb.or([
          eb('occurred_at', '<', new Date(after.at)),
          eb.and([eb('occurred_at', '=', new Date(after.at)), eb('id', '<', after.id)]),
        ]),
      );
    }
    const rows = await query
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .limit(page.limit + 1)
      .execute();
    const items = rows.slice(0, page.limit).map(
      (row): MessageJson => ({
        id: row.id,
        thread_id: row.thread_id,
        direction: directionOf(row.direction),
        body: row.body,
        status: row.status as MessageJson['status'],
        error_code: row.error_code,
        segments: row.segments,
        purpose: row.purpose as MessageJson['purpose'],
        sent_by:
          row.sent_by_kind === null
            ? null
            : { kind: row.sent_by_kind as 'staff' | 'agent' | 'system', id: row.sent_by_id },
        occurred_at: row.occurred_at.toISOString(),
        status_at: row.status_at.toISOString(),
      }),
    );
    const last = items.at(-1);
    return {
      items,
      next: rows.length > page.limit && last !== undefined ? { at: last.occurred_at, id: last.id } : null,
    };
  });
}
