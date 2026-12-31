// @devresponse/voice-db: Kysely on pg, the migration runner for db/migrations, module transactions
// (withOrg, withPlatform, inModule), the outbox, and the generated table types of every module.
// The test harness is `@devresponse/voice-db/testing`.

export {
  assertFailsClosed,
  createDatabase,
  type DatabaseOptions,
  IDLE_CONNECTION_LOST,
  isDatabaseBusy,
  type VoiceDatabase,
} from './database.ts';
export { directUrl, env as dbEnv } from './env.ts';
export type { Json } from './json.ts';
export * from './migrations.ts';
export * from './modules.ts';
export * from './notifications.ts';
export * from './outbox.ts';
export { DB_ROLES } from './roles.ts';
export type * from './schema/index.ts';
export * from './switches.ts';
export * from './transactions.ts';
export * from './volumes.ts';
