// The database's environment variables (core config.ts). Edge and runner reach the Voice database;
// the parser never does (design 7.7), so it isn't asked for them.

import { defineEnv, intVar, urlVar } from '@devresponse/voice-core';

export const env = defineEnv({
  vars: {
    /**
     * The Voice database (design 6.4), never DevResponse Kit's. The user must be able to SET ROLE to
     * voice_none and every module's roles (roles.ts, modules.ts): the migrations grant them to the user
     * that runs them.
     */
    DATABASE_URL: urlVar(['postgres:', 'postgresql:']),
    /** Connections per process. Two transactions at once need two (TransactionDriver). */
    DATABASE_POOL_MAX: intVar({ min: 2, max: 100, default: 10 }),
    /**
     * How long work waits for a free connection, or for Postgres to accept a new one, before it fails;
     * the API then answers 503 with Retry-After (isDatabaseBusy) instead of holding the request.
     */
    DATABASE_POOL_WAIT_MS: intVar({ min: 100, max: 60_000, default: 5_000 }),
    /** The longest one statement may run, in milliseconds; 0 is no limit. Unset, the role's (transactions.ts). */
    DATABASE_STATEMENT_TIMEOUT_MS: intVar({ min: 0, max: 3_600_000 }).optional(),
    /**
     * The same database without a pooler, for what needs a connection of its own: the jobs, LISTEN and the
     * migrations. Set it only when DATABASE_URL goes through PgBouncer (runbook.md, "Behind PgBouncer").
     */
    DATABASE_DIRECT_URL: urlVar(['postgres:', 'postgresql:']).optional(),
    /**
     * The database as the user who owns it, never through a pooler: only the migrations read it. Set it
     * when DATABASE_URL logs in as the app login (db/README.md, "The app login").
     */
    DATABASE_MIGRATE_URL: urlVar(['postgres:', 'postgresql:']).optional(),
  },
});

/** Where to connect for what a pooler can't carry: DATABASE_DIRECT_URL, or DATABASE_URL when there is no pooler. */
export function directUrl(values: { DATABASE_URL: string; DATABASE_DIRECT_URL?: string | undefined }): string {
  return values.DATABASE_DIRECT_URL ?? values.DATABASE_URL;
}
