// Fills a separate Voice database with made-up organizations and text conversations, to see how
// Postgres and Voice behave at size (docs/load-data.md is the guide). The commands:
//
//   plan      what a load would write, the disk it needs and what is free; writes nothing
//   run       creates the database if needed, brings its tables up to date, and loads. A load that was
//             stopped goes on where it was; after a finished one, `run` adds another beside it
//   status    the loads in the database, how far each is, and the size of every table
//   measure   times the inbox's own questions on a very busy, a large and a small organization
//   drop      deletes the database
//
// It works only on databases it made itself: their name starts with `voice_load` and they hold its
// `voice_load` schema. Voice's own database is never touched, because Voice's jobs would take the
// made-up organizations for real ones (the organization sync asks AUTH about each every 5 minutes).

import { createDatabase, discoverMigrations, inModule, migrate, withOrg } from '@devresponse/voice-db';
import { type Kysely, sql, type Transaction } from 'kysely';
import { BATCH_ORGS, batchShares, conversationsOf, estimatedBytes, type LoadSize, loadSize } from './shape.ts';
import {
  BATCH_SETTINGS,
  BATCH_STATEMENTS,
  BOOKKEEPING,
  EARLIER_ORG_IDS,
  LOAD_MONTHS,
  LOADED_TABLES,
} from './statements.ts';

// biome-ignore lint/suspicious/noExplicitAny: the tool's own tables are in no generated type.
type Db = Kysely<any>;
// biome-ignore lint/suspicious/noExplicitAny: as above.
type Trx = Transaction<any>;

/** AlloPages' local Postgres, as its compose.yaml publishes it. LOAD_SERVER_URL or --server names another. */
export const DEFAULT_SERVER = 'postgres://postgres:allopages@localhost:5418/postgres';
export const DEFAULT_DATABASE = 'voice_load';
export const DEFAULT_ORGS = 1_000_000;
export const DEFAULT_ITEMS = 50_000_000;

