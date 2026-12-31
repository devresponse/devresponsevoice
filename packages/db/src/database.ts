// Kysely on `pg` (design 5 "Database access": pure JavaScript, with raw SQL for row-level security).
// One pool per process. Work runs in transactions opened by withOrg or withPlatform (transactions.ts),
// never on the bare pool, so every query runs under a role and its policies. Every connection starts
// in the voice_none role, which holds no privilege: a query outside those transactions is refused
// instead of running as the login user, who owns every table (fail closed).
//
// A connection Postgres drops while it sits idle in the pool (a restart, a crash, a failover,
// `pg_terminate_backend`) makes the pool emit `error`. Node exits on an `error` event nobody listens
// to, so the pool always has a listener: it logs, and the pool opens a new connection when one is
// next needed. A query running on a dropped connection fails as usual, in its own transaction.

import { createLogger, type Logger } from '@devresponse/voice-core';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { env } from './env.ts';
import { DB_ROLES } from './roles.ts';
import type { AllTables } from './schema/index.ts';
import { limitTransactions, type TransactionLimits } from './transactions.ts';

export interface DatabaseOptions {
  /** The Voice database (design 6.4). Default: DATABASE_URL. */
  connectionString?: string;
  /** Connections in the pool. Default: DATABASE_POOL_MAX. At least 2 (TransactionDriver). */
  max?: number;
  /** The `application_name` Postgres shows for these connections, such as `voice-edge`. */
  applicationName?: string;
  /** How long work waits for a connection before it fails (isDatabaseBusy). Default: DATABASE_POOL_WAIT_MS. */
  waitMs?: number;
  /** DATABASE_URL goes through PgBouncer in transaction mode. Default: whether DATABASE_DIRECT_URL is set. */
  pooled?: boolean;
  /** The time limits of every transaction of `withOrg` and `withPlatform`. Default: none. */
  limits?: TransactionLimits;
  /** Where a connection dropped while idle is reported, at `warn`. Default: core's logger, on stdout. */
  logger?: Logger;
}

/** The line logged when Postgres drops a connection that sat idle in the pool. */
export const IDLE_CONNECTION_LOST = 'an idle database connection was dropped; the pool opens a new one when needed';

// bigint columns (identity IDs, counters) come back as strings, so nothing loses precision past 2^53;
// `int8` parsing stays pg's default. Dates stay pg's `Date`.

const DEFAULT_POOL_MAX = 10;
const DEFAULT_WAIT_MS = 5_000;

/** A Kysely instance on a new pool. Call `destroy()` on it to close the pool. */
export function createDatabase<DB = AllTables>(options: DatabaseOptions = {}): Kysely<DB> {
  const fromEnv = options.connectionString === undefined ? env.read() : null;
  const connectionString = options.connectionString ?? fromEnv?.DATABASE_URL;
  const max = options.max ?? fromEnv?.DATABASE_POOL_MAX ?? DEFAULT_POOL_MAX;
  if (max < 2) throw new RangeError('a pool needs at least 2 connections: two transactions may run at once');
  const pooled = options.pooled ?? fromEnv?.DATABASE_DIRECT_URL !== undefined;
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: options.waitMs ?? fromEnv?.DATABASE_POOL_WAIT_MS ?? DEFAULT_WAIT_MS,
    // A startup parameter, so it is in force before the first query; SET LOCAL ROLE in each
    // transaction switches away from it, and the connection returns to it when the transaction ends.
    // PgBouncer refuses it: there the login's own default gives the role (migrations.ts setUpAppLogin),
    // and `assertFailsClosed` checks at start that it does.
    ...(pooled ? {} : { options: `-c role=${DB_ROLES.none}` }),
    ...(options.applicationName === undefined ? {} : { application_name: options.applicationName }),
  });
  const logger = options.logger ?? createLogger();
  pool.on('error', (error: Error & { code?: string }) => {
    logger.warn(IDLE_CONNECTION_LOST, {
      ...(options.applicationName === undefined ? {} : { application_name: options.applicationName }),
      error: error.message,
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
    });
  });
  // The pool listens for errors only while a connection is idle. One dropped inside a transaction, between
  // two queries, would otherwise be an unhandled 'error' event, which stops the process; the
  // transaction's next query fails, and that is the report.
  pool.on('connect', (client) => client.on('error', () => {}));
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  if (options.limits !== undefined) limitTransactions(db, options.limits);
  return db;
}

/**
 * Throws unless a query on the bare pool runs as voice_none, so a login that isn't set up for PgBouncer,
 * or a PgBouncer told to ignore the startup role, can't leave every query running as the tables' owner.
 */
export async function assertFailsClosed(db: Kysely<AllTables>): Promise<void> {
  const { rows } = await sql<{ role: string }>`select current_user as role`.execute(db);
  const role = rows[0]?.role;
  if (role !== DB_ROLES.none) {
    throw new Error(
      `the database pool runs as ${role}, not ${DB_ROLES.none}, so a stray query would not be refused: DATABASE_URL must log in as an app login set up by the migrations (packages/db/runbook.md, "Behind PgBouncer")`,
    );
  }
}

/** What pg's pool and PgBouncer say when there is no connection to be had; neither gives it a code of its own. */
const NO_CONNECTION =
  /^(timeout exceeded when trying to connect|Connection terminated due to connection timeout)$|query_wait_timeout|no more connections allowed/;

/**
 * Whether a transaction failed for want of a connection: the pool stayed full for DATABASE_POOL_WAIT_MS,
 * or Postgres or PgBouncer had none left. That transaction didn't run; an earlier one of the same work may have.
 */
export function isDatabaseBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (error as { code?: unknown }).code === '53300' || NO_CONNECTION.test(error.message);
}

/** Every table of every module: what a `Kysely` handed to a module's code is typed with. */
export type VoiceDatabase = AllTables;
