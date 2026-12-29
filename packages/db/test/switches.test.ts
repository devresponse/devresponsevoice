// Dead man's switches (src/switches.ts; migration 20261210050000): a report saves the newest age and
// the database's time, the roles that may report, and a report that can't be saved.

import { DEAD_MANS_SWITCH_NAMES, type DeadMansSwitchName } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import pg from 'pg';
import { createDatabase } from '../src/database.ts';
import { readDeadMansSwitches, reportDeadMansSwitch } from '../src/switches.ts';
import { inModule, withOrg, withPlatform } from '../src/transactions.ts';
import { useTestDatabase } from './harness.ts';

const database = useTestDatabase();

async function rows() {
  return readDeadMansSwitches(database.db);
}

describe("dead man's switches", () => {
  it('saves a beat, then each newer report over it, timed by the database', async () => {
    expect(await reportDeadMansSwitch(database.db, 'lease_sweeper')).toBe(true);
    const [first] = await rows();
    expect(first).toMatchObject({ name: 'lease_sweeper', ageMs: 0 });
    expect(first?.sinceMs).toBeGreaterThanOrEqual(0);
    expect(first?.sinceMs).toBeLessThan(60_000);

    expect(await reportDeadMansSwitch(database.db, 'lease_sweeper')).toBe(true);
    expect(await reportDeadMansSwitch(database.db, 'search_outbox', 754_321.6)).toBe(true);
    const after = await rows();
    expect(after.map((row) => [row.name, row.ageMs])).toEqual([
      ['lease_sweeper', 0],
      ['search_outbox', 754_322],
    ]);
    expect(after[0]?.reportedAt.getTime()).toBeGreaterThanOrEqual(first?.reportedAt.getTime() ?? 0);
  });

  it('counts a negative age as 0', async () => {
    expect(await reportDeadMansSwitch(database.db, 'queued_document', -250)).toBe(true);
    const row = (await rows()).find((r) => r.name === 'queued_document');
    expect(row?.ageMs).toBe(0);
  });

  it('refuses a name the contracts do not list, and an age that is not a number', async () => {
    await expect(reportDeadMansSwitch(database.db, 'nightly_jog' as DeadMansSwitchName)).rejects.toThrow(TypeError);
    await expect(reportDeadMansSwitch(database.db, 'backups', Number.NaN)).rejects.toThrow(TypeError);
    await expect(reportDeadMansSwitch(database.db, 'backups', Number.POSITIVE_INFINITY)).rejects.toThrow(TypeError);
    expect((await rows()).some((row) => row.name === 'backups')).toBe(false);
  });

  it('accepts every name in the contracts', async () => {
    for (const name of DEAD_MANS_SWITCH_NAMES) expect(await reportDeadMansSwitch(database.db, name, 1)).toBe(true);
    expect((await rows()).map((row) => row.name).sort()).toEqual([...DEAD_MANS_SWITCH_NAMES].sort());
  });

  it('keeps the table from an organization, and lets the platform and the owner report by SQL', async () => {
    await database.seedOrg('org_switch_test');
    await expect(
      withOrg(database.db, 'org_switch_test', (tx) =>
        inModule(tx, 'ops', (db) => sql`select ops.report_switch('backups', 5)`.execute(db)),
      ),
    ).rejects.toThrow();
    await expect(
      withOrg(database.db, 'org_switch_test', (tx) =>
        inModule(tx, 'ops', (db) => sql`select * from ops.dead_mans_switches`.execute(db)),
      ),
    ).rejects.toThrow();
    // The Postgres image's backup loop reports by psql, as the database's owner, outside withPlatform.
    const owner = new pg.Client({ connectionString: database.adminUrl });
    await owner.connect();
    try {
      await owner.query("select ops.report_switch('backups', 86400000)");
    } finally {
      await owner.end();
    }
    const backups = (await rows()).find((row) => row.name === 'backups');
    expect(backups?.ageMs).toBe(86_400_000);
    // A name the table's check refuses fails at the database too.
    await expect(
      withPlatform(database.db, (tx) =>
        inModule(tx, 'ops', (db) => sql`select ops.report_switch('Bad Name', 0)`.execute(db)),
      ),
    ).rejects.toThrow();
  });

  it('resolves false, without throwing, when the database cannot be reached', async () => {
    const unreachable = createDatabase({
      connectionString: 'postgres://voice@127.0.0.1:1/voice',
      max: 2,
      applicationName: 'voice-switch-test',
    });
    try {
      expect(await reportDeadMansSwitch(unreachable, 'job_queue', 10)).toBe(false);
    } finally {
      await unreachable.destroy();
    }
  });
});