export interface LoadContext {
  /** A superuser's address of the Postgres server; its database is only used to create and drop others. */
  server: string;
  database: string;
  allowRemote: boolean;
  log: (line: string) => void;
  now: () => Date;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Refuses what the tool must never work on. Returns the address of the load's own database. */
export function loadUrl(context: Pick<LoadContext, 'server' | 'database' | 'allowRemote'>): string {
  let url: URL;
  try {
    url = new URL(context.server);
  } catch {
    throw new Error('--server is an address such as postgres://postgres:<password>@localhost:5418/postgres');
  }
  if (!LOCAL_HOSTS.has(url.hostname) && !context.allowRemote) {
    throw new Error(
      `${url.hostname} is not this computer. A load fills the disk of its server: add --allow-remote only for a server made for this`,
    );
  }
  if (!/^voice_load(_[a-z0-9]{1,30})?$/.test(context.database)) {
    throw new Error('--database is voice_load, or voice_load_ and a word such as voice_load_small');
  }
  url.pathname = `/${context.database}`;
  return url.toString();
}

const count = (value: number | bigint): string => value.toLocaleString('en-US');
export function bytes(value: number): string {
  return value >= 1e9 ? `${(value / 1e9).toFixed(1)} GB` : `${(value / 1e6).toFixed(0)} MB`;
}
export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

async function withDatabase<T>(url: string, max: number, work: (db: Db) => Promise<T>): Promise<T> {
  // `pooled` leaves out the role every connection of the app starts in: a new server has no such role yet.
  const db = createDatabase({
    connectionString: url,
    max,
    pooled: true,
    applicationName: 'voice-load',
  }) as unknown as Db;
  try {
    return await work(db);
  } finally {
    await db.destroy();
  }
}

/** Runs `work` as the login itself, whatever role it starts in. */
const asOwner = <T>(db: Db, work: (trx: Trx) => Promise<T>): Promise<T> =>
  db.transaction().execute(async (trx) => {
    await sql`SET LOCAL ROLE NONE`.execute(trx);
    return work(trx);
  });

/** Runs one statement that can't run in a transaction, such as CREATE DATABASE or VACUUM. */
const alone = (db: Db, statement: string): Promise<void> =>
  db.connection().execute(async (connection) => {
    await sql`SET ROLE NONE`.execute(connection);
    try {
      await sql.raw(statement).execute(connection);
    } finally {
      await sql`RESET ROLE`.execute(connection);
    }
  });

async function exists(context: LoadContext): Promise<boolean> {
  loadUrl(context);
  return withDatabase(context.server, 2, (db) =>
    asOwner(db, async (trx) => {
      const { rows } = await sql<{ superuser: boolean; found: boolean }>`
        SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
          EXISTS (SELECT 1 FROM pg_database WHERE datname = ${context.database}) AS found`.execute(trx);
      if (rows[0]?.superuser !== true) throw new Error('--server must sign in as a superuser, such as postgres');
      return rows[0].found;
    }),
  );
}

async function ours(db: Db): Promise<boolean> {
  const { rows } = await asOwner(db, (trx) =>
    sql<{ ours: boolean }>`SELECT to_regclass('voice_load.runs') IS NOT NULL AS ours`.execute(trx),
  );
  if (rows[0]?.ours !== true) return false;
  await asOwner(db, async (trx) => {
    const { rows: known } = await sql<{ known: boolean }>`
      SELECT to_regprocedure('voice_load.org_id(integer, integer)') IS NOT NULL AS known`.execute(trx);
    if (known[0]?.known !== true) await sql.raw(EARLIER_ORG_IDS).execute(trx);
  });
  return true;
}

/** Bytes free where the server keeps its data, or null when it can't say (Windows, a managed server). */
async function freeBytes(context: LoadContext): Promise<number | null> {
  try {
    return await withDatabase(context.server, 2, (db) =>
      asOwner(db, async (trx) => {
        await sql`CREATE TEMP TABLE load_disk (line text) ON COMMIT DROP`.execute(trx);
        await sql.raw(`COPY load_disk FROM PROGRAM 'df -Pk "$PGDATA" | tail -n 1'`).execute(trx);
        const { rows } = await sql<{ line: string }>`SELECT line FROM load_disk`.execute(trx);
        const free = Number(rows[0]?.line.trim().split(/\s+/)[3]);
        return Number.isFinite(free) && free > 0 ? free * 1024 : null;
      }),
    );
  } catch {
    return null;
  }
}

function describe(context: LoadContext, size: LoadSize, free: number | null): void {
  const { log } = context;
  log(`organizations          ${count(size.orgs)}`);
  log(`text conversations     ${count(conversationsOf(size))}`);
  log(`messages               ${count(size.items)}`);
  log(`inbox records          ${count(size.items)}`);
  log(`disk it needs, about   ${bytes(estimatedBytes(size))}`);
  log(`disk free              ${free === null ? 'the server does not say: check it yourself' : bytes(free)}`);
}

export async function plan(context: LoadContext, orgs: number, items: number): Promise<void> {
  const size = loadSize(orgs, items);
  const found = await exists(context);
  describe(context, size, await freeBytes(context));
  context.log(`database               ${context.database}${found ? '' : ' (new)'}`);
}

interface RunRow {
  run: number;
  orgs: number;
  items: string;
  anchor: Date;
  finished_at: Date | null;
}

const runsOf = async (db: Db): Promise<RunRow[]> =>
  (
    await asOwner(db, (trx) =>
      sql<RunRow>`SELECT run, orgs, items, anchor, finished_at FROM voice_load.runs ORDER BY run`.execute(trx),
    )
  ).rows;

/** Adds the next load with all its batches to do. */
async function startRun(db: Db, run: number, size: LoadSize, anchor: Date): Promise<RunRow> {
  await asOwner(db, async (trx) => {
    await sql`INSERT INTO voice_load.runs (run, orgs, items, anchor) VALUES (${run}, ${size.orgs}, ${size.items}, ${anchor})`.execute(
      trx,
    );
    await sql`INSERT INTO voice_load.batches (run, first_org, last_org)
      SELECT ${run}::integer, first, least(first + ${BATCH_ORGS - 1}::integer, ${size.orgs}::integer)
      FROM generate_series(1, ${size.orgs}::integer, ${BATCH_ORGS}::integer) AS first`.execute(trx);
  });
  return { run, orgs: size.orgs, items: String(size.items), anchor, finished_at: null };
}

/** Writes the next batch nobody works on, in one transaction. Null when none is left. */
async function loadBatch(db: Db, run: RunRow, size: LoadSize): Promise<number | null> {
  return db.transaction().execute(async (trx) => {
    await sql.raw(BATCH_SETTINGS).execute(trx);
    const { rows } = await sql<{ first_org: number; last_org: number }>`
      SELECT first_org, last_org FROM voice_load.batches WHERE run = ${run.run} AND done_at IS NULL
      ORDER BY first_org LIMIT 1 FOR UPDATE SKIP LOCKED`.execute(trx);
    const batch = rows[0];
    if (batch === undefined) return null;
    const shares = batchShares(size, batch.first_org, batch.last_org);
    const anchor = run.anchor.getTime();
    for (const statement of BATCH_STATEMENTS) {
      if (statement.params === 'shares') {
        const filled = statement.text
          .replaceAll('$1', String(run.run))
          .replaceAll('$2', String(anchor))
          .replaceAll('$3', `'{${shares.map((s) => s.org)}}'`)
          .replaceAll('$4', `'{${shares.map((s) => s.before)}}'`)
          .replaceAll('$5', `'{${shares.map((s) => s.conversations)}}'`);
        await sql.raw(filled).execute(trx);
      } else {
        await sql.raw(statement.text).execute(trx);
      }
    }
    const { rows: written } = await sql<{ items: string }>`
      UPDATE voice_load.batches SET done_at = clock_timestamp(), items = (SELECT count(*) FROM load_msg)
      WHERE run = ${run.run} AND first_org = ${batch.first_org} RETURNING items`.execute(trx);
    return Number(written[0]?.items ?? 0);
  });
}

export interface RunOptions {
  orgs: number;
  items: number;
  workers: number;
  /** Goes on although the disk looks too small. */
  force: boolean;
  /** A new database starts as a copy of this one, so the load lies beside its organizations. */
  copyOf?: string;
  signal?: AbortSignal;
}

/** Returns true when the load is complete, false when it was stopped. */
export async function run(context: LoadContext, options: RunOptions): Promise<boolean> {
  const { log } = context;
  const wanted = loadSize(options.orgs, options.items);
  if (!Number.isInteger(options.workers) || options.workers < 1 || options.workers > 32) {
    throw new RangeError('--workers is a whole number from 1 to 32');
  }
  const url = loadUrl(context);
  if (!(await exists(context))) {
    // Before anything is made, so a disk too small leaves nothing behind.
    await checkDisk(context, wanted, options.force);
    if (options.copyOf !== undefined && !/^[a-z][a-z0-9_]{0,62}$/.test(options.copyOf)) {
      throw new Error('--copy-of is the name of a database, such as voice');
    }
    const from = options.copyOf === undefined ? '' : ` TEMPLATE ${options.copyOf}`;
    await withDatabase(context.server, 2, (db) => alone(db, `CREATE DATABASE ${context.database}${from}`));
    await withDatabase(url, 2, (db) => asOwner(db, (trx) => sql.raw(BOOKKEEPING).execute(trx)));
    log(`created the database ${context.database}`);
  }
  return withDatabase(url, options.workers + 1, async (db) => {
    if (!(await ours(db))) throw new Error(`${context.database} was not made by this tool, so it is left alone`);
    const applied = await migrate(url, discoverMigrations());
    if (applied.length > 0) log(`brought the tables up to date: ${applied.length} migrations`);

    const runs = await runsOf(db);
    let current = runs.find((one) => one.finished_at === null);
    if (current === undefined) {
      await checkDisk(context, wanted, options.force);
      const next = (runs.at(-1)?.run ?? 0) + 1;
      if (next > 99) throw new Error('99 loads are in this database already: drop it, or use another --database');
      current = await startRun(db, next, wanted, new Date(Math.floor(context.now().getTime() / 1000) * 1000));
      log(`load ${next} starts`);
    } else {
      log(`load ${current.run} was not finished: it goes on where it was, with its own size`);
    }
    const load = current;
    const size = loadSize(load.orgs, Number(load.items));
    describe(context, size, await freeBytes(context));

    await asOwner(db, (trx) =>
      sql`SELECT inbox.ensure_partitions((${load.anchor}::timestamptz - make_interval(months => ${LOAD_MONTHS}))::date, ${LOAD_MONTHS + 1})`.execute(
        trx,
      ),
    );
    const { rows } = await asOwner(db, (trx) =>
      sql<{
        items: string;
      }>`SELECT coalesce(sum(items), 0) AS items FROM voice_load.batches WHERE run = ${load.run}`.execute(trx),
    );
    const before = Number(rows[0]?.items ?? 0);
    let written = 0;
    const started = performance.now();
    let said = started;
    const say = (): void => {
      const elapsed = performance.now() - started;
      const left = size.items - before - written;
      log(
        `${count(before + written)} of ${count(size.items)} inbox records (${(((before + written) / size.items) * 100).toFixed(1)}%), ` +
          `${count(Math.round((written / elapsed) * 1000))} a second, about ${duration((left / written) * elapsed)} left`,
      );
    };
    // The first failure stops the others after their batch: each batch is whole or not there.
    let failed = false;
    const worker = async (): Promise<void> => {
      while (!failed && options.signal?.aborted !== true) {
        let items: number | null;
        try {
          items = await loadBatch(db, load, size);
        } catch (error) {
          failed = true;
          throw error;
        }
        if (items === null) return;
        written += items;
        if (performance.now() - said >= 15_000) {
          said = performance.now();
          say();
        }
      }
    };
    const results = await Promise.allSettled(Array.from({ length: options.workers }, worker));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure !== undefined) throw failure.reason;
    if (options.signal?.aborted === true) {
      log('stopped. Start the same command again to go on from here');
      return false;
    }
    if (written > 0) say();
    log('tidying up the tables for normal reads (VACUUM ANALYZE)');
    for (const table of LOADED_TABLES) await alone(db, `VACUUM (ANALYZE) ${table}`);
    await verify(db, load, size);
    await asOwner(db, (trx) =>
      sql`UPDATE voice_load.runs SET finished_at = now() WHERE run = ${load.run}`.execute(trx),
    );
    log(`load ${load.run} is complete after ${duration(performance.now() - started)}`);
    return true;
  });
}

