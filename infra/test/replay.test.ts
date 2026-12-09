import type { DeletionLogEntry, DeletionRecord } from '@devresponse/voice-contracts';
import { platformDb, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { latestPerDeletion, replayDeletions } from '../src/replay.ts';

const database = useTestDatabase();

const record = (id: string, fields: Partial<DeletionRecord> = {}): DeletionRecord => ({
  id,
  org_id: 'org_a',
  subject: 'knowledge_document',
  subject_id: `doc_${id}`,
  actor: 'usr_1',
  status: 'running',
  requested_at: '2026-12-09T14:06:00.000Z',
  verified_at: null,
  stores: [],
  ...fields,
});
const entry = (r: DeletionRecord, at = '2026-12-09T14:06:00.000Z'): DeletionLogEntry => ({ logged_at: at, record: r });

async function query<T>(text: string): Promise<T[]> {
  return withPlatform(database.db, async (tx) => (await sql.raw<T>(text).execute(platformDb(tx))).rows);
}

describe('replaying the deletion log into a restored database', () => {
  it('keeps the latest entry of each deletion and refuses one logged for two subjects', () => {
    const verified = record('del_x', {
      status: 'verified',
      verified_at: '2026-12-09T14:07:00.000Z',
      stores: [{ store: 'database', adapter: 'postgres', counts: {}, verified_at: '2026-12-09T14:07:00.000Z' }],
    });
    expect(latestPerDeletion([entry(record('del_x')), entry(verified)])).toEqual([verified]);
    expect(() =>
      latestPerDeletion([entry(record('del_x')), entry(record('del_x', { subject_id: 'doc_y' }))]),
    ).toThrow();
  });

  it('writes back a deletion the restore rewound, and only reports on a dry run', async () => {
    await database.ready();
    await database.seedOrg('org_a');
    const entries = [entry(record('del_new'))];
    const dry = await replayDeletions(database.db, entries, { apply: false });
    expect(dry).toMatchObject({ deletions: 1, inserted: ['del_new'], applied: false });
    expect(await query(`SELECT id FROM deletions WHERE id = 'del_new'`)).toHaveLength(0);

    const report = await replayDeletions(database.db, entries, { apply: true });
    expect(report).toMatchObject({
      inserted: ['del_new'],
      reset: [],
      documentsMissing: ['doc_del_new'],
      applied: true,
    });
    expect(await query(`SELECT status, verified_at, stores FROM deletions WHERE id = 'del_new'`)).toEqual([
      { status: 'running', verified_at: null, stores: [] },
    ]);
  });

  it('sets a restored deletion back to running so every store is verified again', async () => {
    await database.ready();
    await query(`INSERT INTO deletions (id, org_id, subject, subject_id, actor, status, verified_at, stores)
      VALUES ('del_old', 'org_a', 'knowledge_document', 'doc_del_old', 'usr_1', 'verified', now(),
              '[{"store":"database","adapter":"postgres","counts":{},"verified_at":"2026-12-09T14:00:00.000Z"}]')
      RETURNING id`);
    const report = await replayDeletions(database.db, [entry(record('del_old'))], { apply: true });
    expect(report.reset).toEqual(['del_old']);
    expect(await query(`SELECT status, verified_at FROM deletions WHERE id = 'del_old'`)).toEqual([
      { status: 'running', verified_at: null },
    ]);
  });

  it('changes nothing when a restored row names another subject than the log', async () => {
    await database.ready();
    const entries = [entry(record('del_first')), entry(record('del_old', { subject_id: 'doc_other' }))];
    await expect(replayDeletions(database.db, entries, { apply: true })).rejects.toThrow();
    expect(await query(`SELECT id FROM deletions WHERE id = 'del_first'`)).toHaveLength(0);
  });

  it("sets a knowledge document the restore brought back to deleting, once W1-KNOW's table exists", async () => {
    await database.ready();
    // W1-KNOW's kb_docs, made by its migration; until that migration is on main, a stand-in with the
    // columns the row below fills (packages/db SCHEMA.md). Written as the database's owner: SET ROLE
    // NONE leaves the pool's voice_none for this one connection.
    await database.db.connection().execute(async (owner) => {
      await sql`SET ROLE NONE`.execute(owner);
      try {
        const found = await sql<{ made: boolean }>`SELECT to_regclass('kb_docs') IS NOT NULL AS made`.execute(owner);
        if (found.rows[0]?.made !== true) {
          await sql`CREATE TABLE kb_docs (id text PRIMARY KEY, org_id text NOT NULL, upload_id text, type text, status text NOT NULL)`.execute(
            owner,
          );
          await sql`SELECT voice_org_table('kb_docs')`.execute(owner);
        }
        await sql`INSERT INTO kb_docs (id, org_id, upload_id, type, status)
          VALUES ('doc_back', 'org_a', 'upl_back', 'txt', 'ready')`.execute(owner);
      } finally {
        await sql`SET ROLE voice_none`.execute(owner);
      }
    });
    const report = await replayDeletions(
      database.db,
      [entry(record('del_doc', { subject_id: 'doc_back' })), entry(record('del_gone', { subject_id: 'doc_gone' }))],
      { apply: true },
    );
    expect(report.documentsMarked).toEqual(['doc_back']);
    expect(report.documentsMissing).toEqual(['doc_gone']);
    expect(await query(`SELECT status FROM kb_docs WHERE id = 'doc_back'`)).toEqual([{ status: 'deleting' }]);
  });

  it('writes an organization purge back without touching other tables', async () => {
    await database.ready();
    const report = await replayDeletions(
      database.db,
      [entry(record('del_org', { subject: 'org', subject_id: 'org_a' }))],
      { apply: true },
    );
    expect(report).toMatchObject({ inserted: ['del_org'], documentsMarked: [], documentsMissing: [] });
  });
});
