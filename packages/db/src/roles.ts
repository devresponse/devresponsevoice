// The database roles that are not a module's (db/migrations/20261229000000_voice_foundation.sql).
// A module's own roles come from modules.ts.

export const DB_ROLES = {
  /** Where every pooled connection and every transaction starts: no privilege at all. */
  none: 'voice_none',
  /** The job queue's role (pg-boss, schema pgboss). Every module role is a member. */
  jobs: 'voice_jobs',
} as const;