async function checkDisk(context: LoadContext, size: LoadSize, force: boolean): Promise<void> {
  const free = await freeBytes(context);
  const needed = estimatedBytes(size) * 1.15;
  if (free !== null && free < needed && !force) {
    throw new Error(
      `this load needs about ${bytes(needed)} with some room to spare, and ${bytes(free)} is free. Choose a smaller --items, or add --force`,
    );
  }
}

/** Counts what a load wrote against what it should have. */
async function verify(db: Db, load: RunRow, size: LoadSize): Promise<void> {
  const range = sql`org_id IN (SELECT id FROM load_ids)`;
  const { rows } = await asOwner(db, async (trx) => {
    await sql`CREATE TEMP TABLE load_ids ON COMMIT DROP AS
      SELECT voice_load.org_id(${load.run}::integer, n) AS id FROM generate_series(1, ${load.orgs}::integer) AS n`.execute(
      trx,
    );
    await sql`ANALYZE load_ids`.execute(trx);
    return sql<Record<'orgs' | 'conversations' | 'items' | 'messages', string>>`SELECT
      (SELECT count(*) FROM core.orgs WHERE id IN (SELECT id FROM load_ids)) AS orgs,
      (SELECT count(*) FROM inbox.conversations WHERE ${range}) AS conversations,
      (SELECT count(*) FROM inbox.items WHERE ${range}) AS items,
      (SELECT count(*) FROM sms.messages WHERE ${range}) + (SELECT count(*) FROM chat.messages WHERE ${range}) AS messages`.execute(
      trx,
    );
  });
  const found = rows[0];
  const expected = { orgs: size.orgs, conversations: conversationsOf(size), items: size.items, messages: size.items };
  for (const [name, value] of Object.entries(expected)) {
    if (Number(found?.[name as keyof typeof expected]) !== value) {
      throw new Error(`load ${load.run} has ${found?.[name as keyof typeof expected]} ${name}, not ${value}`);
    }
  }
}

