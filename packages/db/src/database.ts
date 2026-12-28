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
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { env } from './env.ts';
import { DB_ROLES } from './roles.ts';
import type { AllTables } from './schema/index.ts';

export interface DatabaseOptions {
  /** The Voice database (design 6.4). Default: DATABASE_URL. */
  connectionString?: string;
  /** Connections in the pool. Default: DATABASE_POOL_MAX. At least 2 (TransactionDriver). */
  max?: number;
  /** The `application_name` Postgres shows for these connections, such as `voice-edge`. */
  applicationName?: string;
  /** Where a connection dropped while idle is reported, at `warn`. Default: core's logger, on stdout. */
  logger?: Logger;
}

/** The line logged when Postgres drops a connection that sat idle in the pool. */
export const IDLE_CONNECTION_LOST = 'an idle database connection was dropped; the pool opens a new one when needed';

// bigint columns (identity IDs, counters) come back as strings, so nothing loses precision past 2^53;
// `int8` parsing stays pg's default. Dates stay pg's `Date`.

const DEFAULT_POOL_MAX = 10;

/** A Kysely instance on a new pool. Call `destroy()` on it to close the pool. */
export function createDatabase<DB = AllTables>(options: DatabaseOptions = {}): Kysely<DB> {
  const fromEnv = options.connectionString === undefined ? env.read() : null;
  const connectionString = options.connectionString ?? fromEnv?.DATABASE_URL;
  const max = options.max ?? fromEnv?.DATABASE_POOL_MAX ?? DEFAULT_POOL_MAX;
  if (max < 2) throw new RangeError('a pool needs at least 2 connections: two transactions may run at once');
  const pool = new pg.Pool({
    connectionString,
    max,
    // A startup parameter, so it is in force before the first query; SET LOCAL ROLE in each
    // transaction switches away from it, and the connection returns to it when the transaction ends.
    options: `-c role=${DB_ROLES.none}`,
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
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

/** Every table of every module: what a `Kysely` handed to a module's code is typed with. */
export type VoiceDatabase = AllTables;
