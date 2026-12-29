// Volume reports (src/volumes.ts; migration 20261210130000; docs/briefs/QUESTIONS.md Q44): a report
// saves what the volume holds and its size with the database's time, the roles that may report, and
// what the Postgres image's backup loop sends.

import { DATABASE_VOLUME } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import pg from 'pg';
import { inModule, withOrg, withPlatform } from '../src/transactions.ts';
import { readVolumeReports, reportVolume } from '../src/volumes.ts';
import { useTestDatabase } from './harness.ts';

const database = useTestDatabase();
const GB = 1_000_000_000;

describe('volume reports', () => {
  it('saves a report, then each newer one over it, timed by the database', async () => {
    expect(await reportVolume(database.db, DATABASE_VOLUME.volume, 12 * GB, 50 * GB)).toBe(true);
    const [first] = await readVolumeReports(database.db);
    expect(first).toMatchObject({ volume: 'postgres', usedBytes: 12 * GB, sizeBytes: 50 * GB });
    expect(first?.sinceMs).toBeGreaterThanOrEqual(0);
    expect(first?.sinceMs).toBeLessThan(60_000);

    expect(await reportVolume(database.db, 'postgres', 41 * GB + 0.4, 50 * GB)).toBe(true);
    const after = await readVolumeReports(database.db);
    expect(after.map((row) => [row.volume, row.usedBytes, row.sizeBytes])).toEqual([['postgres', 41 * GB, 50 * GB]]);
    expect(after[0]?.reportedAt.getTime()).toBeGreaterThanOrEqual(first?.reportedAt.getTime() ?? 0);
  });

  it('keeps an unknown size as null, and counts a negative use as 0', async () => {
    expect(await reportVolume(database.db, 'postgres', -5)).toBe(true);
    expect((await readVolumeReports(database.db)).map((row) => [row.usedBytes, row.sizeBytes])).toEqual([[0, null]]);
    expect(await reportVolume(database.db, 'postgres', 7, 0)).toBe(true);
    expect((await readVolumeReports(database.db)).map((row) => [row.usedBytes, row.sizeBytes])).toEqual([[7, null]]);
  });

  it('refuses a name the table would refuse, and a count that is not a number, saving nothing', async () => {
    const before = await readVolumeReports(database.db);
    await expect(reportVolume(database.db, 'Bad Name', 1)).rejects.toThrow(TypeError);
    await expect(reportVolume(database.db, 'postgres', Number.NaN)).rejects.toThrow(TypeError);
    await expect(reportVolume(database.db, 'postgres', 1, Number.POSITIVE_INFINITY)).rejects.toThrow(TypeError);
    const after = await readVolumeReports(database.db);
    expect(after.map((row) => [row.volume, row.usedBytes, row.sizeBytes, row.reportedAt.getTime()])).toEqual(
      before.map((row) => [row.volume, row.usedBytes, row.sizeBytes, row.reportedAt.getTime()]),
    );
  });

  it('keeps the table from an organization, and lets the owner report by SQL as the backup loop does', async () => {
    await database.seedOrg('org_volume_test');
    await expect(
      withOrg(database.db, 'org_volume_test', (tx) =>
        inModule(tx, 'ops', (db) => sql`select ops.report_volume('postgres', 5, 10)`.execute(db)),
      ),
    ).rejects.toThrow();
    await expect(
      withOrg(database.db, 'org_volume_test', (tx) =>
        inModule(tx, 'ops', (db) => sql`select * from ops.volume_reports`.execute(db)),
      ),
    ).rejects.toThrow();
    // The Postgres image's backup loop reports by psql, as the database's owner, outside withPlatform.
    const owner = new pg.Client({ connectionString: database.adminUrl });
    await owner.connect();
    try {
      await owner.query("select ops.report_volume('postgres', 40000000000, 50000000000)");
    } finally {
      await owner.end();
    }
    expect((await readVolumeReports(database.db)).map((row) => [row.usedBytes, row.sizeBytes])).toEqual([
      [40 * GB, 50 * GB],
    ]);
    await expect(
      withPlatform(database.db, (tx) =>
        inModule(tx, 'ops', (db) => sql`select ops.report_volume('Bad Name', 0)`.execute(db)),
      ),
    ).rejects.toThrow();
  });
});