export async function status(context: LoadContext): Promise<void> {
  const { log } = context;
  if (!(await exists(context))) return log(`there is no database ${context.database}`);
  await withDatabase(loadUrl(context), 2, async (db) => {
    if (!(await ours(db))) throw new Error(`${context.database} was not made by this tool`);
    await asOwner(db, async (trx) => {
      const { rows } = await sql<{ run: number; orgs: number; items: string; done: string; state: string }>`
        SELECT r.run, r.orgs, r.items, coalesce(sum(b.items), 0) AS done,
          CASE WHEN r.finished_at IS NULL THEN 'not finished' ELSE 'finished ' || to_char(r.finished_at, 'YYYY-MM-DD HH24:MI') END AS state
        FROM voice_load.runs r LEFT JOIN voice_load.batches b USING (run) GROUP BY r.run ORDER BY r.run`.execute(trx);
      for (const row of rows) {
        log(
          `load ${row.run}: ${count(row.orgs)} organizations, ${count(Number(row.done))} of ${count(Number(row.items))} inbox records, ${row.state}`,
        );
      }
      const { rows: tables } = await sql<{ name: string; records: string; heap: string; indexes: string }>`
        SELECT coalesce(p.parent, c.oid::regclass::text) AS name, sum(greatest(c.reltuples, 0))::bigint AS records,
          sum(pg_table_size(c.oid)) AS heap, sum(pg_indexes_size(c.oid)) AS indexes
        FROM pg_class c LEFT JOIN LATERAL (SELECT inhparent::regclass::text AS parent FROM pg_inherits WHERE inhrelid = c.oid) p ON true
        WHERE c.relkind = 'r' AND coalesce(p.parent, c.oid::regclass::text) = ANY (${[...LOADED_TABLES]}::text[])
        GROUP BY 1 ORDER BY sum(pg_total_relation_size(c.oid)) DESC`.execute(trx);
      for (const t of tables) {
        log(
          `${t.name.padEnd(26)} ${count(Number(t.records)).padStart(12)} records  ${bytes(Number(t.heap)).padStart(9)} + ${bytes(Number(t.indexes)).padStart(9)} of indexes`,
        );
      }
      const { rows: total } = await sql<{ size: string }>`SELECT pg_database_size(current_database()) AS size`.execute(
        trx,
      );
      log(`whole database             ${bytes(Number(total[0]?.size))}`);
    });
  });
}

