// The database volume's report (docs/briefs/QUESTIONS.md Q44; contracts DATABASE_VOLUME): the
// backup loop's `report_volume` (infra/postgres/voice-backup.sh), run by sh with a fake du and psql
// that record what they were given, and the SQL it sends (voice-volume-report.sql), run here as psql
// would run it, as the database's owner, against the migrated database. The drill (src/drill.ts) runs
// the loop inside the image with the real ones.

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATABASE_VOLUME } from '@devresponse/voice-contracts';
import { createDatabase, readVolumeReports } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { describe, expect, it } from '@devresponse/voice-testing';
import { type Kysely, sql } from 'kysely';

const database = useTestDatabase();

const loop = readFileSync(new URL('../postgres/voice-backup.sh', import.meta.url), 'utf8');
const script = readFileSync(new URL('../postgres/voice-volume-report.sql', import.meta.url), 'utf8');

/** The loop's `report_volume` function, as written there. */
function reportVolumeFunction(): string {
  const start = loop.indexOf('report_volume() {');
  const end = loop.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error('voice-backup.sh has no report_volume function');
  return loop.slice(start, end + 2);
}

interface Run {
  status: number | null;
  /** psql's arguments, one per line, or null when it wasn't called. */
  psql: string[] | null;
}

/** Runs `report_volume` with a du that prints `du` (or fails) and a psql that records its arguments. */
function runReportVolume(options: { du: string | null; size?: string; psqlFails?: boolean }): Run {
  const dir = mkdtempSync(join(tmpdir(), 'voice-volume-'));
  try {
    const bin = join(dir, 'bin');
    spawnSync('mkdir', [bin]);
    const du = options.du === null ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\nprintf '%s\\t%s\\n' '${options.du}' "$3"\n`;
    writeFileSync(join(bin, 'du'), du);
    writeFileSync(
      join(bin, 'psql'),
      `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done > '${join(dir, 'psql.args')}'\nexit ${options.psqlFails ? 1 : 0}\n`,
    );
    chmodSync(join(bin, 'du'), 0o755);
    chmodSync(join(bin, 'psql'), 0o755);
    const env: Record<string, string> = { PATH: `${bin}:/usr/bin:/bin` };
    if (options.size !== undefined) env.VOICE_VOLUME_BYTES = options.size;
    const result = spawnSync('sh', ['-c', `set -u\n${reportVolumeFunction()}\nreport_volume`], {
      env,
      encoding: 'utf8',
    });
    let psql: string[] | null = null;
    try {
      psql = readFileSync(join(dir, 'psql.args'), 'utf8').trimEnd().split('\n');
    } catch {
      psql = null;
    }
    return { status: result.status, psql };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** psql's `-v name=value` arguments. */
function variables(args: string[] | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [i, arg] of (args ?? []).entries()) {
    if (arg !== '-v') continue;
    const [name, ...value] = (args?.[i + 1] ?? '').split('=');
    if (name !== undefined) out[name] = value.join('=');
  }
  return out;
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

/** Runs the SQL as psql does with `-v used=… -v size=…`, as the owner, the backup loop's role. */
async function runScript(used: string, size: string): Promise<void> {
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const statement = script.replaceAll(":'used'", quote(used)).replaceAll(":'size'", quote(size));
  await asOwner(async (owner) => {
    await sql`SET ROLE NONE`.execute(owner);
    try {
      await sql.raw(statement).execute(owner);
    } finally {
      await sql`SET ROLE voice_none`.execute(owner);
    }
  });
}

describe("the backup loop's volume report (Q44)", () => {
  it('sends what the files under the mount take and VOICE_VOLUME_BYTES, as the superuser, to the voice database', () => {
    const run = runReportVolume({ du: '41000000000', size: '50000000000' });
    expect(run.status).toBe(0);
    expect(variables(run.psql)).toMatchObject({ used: '41000000000', size: '50000000000', ON_ERROR_STOP: '1' });
    expect(run.psql).toContain('/usr/local/share/voice/voice-volume-report.sql');
    expect(run.psql?.slice(run.psql.indexOf('-d'), run.psql.indexOf('-d') + 2)).toEqual(['-d', 'voice']);
    expect(loop).toContain('du -sxB1 /var/lib/postgresql');
  });

  it('sends the size empty when VOICE_VOLUME_BYTES is unset, not a whole number of bytes, or too long', () => {
    for (const size of [undefined, '', '50GB', '5e10', '-1', '1234567890123456789']) {
      const run = runReportVolume({ du: '1000', ...(size === undefined ? {} : { size }) });
      expect({ size, status: run.status, sent: variables(run.psql).size }).toEqual({ size, status: 0, sent: '' });
    }
  });

  it('reports nothing, and fails, when du gives no number or psql fails', () => {
    expect(runReportVolume({ du: null, size: '50000000000' })).toEqual({ status: 1, psql: null });
    expect(runReportVolume({ du: 'n/a', size: '50000000000' })).toEqual({ status: 1, psql: null });
    expect(runReportVolume({ du: '1000', size: '50000000000', psqlFails: true }).status).toBe(1);
  });

  it('runs every round, before the backup check, and logs a report it could not send', () => {
    expect(loop).toMatch(/while true; do\n\s+report_volume \|\| echo "voice-backup: could not report/);
  });
});

describe('voice-volume-report.sql (Q44)', () => {
  it("saves the report under the contracts' volume name, with the size, or null for an empty one", async () => {
    expect(DATABASE_VOLUME.owner).toBe('W1-INFRA');
    await runScript('41000000000', '50000000000');
    let reports = await readVolumeReports(database.db);
    expect(reports.map((r) => [r.volume, r.usedBytes, r.sizeBytes])).toEqual([
      [DATABASE_VOLUME.volume, 41_000_000_000, 50_000_000_000],
    ]);
    await runScript('42000000000', '');
    reports = await readVolumeReports(database.db);
    expect(reports.map((r) => [r.volume, r.usedBytes, r.sizeBytes])).toEqual([
      [DATABASE_VOLUME.volume, 42_000_000_000, null],
    ]);
  });
});
