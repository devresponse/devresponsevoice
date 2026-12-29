// The restore drill, locally (design NF-17; card W1-INFRA's done check, run here against an
// S3-compatible store in a container until the staging accounts exist, infra/runbook.md "Drill").
//
//   docker build -f infra/postgres/Dockerfile -t voice-postgres:local .
//   bun infra/src/drill.ts              (or: node infra/src/drill.ts)
//
// It starts an S3-compatible store and Voice's Postgres image with archiving on, takes a base backup,
// checks the backup loop's report of the `backups` dead man's switch (13.4), writes rows and
// deletions on both sides of a chosen minute, stops the server, restores a new one to that minute
// from the backups, replays the deletions logged after it, and checks every step. It needs
// Docker and gpg on the computer, and nothing else: the keys are made up for the run and thrown away.
//
// Images, overridable: VOICE_POSTGRES_IMAGE, DRILL_S3_IMAGE, DRILL_RCLONE_IMAGE.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type DeletionRecord, deletionLogEntry, deletionLogKey } from '@devresponse/voice-contracts';
import { createDatabase, inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { readDeletionLog, replayFrom } from './deletion-log.ts';
import { directoryLogSource } from './dir-store.ts';
import { replayDeletions } from './replay.ts';

const IMAGES = {
  postgres: process.env.VOICE_POSTGRES_IMAGE ?? 'voice-postgres:local',
  s3:
    process.env.DRILL_S3_IMAGE ??
    'chrislusf/seaweedfs@sha256:ac75168c58bd25cb9a01ae7e41647373c53a20894ed5696f3aa2d17f12a29e6f',
  rclone:
    process.env.DRILL_RCLONE_IMAGE ??
    'rclone/rclone@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466',
};
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const RUN = `voice-drill-${process.pid}`;
const NET = RUN;
const S3 = `${RUN}-s3`;
const BACKUPS = 's3://voice-backups/walg';
const RESTORED = 's3://voice-backups/walg-restored';
// Made-up credentials for a store that lives only during the run.
const S3_ENV = [`AWS_ENDPOINT=http://${S3}:8333`, 'AWS_ACCESS_KEY_ID=drill', 'AWS_SECRET_ACCESS_KEY=drill'];
const VOICE_PASSWORD = 'drill-only';

function log(step: string): void {
  process.stdout.write(`[drill ${new Date().toISOString()}] ${step}\n`);
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function until<T>(what: string, seconds: number, probe: () => T | null | Promise<T | null>): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    try {
      const value = await probe();
      if (value !== null && value !== false) return value;
    } catch (error) {
      if (error instanceof Error && error.message.endsWith(' stopped')) throw error;
      // not yet
    }
    if (Date.now() > end) throw new Error(`timed out after ${seconds} s waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** rclone in a container, as the runbook uses it against R2; `mount` shares a host folder as /log. */
function rclone(args: string[], mount?: string): string {
  return docker(
    'run',
    '--rm',
    '--network',
    NET,
    '-e',
    'RCLONE_CONFIG_S3_TYPE=s3',
    '-e',
    'RCLONE_CONFIG_S3_PROVIDER=Other',
    '-e',
    `RCLONE_CONFIG_S3_ENDPOINT=http://${S3}:8333`,
    '-e',
    'RCLONE_CONFIG_S3_ACCESS_KEY_ID=drill',
    '-e',
    'RCLONE_CONFIG_S3_SECRET_ACCESS_KEY=drill',
    ...(mount ? ['-v', `${mount}:/log`] : []),
    IMAGES.rclone,
    ...args,
  );
}

function pgpKeys(dir: string): { publicKey: string; privateKey: string } {
  const home = join(dir, 'gnupg');
  mkdirSync(home, { mode: 0o700 });
  const env = { ...process.env, GNUPGHOME: home };
  const gpg = (...args: string[]) =>
    execFileSync('gpg', ['--batch', '--pinentry-mode', 'loopback', '--passphrase', '', ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  gpg('--quick-gen-key', 'Voice restore drill <drill@example.invalid>', 'rsa3072', 'sign', 'never');
  const fpr = /^fpr:+([0-9A-F]{40}):/m.exec(gpg('--list-keys', '--with-colons'))?.[1];
  if (!fpr) throw new Error('gpg made no key');
  gpg('--quick-add-key', fpr, 'rsa3072', 'encr', 'never');
  return { publicKey: gpg('--armor', '--export'), privateKey: gpg('--armor', '--export-secret-keys') };
}

function startPostgres(name: string, env: string[]): string {
  docker(
    'run',
    '-d',
    '--name',
    name,
    '--network',
    NET,
    '-p',
    '127.0.0.1::5432',
    '-e',
    'POSTGRES_PASSWORD=drill-only',
    '-e',
    `VOICE_DB_PASSWORD=${VOICE_PASSWORD}`,
    '-e',
    'VOICE_BACKUP_CHECK_SECONDS=2',
    ...S3_ENV.flatMap((e) => ['-e', e]),
    ...env.flatMap((e) => ['-e', e]),
    IMAGES.postgres,
  );
  const port = docker('port', name, '5432/tcp').split('\n')[0]?.split(':').pop();
  return `postgres://voice:${VOICE_PASSWORD}@127.0.0.1:${port}/voice`;
}

function psql(name: string, query: string): string {
  return docker('exec', name, 'psql', '-U', 'postgres', '-d', 'voice', '-Atc', query);
}

async function waitReady(name: string): Promise<void> {
  await until(`${name} to accept connections`, 180, () => {
    if (docker('inspect', '-f', '{{.State.Running}}', name) !== 'true') throw new Error(`${name} stopped`);
    return psql(name, 'SELECT NOT pg_is_in_recovery()') === 't' ? true : null;
  });
}

function backups(name: string, prefix: string): string[] {
  return docker('exec', '-e', `WALG_S3_PREFIX=${prefix}`, name, 'wal-g', 'backup-list')
    .split('\n')
    .filter((line) => line.startsWith('base_'));
}

interface ListedBackup {
  backup_name: string;
  start_time: string;
  is_permanent: boolean;
}

/** WAL-G's detailed list, oldest first: what the backup loop's report reads. */
function listed(name: string, prefix: string): ListedBackup[] {
  const list = JSON.parse(
    docker('exec', '-e', `WALG_S3_PREFIX=${prefix}`, name, 'wal-g', 'backup-list', '--json', '--detail'),
  ) as ListedBackup[];
  return list.sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
}

/** Both of the container's log streams: the backup loop writes to stderr. */
function containerLogs(name: string): string {
  const result = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
  return `${result.stdout}${result.stderr}`;
}

/** The newest report of the backups switch, as the superuser reads it, or null before the first. */
function backupsSwitch(name: string): { ageMs: number; reportedAt: string } | null {
  const row = psql(name, "SELECT age_ms || '|' || reported_at FROM ops.dead_mans_switches WHERE name = 'backups'");
  if (row === '') return null;
  const [age, at] = row.split('|');
  return { ageMs: Number(age), reportedAt: at ?? '' };
}

/** True when the report's age is its time less the start of `backup`, to the millisecond. */
function ageMatches(name: string, backup: ListedBackup): boolean {
  return (
    psql(
      name,
      `SELECT age_ms = round(extract(epoch FROM reported_at - '${backup.start_time}'::timestamptz) * 1000)::bigint
         FROM ops.dead_mans_switches WHERE name = 'backups'`,
    ) === 't'
  );
}

/** Makes the backup loop take its next round now instead of in a day. */
async function nextRound(name: string, prefix: string): Promise<ListedBackup[]> {
  const before = listed(name, prefix).length;
  const reported = backupsSwitch(name)?.reportedAt ?? null;
  docker('exec', name, 'rm', '-f', '/var/lib/postgresql/voice/last-backup');
  await until('the next base backup and its report', 120, () => {
    const now = backupsSwitch(name);
    return listed(name, prefix).length > before && now !== null && now.reportedAt !== reported ? true : null;
  });
  return listed(name, prefix);
}

/** Writes a deletion as the core module's org API does: `stores` keyed `<store>:<adapter>`, each with its place. */
async function insertDeletion(db: Kysely<VoiceDatabase>, record: DeletionRecord): Promise<void> {
  const stores = Object.fromEntries(
    record.stores.map((store, seq) => [`${store.store}:${store.adapter}`, { ...store, seq }]),
  );
  await withPlatform(db, (handle) =>
    inModule(handle, 'core', async (tx) => {
      await sql`
        INSERT INTO core.deletions (id, org_id, subject, subject_id, actor, status, requested_at, verified_at, stores)
        VALUES (${record.id}, ${record.org_id}, ${record.subject}, ${record.subject_id}, ${record.actor},
                ${record.status}, ${record.requested_at}::timestamptz, ${record.verified_at}::timestamptz,
                ${JSON.stringify(stores)}::jsonb)`.execute(tx);
    }),
  );
}

async function insertOrg(db: Kysely<VoiceDatabase>, id: string): Promise<void> {
  await withPlatform(db, (handle) =>
    inModule(handle, 'core', async (tx) => {
      await sql`INSERT INTO core.orgs (id, name, timezone, locale) VALUES (${id}, ${id}, 'America/Toronto', 'en')`.execute(
        tx,
      );
    }),
  );
}

function writeLog(dir: string, record: DeletionRecord, at: Date): void {
  const key = deletionLogKey(record, at);
  mkdirSync(join(dir, dirname(key)), { recursive: true });
  writeFileSync(join(dir, key), deletionLogEntry(record, at));
}

function migrate(url: string): void {
  const result = spawnSync(process.execPath, [join(REPO, 'packages/db/src/cli.ts'), 'migrate'], {
    env: { ...process.env, DATABASE_URL: url },
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`migrations failed: ${result.stderr}`);
}

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`drill check failed: ${what}`);
  log(`ok: ${what}`);
}

const work = mkdtempSync(join(tmpdir(), 'voice-drill-'));
const written = join(work, 'log-written');
const copied = join(work, 'log-copy');
mkdirSync(written);
mkdirSync(copied);
const containers: string[] = [];
let failed = false;
try {
  log(`images: ${JSON.stringify(IMAGES)}`);
  const keys = pgpKeys(work);
  docker('network', 'create', NET);
  docker('run', '-d', '--name', S3, '--network', NET, IMAGES.s3, 'server', '-s3', '-s3.port=8333', '-dir=/data');
  containers.push(S3);
  await until('the S3 store', 60, () => {
    rclone(['mkdir', 's3:voice-backups']);
    rclone(['mkdir', 's3:voice-deletion-log']);
    return true;
  });

  log('1. Postgres with archiving on; the first base backup');
  const first = `${RUN}-pg1`;
  containers.push(first);
  const url1 = startPostgres(first, [`WALG_S3_PREFIX=${BACKUPS}`, `WALG_PGP_KEY=${keys.publicKey}`]);
  await waitReady(first);
  await until('the first base backup', 120, () => (backups(first, BACKUPS).length > 0 ? true : null));
  check(psql(first, "SELECT current_setting('archive_timeout')") === '1min', 'archive_timeout is 1 minute (NF-17)');
  check(
    psql(first, "SELECT rolsuper::text FROM pg_roles WHERE rolname = 'voice'") === 'false',
    'the services log in as voice, not a superuser',
  );
  // The first round ran before any migration made ops.report_switch: wait for its report
  // to be tried before migrating, so the order is certain.
  await until("the first round's report of the backups switch", 60, () =>
    containerLogs(first).includes('backups switch') ? true : null,
  );
  check(
    containerLogs(first).includes('voice-backup: could not report the backups switch'),
    'a report before the first migration fails, and the loop logs it',
  );
  migrate(url1);
  check(psql(first, "SELECT count(*) FROM pg_extension WHERE extname = 'vector'") === '1', 'pgvector is installed');

  log("2. The backups dead man's switch (13.4)");
  const two = await nextRound(first, BACKUPS);
  check(two.length === 2 && two[0] !== undefined, 'the loop went on after the failed report and took the next backup');
  check(
    ageMatches(first, two[0] as ListedBackup) && (backupsSwitch(first)?.ageMs ?? 0) > 0,
    'it reports the age of the oldest base backup kept, from its start, by the database clock',
  );
  check(
    containerLogs(first).includes('voice-backup: reported the backups switch'),
    'the loop logs the age it reported',
  );
  const held = two[0] as ListedBackup;
  docker('exec', first, 'wal-g', 'backup-mark', held.backup_name);
  const three = await nextRound(first, BACKUPS);
  check(
    three.find((b) => b.backup_name === held.backup_name)?.is_permanent === true,
    'a legal hold marks a backup permanent',
  );
  check(
    ageMatches(first, three[1] as ListedBackup),
    'a backup under a legal hold does not count: the age is the oldest of the others',
  );

  const db1 = createDatabase({ connectionString: url1 });
  log('3. Rows and a deletion before the chosen minute');
  await insertOrg(db1, 'org_before');
  const before: DeletionRecord = {
    id: 'del_before',
    org_id: 'org_before',
    subject: 'knowledge_document',
    subject_id: 'doc_before',
    actor: 'usr_drill',
    status: 'running',
    requested_at: new Date().toISOString(),
    verified_at: null,
    stores: [],
  };
  await insertDeletion(db1, before);
  writeLog(written, before, new Date());

  // The chosen minute: the next whole minute. Everything above happened before it.
  const target = new Date(Math.ceil((Date.now() + 1000) / 60_000) * 60_000);
  log(`4. Waiting for the chosen minute, ${target.toISOString()}`);
  await new Promise((resolve) => setTimeout(resolve, target.getTime() - Date.now() + 1500));

  log('5. Rows and a deletion after it');
  await insertOrg(db1, 'org_after');
  const after: DeletionRecord = {
    id: 'del_after',
    org_id: 'org_before',
    subject: 'knowledge_document',
    subject_id: 'doc_after',
    actor: 'usr_drill',
    status: 'running',
    requested_at: new Date().toISOString(),
    verified_at: null,
    stores: [],
  };
  await insertDeletion(db1, after);
  writeLog(written, after, new Date());
  await db1.destroy();
  rclone(['copy', '/log', 's3:voice-deletion-log'], written);

  log('6. The old server stops; its last WAL segment is archived on the way down');
  psql(first, 'SELECT pg_switch_wal()');
  docker('stop', '-t', '60', first);

  log('7. A new server restores to the chosen minute');
  const second = `${RUN}-pg2`;
  containers.push(second);
  const minute = target.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const url2 = startPostgres(second, [
    `RESTORE_TARGET_TIME=${minute}`,
    `RESTORE_FROM_PREFIX=${BACKUPS}`,
    `WALG_S3_PREFIX=${RESTORED}`,
    `WALG_PGP_KEY=${keys.privateKey}`,
  ]);
  await waitReady(second);
  check(
    psql(second, "SELECT count(*) FROM core.orgs WHERE id = 'org_before'") === '1',
    'a row written before the minute is back',
  );
  check(
    psql(second, "SELECT count(*) FROM core.orgs WHERE id = 'org_after'") === '0',
    'a row written after the minute is not',
  );
  check(
    psql(second, "SELECT count(*) FROM core.deletions WHERE id = 'del_after'") === '0',
    'the restore rewound the later deletion',
  );

  log('8. The deletion log is copied down and replayed');
  rclone(['copy', 's3:voice-deletion-log', '/log'], copied);
  const entries = await readDeletionLog(directoryLogSource(copied), replayFrom(target));
  check(
    entries.map((e) => e.record.id).join() === 'del_before,del_after',
    'the log from 10 minutes before the minute holds both deletions, oldest first',
  );
  const db2 = createDatabase({ connectionString: url2 });
  const dry = await replayDeletions(db2, entries, { apply: false });
  check(
    dry.inserted.join() === 'del_after' &&
      psql(second, "SELECT count(*) FROM core.deletions WHERE id = 'del_after'") === '0',
    'a dry run writes nothing',
  );
  const report = await replayDeletions(db2, entries, { apply: true });
  await db2.destroy();
  log(`replay: ${JSON.stringify(report)}`);
  check(
    psql(second, "SELECT status FROM core.deletions WHERE id = 'del_after'") === 'running',
    'the later deletion is requested again',
  );
  check(
    psql(second, "SELECT status FROM core.deletions WHERE id = 'del_before'") === 'running',
    'the earlier deletion, replayed again, is running too',
  );

  log('9. The restored server archives to its own prefix, takes a new base backup and reports it');
  await until('a base backup of the restored server', 120, () => (backups(second, RESTORED).length > 0 ? true : null));
  check(backups(second, RESTORED).length > 0, 'the restored server is backed up');
  const restoredOwn = listed(second, RESTORED);
  await until("the restored server's report of the backups switch", 60, () =>
    ageMatches(second, restoredOwn[0] as ListedBackup) ? true : null,
  );
  check(
    ageMatches(second, restoredOwn[0] as ListedBackup),
    'the restored server reports the backups switch for its own backups',
  );
  log('drill passed');
} catch (error) {
  failed = true;
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  for (const name of containers.filter((c) => c !== S3)) {
    process.stderr.write(`--- logs of ${name}\n`);
    const logs = spawnSync('docker', ['logs', '--tail', '40', name], { encoding: 'utf8' });
    process.stderr.write(`${logs.stdout}${logs.stderr}`);
  }
} finally {
  spawnSync('docker', ['rm', '-f', ...containers]);
  spawnSync('docker', ['network', 'rm', NET]);
  rmSync(work, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
