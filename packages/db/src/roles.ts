// The database roles (migrations/20261208220000_db_roles_and_helpers.sql; QUESTIONS.md Q1).

export const DB_ROLES = {
  /** An organization's work (withOrg): sees only its rows. */
  app: 'voice_app',
  /** Work outside any organization (withPlatform): sees every row. */
  platform: 'voice_platform',
  /** Where every pooled connection starts: no privilege at all, so a bare query is refused. */
  none: 'voice_none',
} as const;
