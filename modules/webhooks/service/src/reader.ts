// The safe-horizon reader (design 10.9 "Ordering"). Event IDs are handed out at insert, not at commit,
// so a later event can commit before an earlier one, and the writing transaction's ID (`xid`) need
// not follow the event ID either. The reader therefore:
//
// - reads only rows whose transaction is older than the oldest one still running
//   (`xid < pg_snapshot_xmin(pg_current_snapshot())`): every such transaction has ended, so no row
//   below that horizon can still appear; and
// - walks the rows in (xid, id) order, with a cursor of the same pair. Every transaction still
//   running, or still to start, has an xid at or above the horizon, so nothing can ever appear behind
//   the cursor (QUESTIONS.md Q1).
//
// The stream and Last-Event-ID replay both use it.

import {
  EVENT_CATALOG,
  type EventEnvelope,
  type EventId,
  EventIdSchema,
  isEventType,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { inModule, type ModuleTransaction, type PlatformTransaction } from '@devresponse/voice-db';
import { sql } from 'kysely';

/** A place in the (xid, id) order: rows strictly after it are still to read. Decimal strings. */
export interface StreamPosition {
  xid: string;
  id: string;
  /**
   * Rows with an ID at or below this are skipped: set when a Last-Event-ID's row has been purged, so
   * its xid is unknown (QUESTIONS.md Q2).
   */
  floorId?: string;
}

/** A committed event below the horizon, with its place in the order. */
export interface ReadEvent {
  position: StreamPosition;
  /** Null for a type this build doesn't know: readers treat the list as open (contracts Q40). */
  envelope: EventEnvelope | null;
}

const DIGITS = /^\d{1,20}$/;

function asDigits(value: string, what: string): string {
  if (!DIGITS.test(value)) throw new TypeError(`${what} is not a decimal integer`);
  return value;
}

/** The first position of a stream opened now: everything already below the horizon is behind it. */
export async function horizonPosition(trx: ModuleTransaction<'webhooks'>): Promise<StreamPosition> {
  const { rows } = await sql<{ xmin: string }>`select pg_snapshot_xmin(pg_current_snapshot())::text as xmin`.execute(
    trx,
  );
  return { xid: rows[0]?.xmin ?? '0', id: '0' };
}

/**
 * Where a stream resumes after `lastEventId` (10.9 "Reconnect"), read in the stream's own scope, so an
 * organization can't resume from another organization's event. When the row is gone (older than 24
 * hours, or not this scope's), the stream resends every kept row with a higher ID. An ID that isn't a
 * valid event ID, or is above every ID this scope can see, resumes from now, like no Last-Event-ID:
 * a floor above every row would keep the stream silent.
 */
export async function resumePosition(
  trx: ModuleTransaction<'webhooks'>,
  lastEventId: EventId,
): Promise<StreamPosition> {
  const parsed = EventIdSchema.safeParse(lastEventId);
  if (!parsed.success) return horizonPosition(trx);
  const id = parsed.data;
  const row = await trx
    .selectFrom('webhooks.events')
    .select([sql<string>`xid::text`.as('xid')])
    .where('id', '=', id as never)
    .executeTakeFirst();
  if (row !== undefined) return { xid: row.xid, id };
  const newest = await trx
    .selectFrom('webhooks.events')
    .select(sql<string | null>`max(id)::text`.as('id'))
    .executeTakeFirst();
  if (newest?.id == null || BigInt(newest.id) <= BigInt(id)) return horizonPosition(trx);
  return { xid: '0', id: '0', floorId: id };
}

/** Whether position `a` comes after `b` in the (xid, id) order. */
export function isAfter(a: StreamPosition, b: StreamPosition): boolean {
  const ax = BigInt(a.xid);
  const bx = BigInt(b.xid);
  if (ax !== bx) return ax > bx;
  return BigInt(a.id) > BigInt(b.id);
}

/** The earlier of two positions; a floor survives only when both have one (the lower). */
export function earlierOf(a: StreamPosition, b: StreamPosition): StreamPosition {
  const first = isAfter(a, b) ? b : a;
  const floors = [a.floorId, b.floorId];
  if (floors.some((floor) => floor === undefined)) return { xid: first.xid, id: first.id };
  const floorId = BigInt(a.floorId ?? '0') < BigInt(b.floorId ?? '0') ? a.floorId : b.floorId;
  return { xid: first.xid, id: first.id, ...(floorId === undefined ? {} : { floorId }) };
}

/** Whether a read row is past a position, its floor included. */
export function isPast(row: StreamPosition, position: StreamPosition): boolean {
  if (position.floorId !== undefined && BigInt(row.id) <= BigInt(position.floorId)) return false;
  return isAfter(row, position);
}

export interface ReadOptions {
  /** Only these organizations' rows. Absent: every row, the operator's included (the operator stream). */
  orgIds?: readonly string[];
  limit: number;
}

/**
 * Committed events after `position` and below the horizon, in (xid, id) order. A row of a type this
 * build doesn't know comes back with a null envelope, so the cursor still moves past it.
 */
export async function readAfter(
  trx: ModuleTransaction<'webhooks'>,
  position: StreamPosition,
  options: ReadOptions,
): Promise<ReadEvent[]> {
  const xid = asDigits(position.xid, 'xid');
  const id = asDigits(position.id, 'id');
  let query = trx
    .selectFrom('webhooks.events')
    .select([
      sql<string>`id::text`.as('id_text'),
      sql<string>`xid::text`.as('xid_text'),
      'org_id',
      'type',
      'payload',
      'at',
    ])
    .where(sql<boolean>`xid < pg_snapshot_xmin(pg_current_snapshot())`)
    .where(sql<boolean>`(xid, id) > (${xid}::xid8, ${id}::bigint)`);
  if (position.floorId !== undefined) query = query.where('id', '>', asDigits(position.floorId, 'floor') as never);
  if (options.orgIds !== undefined) {
    if (options.orgIds.length === 0) return [];
    query = query.where('org_id', 'in', [...options.orgIds]);
  }
  // Ordered by the columns, not the text copies: '10' sorts before '9' as text.
  const rows = await query
    .orderBy(sql`webhooks.events.xid`)
    .orderBy(sql`webhooks.events.id`)
    .limit(options.limit)
    .execute();
  const out: ReadEvent[] = [];
  for (const row of rows) {
    const rowPosition = { xid: row.xid_text, id: row.id_text };
    if (!isEventType(row.type)) {
      out.push({ position: rowPosition, envelope: null });
      continue;
    }
    const audience = EVENT_CATALOG[row.type].audience;
    out.push({
      position: rowPosition,
      envelope: {
        id: row.id_text,
        type: row.type,
        timestamp: row.at.toISOString(),
        org_id: audience === 'org' ? row.org_id : null,
        data: row.payload,
      } as EventEnvelope,
    });
  }
  return out;
}

/** Runs `work` as the webhooks module in either handle's transaction (its RLS scope stays the handle's). */
export function asWebhooks<T>(
  tx: OrgTransaction | PlatformTransaction,
  work: (trx: ModuleTransaction<'webhooks'>) => Promise<T>,
): Promise<T> {
  return inModule(tx, 'webhooks', work);
}
