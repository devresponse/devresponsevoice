// Kysely on `pg` (design 5 "Database access": pure JavaScript, with raw SQL for row-level security).
// One pool per process. Work runs in transactions opened by withOrg or withPlatform (transactions.ts),
// never on the bare pool, so every query runs under a role and its policies. Every connection starts
// in the voice_none role, which holds no privilege: a query outside those transactions is refused
// instead of running as the login user, who owns every table (fail closed).

import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { env } from './env.ts';
import { DB_ROLES } from './roles.ts';
import type { VoiceDatabase } from './tables.ts';

export interface DatabaseOptions {
  /** The Voice database (design 6.4). Default: DATABASE_URL. */
  connectionString?: string;
  /** Connections in the pool. Default: DATABASE_POOL_MAX. At least 2 (TransactionDriver). */
  max?: number;
  /** The `application_name` Postgres shows for these connections, such as `voice-edge`. */
  applicationName?: string;
}

// bigint columns (identity IDs, counters) come back as strings, so nothing loses precision past 2^53;
// `int8` parsing stays pg's default. Dates stay pg's `Date`.

const DEFAULT_POOL_MAX = 10;

/** A Kysely instance on a new pool. Call `destroy()` on it to close the pool. */
export function createDatabase<DB = VoiceDatabase>(options: DatabaseOptions = {}): Kysely<DB> {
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
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}
