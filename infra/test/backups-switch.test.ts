// The `backups` dead man's switch (design 13.4; contracts DEAD_MANS_SWITCHES.backups): the SQL the
// backup loop runs after a base backup and its delete (infra/postgres/voice-backups-switch.sql), run
// here as the loop runs it, as the database's owner with WAL-G's detailed list, against the migrated
// database. The drill (src/drill.ts) runs the same file inside the image, with WAL-G's real output.
import { readFileSync } from 'node:fs';
import { createDatabase, readDeadMansSwitches } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { describe, expect, it } from '@devresponse/voice-testing';
import { type Kysely, sql } from 'kysely';

const database = useTestDatabase();

const script = readFileSync(new URL('../postgres/voice-backups-switch.sql', import.meta.url), 'utf8');
const parts = script.split(":'list'");
const DAY_MS = 86_400_000;

// One entry of `wal-g backup-list --json --detail`, as WAL-G 3.0.11 printed it in the drill.
const LISTED = {
  backup_name: 'base_000000010000000000000003',
  time: '2026-12-09T10:22:33Z',
  wal_file_name: '000000010000000000000003',
  storage_name: 'default',
  start_time: '2026-12-09T10:22:32.100004Z',
  finish_time: '2026-12-09T10:22:33.437019Z',
  date_fmt: '%Y-%m-%dT%H:%M:%S.%fZ',
  hostname: 'a10040f5fe43',
  data_dir: '/var/lib/postgresql/18/docker',
  pg_version: 180007,
  start_lsn: 50331688,
  finish_lsn: 50331936,
  is_permanent: false,
  system_identifier: 7717247686247608,
  uncompressed_size: 32108625,
  compressed_size: 5899617,
};

function backup(startedDaysAgo: number, permanent = false): typeof LISTED {
  const started = new Date(Date.now() - startedDaysAgo * DAY_MS);
  return {
    ...LISTED,
    start_time: started.toISOString(),
    finish_time: new Date(started.getTime() + 60_000).toISOString(),
    is_permanent: permanent,
  };
}

/**
 * Runs `work` on a connection as the database's owner, the backup loop's role: the admin in the test
 * harness, not the app's login, which owns nothing (db/README.md, "The app login").
 */
async function asOwner<T>(work: (owner: Kysely<unknown>) => Promise<T>): Promise<T> {
  const owner = createDatabase<unknown>({
    connectionString: database.adminUrl,
    max: 2,
    applicationName: 'voice-infra-owner',
  });
  try {
    return await owner.connection().execute(work);
  } finally {
    await owner.destroy();
  }
}

/** Runs the script as the loop does, as the owner (SET ROLE NONE leaves the pool's voice_none). */
async function runSwitch(list: string): Promise<number[]> {
  return asOwner(async (owner) => {
    await sql`SET ROLE NONE`.execute(owner);
    try {
      const { rows } = await sql<{
        age_ms: string;
      }>`${sql.raw(parts[0] ?? '')}${list}${sql.raw(parts[1] ?? '')}`.execute(owner);
      return rows.map((row) => Number(row.age_ms));
    } finally {
      await sql`SET ROLE voice_none`.execute(owner);
    }
  });
}

async function reported(): Promise<{ ageMs: number; reportedAt: Date } | undefined> {
  return (await readDeadMansSwitches(database.db)).find((r) => r.name === 'backups');
}

describe("the backups dead man's switch (13.4)", () => {
  it('reads the list once, as a psql variable', () => {
    expect(parts).toHaveLength(2);
  });

  it('reports the age of the oldest base backup kept, from its start, by the database clock', async () => {
    await database.ready();
    const list = [backup(0.5), backup(31.25), backup(15)];
    const [age] = await runSwitch(JSON.stringify(list));
    expect(Math.abs((age ?? 0) - 31.25 * DAY_MS)).toBeLessThan(5_000);
    const saved = await reported();
    expect(saved?.ageMs).toBe(age);
  });

  it('leaves out a backup an operator kept under a legal hold', async () => {
    await database.ready();
    const [age] = await runSwitch(JSON.stringify([backup(90, true), backup(20), backup(1)]));
    expect(Math.abs((age ?? 0) - 20 * DAY_MS)).toBeLessThan(5_000);
  });

  it('reports nothing when no backup counts', async () => {
    await database.ready();
    const before = await reported();
    expect(await runSwitch('[]')).toEqual([]);
    expect(await runSwitch(JSON.stringify([backup(40, true)]))).toEqual([]);
    expect((await reported())?.reportedAt).toEqual(before?.reportedAt);
  });

  it('fails, reporting nothing, on a list it cannot read', async () => {
    await database.ready();
    const before = await reported();
    await expect(runSwitch('WAL-G said something else')).rejects.toThrow();
    await expect(runSwitch(JSON.stringify([{ ...backup(1), start_time: 'not a time' }]))).rejects.toThrow();
    expect((await reported())?.reportedAt).toEqual(before?.reportedAt);
  });
});
