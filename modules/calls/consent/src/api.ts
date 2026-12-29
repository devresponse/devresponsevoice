// The consent and do-not-call endpoints' reads and JSON (design 10.4 "Consents", "Do-not-call"; api-kit
// catalog `listContactConsents`, `createConsent`, `getDoNotCall`, `addDoNotCall`, `removeDoNotCall`).

import type {
  ConsentChannel,
  ConsentPurpose,
  ConsentRecord,
  ConsentSource,
  ConsentStatus,
  DoNotCallEntry,
  E164,
  OrgTransaction,
} from '@devresponse/voice-contracts';
import { inModule } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { sourceOf } from './tables.ts';

/** A consent record as the API answers it (catalog `Consent`). */
export interface ConsentJson {
  id: string;
  contact_id: string | null;
  phone: string;
  channel: ConsentChannel;
  purpose: ConsentPurpose;
  status: ConsentStatus;
  source: ConsentSource;
  wording: string;
  in_writing: boolean;
  at: string;
}

export function consentJson(record: ConsentRecord, contactId: string | null): ConsentJson {
  return {
    id: record.id,
    contact_id: contactId,
    phone: record.phone,
    channel: record.channel,
    purpose: record.purpose,
    status: record.status,
    source: { kind: record.source.kind, ref: record.source.ref },
    wording: record.wording,
    in_writing: record.inWriting,
    at: record.at.toISOString(),
  };
}

/** A do-not-call entry as the API answers it (catalog `DoNotCallEntry`): never the number. */
export function doNotCallJson(entry: DoNotCallEntry): { source: ConsentSource; at: string; expires_at: string } {
  return {
    source: { kind: entry.source.kind, ref: entry.source.ref },
    at: entry.addedAt.toISOString(),
    expires_at: entry.expiresAt.toISOString(),
  };
}

/** Where a page of consents ends: the last record's `at` and its append order (QUESTIONS.md Q1). */
export interface ConsentPosition {
  at: Date;
  seq: string;
}

/**
 * A page of the number's records, newest first by `at`, and at the same `at` the last appended first
 * (`GET /v1/contacts/{id}/consents`). Times are stored from JavaScript Dates, so a millisecond
 * position is exact.
 */
export async function listConsents(
  tx: OrgTransaction,
  query: { phone: E164; limit: number; after?: ConsentPosition },
): Promise<{ items: Array<ConsentRecord & { seq: string }>; next: ConsentPosition | null }> {
  const rows = await inModule(tx, 'calls', (trx) => {
    let select = trx
      .selectFrom('core.consents')
      .select([
        'id',
        'address',
        'channel',
        'purpose',
        'status',
        'source_module',
        'source_id',
        'wording',
        'in_writing',
        'at',
        sql<string>`seq::text`.as('seq'),
      ])
      .where('org_id', '=', tx.orgId)
      .where('address', '=', query.phone)
      .where('channel', 'in', ['voice', 'sms']);
    const after = query.after;
    if (after !== undefined) select = select.where(sql<boolean>`(at, seq) < (${after.at}, ${after.seq}::bigint)`);
    return select
      .orderBy('at', 'desc')
      .orderBy('seq', 'desc')
      .limit(query.limit + 1)
      .execute();
  });
  const items = rows.slice(0, query.limit).map((row) => ({
    id: row.id,
    phone: row.address,
    channel: row.channel as ConsentChannel,
    purpose: row.purpose as ConsentPurpose,
    status: row.status as ConsentStatus,
    source: sourceOf(row),
    wording: row.wording,
    inWriting: row.in_writing,
    at: new Date(row.at),
    seq: row.seq,
  }));
  const last = items.at(-1);
  return { items, next: rows.length > query.limit && last !== undefined ? { at: last.at, seq: last.seq } : null };
}
