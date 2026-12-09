// @devresponse/voice-db (F2, design 20.2): Kysely on pg, the migration runner, row-level security
// helpers and the shared tables' types. The test harness is `@devresponse/voice-db/testing`.

export { createDatabase, type DatabaseOptions, IDLE_CONNECTION_LOST } from './database.ts';
export { env as dbEnv } from './env.ts';
export * from './migrations.ts';
export * from './notifications.ts';
export { DB_ROLES } from './roles.ts';
export { DESIGN_TABLES, SHARED_TABLES, TABLES } from './spec/tables.ts';
export type { ColumnSpec, TableAccess, TableSpec } from './spec/types.ts';
export * from './switches.ts';
export * from './tables.ts';
export * from './transactions.ts';
export * from './volumes.ts';
