// What happened to an organization's credits (GET /v1/billing/ledger) and its months
// (GET /v1/billing/cycles), newest first.
//
// A line of the ledger is a use (one billing.usage row, also a free one, also a correction) or credits
// that came or went for another reason (a credit entry of no use). A use that took from two lots is so
// one line. Both sides are read past the same position and merged, each on its own index.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { type SqlBool, sql } from 'kysely';
import { type MonthUse, parseMonth } from './account.ts';
import type { CreditKind } from './credits/ledger.ts';
import { type FreeReason, PRODUCT_WORK } from './service.ts';
import { scoped } from './tables.ts';
import { credits } from './views.ts';

/** The kinds of billing.usage as the API names them (api-kit UsageKindSchema). */
const API_KINDS = {
  voice_in_seconds: 'voice_in_seconds',
  voice_out_seconds: 'voice_out_seconds',
  transfers: 'transfers',
  sms_segments: 'sms',
  sms_in_segments: 'sms_in',
  ai_chat_replies: 'ai_chat_replies',
  ai_email_replies: 'ai_email_replies',
  ai_text_replies: 'ai_text_replies',
  instant_answers: 'instant_answers',
  emails: 'emails',
  emails_received: 'emails_received',
  amd: 'amd',
  product_work: 'product_work',
} as const;
type ApiKind = (typeof API_KINDS)[keyof typeof API_KINDS];

/** Why credits of no use came or went, as the API names it. */
const ENTRY_TYPES = { grant: 'grant', expire: 'end', refund: 'refund', correct: 'correction' } as const;

export interface LedgerLine {
  id: string;
  at: string;
  type: 'use' | 'grant' | 'end' | 'refund' | 'correction';
  credits: number;
  use: {
    kind: ApiKind;
    quantity: number;
    source: { module: string; id: string };
    free: FreeReason | null;
    note: string | null;
    uncharged_credits: number;
  } | null;
  lot: { id: string; kind: CreditKind; note: string | null } | null;
}

/** A line's place: its time as the database wrote it, uses before credits, then its row. */
export interface LedgerPosition {
  at: string;
  side: 'use' | 'credits';
  id: string;
}

interface Placed {
  position: LedgerPosition;
  line: LedgerLine;
}

/** Whether a side's row comes after `position` in the list, newest first: older, or later at the same time. */
function past(side: LedgerPosition['side'], columns: { at: string; id: string }, position: LedgerPosition) {
  const at = sql.ref(columns.at);
  const id = sql.ref(columns.id);
  const time = sql`${position.at}::timestamptz`;
  if (side === position.side) return sql<SqlBool>`(${at}, ${id}) < (${time}, ${position.id}::bigint)`;
  // Uses come first at the same time: credits of that time are still to come after any use.
  return position.side === 'use' ? sql<SqlBool>`${at} <= ${time}` : sql<SqlBool>`${at} < ${time}`;
}