/** What the inbox asks most, with the text of each question. `$conversation` is the busiest one's ID. */
const QUESTIONS: readonly { name: string; text: string }[] = [
  {
    name: 'open conversations, first page',
    text: `SELECT * FROM inbox.conversation_list WHERE status = 'open' AND (user_id IS NULL OR user_id = 'user_load_1')
      ORDER BY last_item_at DESC NULLS LAST, id DESC LIMIT 51`,
  },
  {
    name: 'how many need an answer',
    text: `SELECT count(*) FROM inbox.conversations WHERE needs_action AND status = 'open'`,
  },
  {
    name: 'one conversation, latest 50',
    text: `SELECT * FROM inbox.items WHERE conversation_id = (SELECT id FROM inbox.conversations ORDER BY last_item_at DESC NULLS LAST LIMIT 1)
      ORDER BY occurred_at DESC, id DESC LIMIT 51`,
  },
  {
    name: 'search for two words',
    text: `SELECT DISTINCT conversation_id FROM inbox.items WHERE search @@ plainto_tsquery('simple', 'invoice urgent') LIMIT 51`,
  },
];

/** Times each question as Voice asks it: as one organization, under row-level security. */
export async function measure(context: LoadContext): Promise<void> {
  const { log } = context;
  if (!(await exists(context))) return log(`there is no database ${context.database}: load it first`);
  await withDatabase(loadUrl(context), 2, async (db) => {
    if (!(await ours(db))) throw new Error(`${context.database} was not made by this tool`);
    const load = (await runsOf(db)).find((one) => one.finished_at !== null);
    if (load === undefined) return log('no load is finished yet');
    const org = async (n: number): Promise<string> => {
      const { rows } = await asOwner(db, (trx) =>
        sql<{ id: string }>`SELECT voice_load.org_id(${load.run}::integer, ${n}::integer) AS id`.execute(trx),
      );
      return rows[0]?.id ?? '';
    };
    const people = [
      { name: 'very busy organization', id: await org(1) },
      ...(load.orgs > 100 ? [{ name: 'large organization', id: await org(101) }] : []),
      ...(load.orgs > 50 ? [{ name: 'small organization', id: await org(50) }] : []),
    ];
    for (const one of people) {
      log(`${one.name} (${one.id})`);
      for (const question of QUESTIONS) {
        const times: number[] = [];
        for (let i = 0; i < 6; i += 1) {
          times.push(
            await withOrg(db as never, one.id as never, (tx) =>
              inModule(tx, 'inbox', async (trx) => {
                const from = performance.now();
                await sql.raw(question.text).execute(trx);
                return performance.now() - from;
              }),
            ),
          );
        }
        const [first = 0, ...rest] = times;
        const middle = rest.sort((a, b) => a - b)[2] ?? 0;
        log(`  ${question.name.padEnd(32)} ${middle.toFixed(1).padStart(8)} ms   (first time ${first.toFixed(1)} ms)`);
      }
    }
  });
}

export async function drop(context: LoadContext): Promise<void> {
  const { log } = context;
  if (!(await exists(context))) return log(`there is no database ${context.database}`);
  const mine = await withDatabase(loadUrl(context), 2, ours);
  if (!mine) throw new Error(`${context.database} was not made by this tool, so it is left alone`);
  await withDatabase(context.server, 2, (db) => alone(db, `DROP DATABASE ${context.database}`));
  log(`deleted the database ${context.database}`);
}
