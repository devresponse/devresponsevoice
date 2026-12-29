// Test setup that other modules own: core rows (organizations, uploads, deletions) are written as
// the core module, the way the platform and core's own services would, and events from other modules
// are built here so the consumers can be fed them directly.

import type { OrgId } from '@devresponse/voice-contracts';
import { type AllTables, inModule, type ModuleTransaction, type VoiceEvent, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';

/** Runs `work` as the core module in a platform transaction. */
export function asCore<T>(db: Kysely<AllTables>, work: (trx: ModuleTransaction<'core'>) => Promise<T>): Promise<T> {
  return withPlatform(db, (tx) => inModule(tx, 'core', work));
}

/** Sets an organization's time zone, as core's organization settings would. */
export async function setTimezone(db: Kysely<AllTables>, orgId: OrgId, timezone: string): Promise<void> {
  await asCore(db, (trx) => trx.updateTable('core.orgs').set({ timezone }).where('id', '=', orgId).execute());
}

/** Makes the upload exist for its organization, stored, as core's upload service would leave it. */
export async function seedUpload(
  db: Kysely<AllTables>,
  orgId: OrgId,
  id: string,
  fileName = `${id}.txt`,
): Promise<void> {
  await asCore(db, (trx) =>
    sql`INSERT INTO core.uploads (id, org_id, kind, file_name, declared_type, declared_size_bytes, staging_key,
          storage_id, status, checked_type, size_bytes, final_key, expires_at)
        VALUES (${id}, ${orgId}, 'knowledge_document', ${fileName}, 'text/plain', 1, ${`staging/${id}`}, 'test',
          'attached', 'txt', 1, 'final/test', now() + interval '1 day')
        ON CONFLICT (id) DO NOTHING`.execute(trx),
  );
}

let sequence = 0;

/** An event of another module, as the relay hands it to a consumer. */
export function eventOf(
  orgId: OrgId | null,
  type: string,
  aggregateId: string,
  payload: Record<string, unknown>,
  aggregateVersion = 1,
): VoiceEvent {
  sequence += 1;
  return {
    id: `evt_test_${sequence}`,
    module: type.split('.', 1)[0] as VoiceEvent['module'],
    orgId,
    type,
    aggregateType: type.split('.')[1] ?? 'thing',
    aggregateId,
    aggregateVersion,
    occurredAt: new Date().toISOString(),
    payload,
  };
}

/** Clears every dead man's switch report, as the ops module (each test file has a database of its own). */
export async function clearSwitches(db: Kysely<AllTables>): Promise<void> {
  await withPlatform(db, (tx) => inModule(tx, 'ops', (trx) => sql`DELETE FROM ops.dead_mans_switches`.execute(trx)));
}

/** Sets (or clears) an organization's transcript retention, as the calls module's settings would. */
export async function setTranscriptRetention(db: Kysely<AllTables>, orgId: OrgId, days: number | null): Promise<void> {
  await withPlatform(db, (tx) =>
    inModule(tx, 'calls', (trx) =>
      sql`INSERT INTO calls.org_settings (org_id, transcript_retention_days) VALUES (${orgId}, ${days})
          ON CONFLICT (org_id) DO UPDATE SET transcript_retention_days = excluded.transcript_retention_days`.execute(
        trx,
      ),
    ),
  );
}

/**
 * Deletes the organizations' uploads, once their documents are gone: the fake upload service numbers
 * its uploads afresh for every test, so a row left from an earlier test could name another organization.
 */
export async function clearUploads(db: Kysely<AllTables>, orgIdLike: string): Promise<void> {
  await asCore(db, (trx) => trx.deleteFrom('core.uploads').where('org_id', 'like', orgIdLike).execute());
}