export async function ledgerPage(
  tx: OrgTransaction,
  options: {
    limit: number;
    after?: LedgerPosition | undefined;
    monthStart?: Date | undefined;
    type?: 'use' | 'credits' | undefined;
  },
): Promise<{ lines: LedgerLine[]; next: LedgerPosition | null }> {
  const { limit, after, monthStart, type } = options;
  return scoped(tx, async (db) => {
    let month: { start: Date; end: Date } | undefined;
    if (monthStart !== undefined) {
      const row = await db
        .selectFrom('billing.periods')
        .select(['cycle_start', 'cycle_end'])
        .where('org_id', '=', tx.orgId)
        .where('cycle_start', '=', monthStart)
        .executeTakeFirst();
      if (row === undefined) return { lines: [], next: null };
      month = { start: row.cycle_start, end: row.cycle_end };
    }

    const found: Placed[] = [];
    if (type !== 'credits') {
      let uses = db
        .selectFrom('billing.usage')
        .selectAll()
        .select(sql<string>`at::text`.as('placed_at'))
        // What another product's work was for, in its words.
        .select((eb) =>
          eb
            .selectFrom('billing.product_holds as h')
            .select('h.purpose')
            .whereRef('h.org_id', '=', 'billing.usage.org_id')
            .whereRef('h.id', '=', 'billing.usage.source_id')
            .where('billing.usage.kind', '=', PRODUCT_WORK)
            .as('note'),
        )
        .where('org_id', '=', tx.orgId)
        .where('kind', 'in', Object.keys(API_KINDS))
        .orderBy('at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit + 1);
      if (month !== undefined) uses = uses.where('at', '>=', month.start).where('at', '<', month.end);
      if (after !== undefined) uses = uses.where(past('use', { at: 'at', id: 'id' }, after));
      for (const row of await uses.execute()) {
        found.push({
          position: { at: row.placed_at, side: 'use', id: row.id },
          line: {
            id: `use_${row.id}`,
            at: row.at.toISOString(),
            type: 'use',
            credits: credits(0 - Number(row.credits_milli)),
            use: {
              kind: API_KINDS[row.kind as keyof typeof API_KINDS],
              quantity: Number(row.quantity),
              source: { module: row.source_module, id: row.source_id },
              free: row.free_reason as FreeReason | null,
              note: row.note,
              uncharged_credits: credits(Number(row.absorbed_milli)),
            },
            lot: null,
          },
        });
      }
    }
    if (type !== 'use') {
      let entries = db
        .selectFrom('billing.credit_entries as e')
        .innerJoin('billing.credit_lots as l', 'l.id', 'e.lot_id')
        .select(['e.id', 'e.at', 'e.reason', 'e.amount', 'l.id as lot_id', 'l.kind', 'l.note'])
        .select(sql<string>`e.at::text`.as('placed_at'))
        .where('e.org_id', '=', tx.orgId)
        // A use's own entries are its line above, also once its usage row is purged.
        .where('e.usage_id', 'is', null)
        .where('e.reason', 'in', Object.keys(ENTRY_TYPES))
        .orderBy('e.at', 'desc')
        .orderBy('e.id', 'desc')
        .limit(limit + 1);
      if (month !== undefined) entries = entries.where('e.at', '>=', month.start).where('e.at', '<', month.end);
      if (after !== undefined) entries = entries.where(past('credits', { at: 'e.at', id: 'e.id' }, after));
      for (const row of await entries.execute()) {
        found.push({
          position: { at: row.placed_at, side: 'credits', id: row.id },
          line: {
            id: `cre_${row.id}`,
            at: row.at.toISOString(),
            type: ENTRY_TYPES[row.reason as keyof typeof ENTRY_TYPES],
            credits: credits(Number(row.amount)),
            use: null,
            lot: { id: row.lot_id, kind: row.kind as CreditKind, note: row.note },
          },
        });
      }
    }
    const order = newestFirst(found);
    const page = order.slice(0, limit);
    const last = page.at(-1);
    return {
      lines: page.map((item) => item.line),
      next: order.length > limit && last !== undefined ? last.position : null,
    };
  });
}

/** Both sides in one order. Times compare as microseconds: the same text form, in the same zone. */
function newestFirst(found: Placed[]): Placed[] {
  const micros = new Map(found.map((item) => [item, microseconds(item)]));
  const time = (item: Placed): bigint => micros.get(item) ?? 0n;
  return found.sort((a, b) => {
    if (time(a) !== time(b)) return time(a) > time(b) ? -1 : 1;
    if (a.position.side !== b.position.side) return a.position.side === 'use' ? -1 : 1;
    return BigInt(a.position.id) > BigInt(b.position.id) ? -1 : 1;
  });
}

/** A row's time in microseconds: the milliseconds pg parsed, and the digits its text has past them. */
function microseconds(item: Placed): bigint {
  const digits = /\.(\d+)/.exec(item.position.at)?.[1] ?? '';
  return BigInt(Date.parse(item.line.at)) * 1_000n + BigInt(digits.padEnd(6, '0').slice(3, 6));
}

/** The organization's months, newest first, past `before`. */
export async function monthsPage(
  tx: OrgTransaction,
  options: { limit: number; before?: Date | undefined },
): Promise<{ months: Array<{ start: Date; end: Date; month: MonthUse }>; next: Date | null }> {
  const rows = await scoped(tx, (db) => {
    let query = db
      .selectFrom('billing.periods')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .orderBy('cycle_start', 'desc')
      .limit(options.limit + 1);
    if (options.before !== undefined) query = query.where('cycle_start', '<', options.before);
    return query.execute();
  });
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  return {
    months: page.map((row) => ({ start: row.cycle_start, end: row.cycle_end, month: parseMonth(row) })),
    next: rows.length > options.limit && last !== undefined ? last.cycle_start : null,
  };
}
