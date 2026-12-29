// The database roles that are not a module's (db/migrations/20261229000000_voice_foundation.sql).
// A module's own roles come from modules.ts.

export const DB_ROLES = {
  /** Where every pooled connection and every transaction starts: no privilege at all. */
  none: 'voice_none',
  /**
   * The job queue's rows (pg-boss's tables) and the relay's bookkeeping, without DDL. No module role is
   * a member: a job sent in a module's transaction switches to it for pg-boss's statements and back.
   */
  jobs: 'voice_jobs',
  /** Owns schema pgboss: pg-boss's own pool runs as it, since pg-boss creates its tables at run time. */
  jobsOwner: 'voice_jobs_owner',
} as const;
