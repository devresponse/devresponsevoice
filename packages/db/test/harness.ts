// The test database harness (design 20.5 F2: "test harness with a fresh database per test file").
// Import it only from tests: `@devresponse/voice-db/testing`.
//
//   const database = useTestDatabase();
//   it('…', async () => {
//     await database.seedOrg('org_a');
//     await withOrg(database.db, 'org_a', async (tx) => { … });
//   });
//
// `useTestDatabase()` registers a beforeAll that creates a database of its own for the test file,
// named voice_test_<random>, on the server in DATABASE_URL (CI gives Postgres 18 with pgvector), and
// applies db/migrations; and an afterAll that drops it.
//
// DATABASE_URL is the admin: it creates the database, runs the migrations (CREATE EXTENSION vector
// needs a superuser) and makes the app's login for this file, voice_test_<random>_app: no superuser,
// owning nothing, granted the Voice roles with SET only (voice.grant_app_login), as in production
// (db/README.md, "The app login"). `db`, `driver` and `url` are that login, so every test runs the app
// the way it runs for real; `adminUrl` is for setup and for a test that inspects as the owner. Files can therefore run at the
// same time, as on Node, without seeing each other's rows. `driver` is the contracts'
// TransactionDriver for domain service suites: each call opens its own transaction, on its own
// connection, as the organization.

import type { EmittableEventType, EventId, EventInput, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { FakeEventSink, type FakeOperatorTransaction } from '@devresponse/voice-contracts/fakes';
import type { TransactionDriver } from '@devresponse/voice-contracts/suites';
import { afterAll, beforeAll } from '@devresponse/voice-testing';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { createDatabase } from '../src/database.ts';
import { discoverMigrations, type Migration, migrate, setUpAppLogin } from '../src/migrations.ts';
import { MODULE_NAMES } from '../src/modules.ts';
import type { AllTables } from '../src/schema/index.ts';
import { currentModule, inModule, isOpenTransaction, withOrg, withPlatform } from '../src/transactions.ts';

export interface TestDatabase {
  /** The new database's URL as the app's login: no superuser, owns nothing (the app's connections). */
  url: string;
  /** The new database's URL as the admin in DATABASE_URL, its owner: setup and owner-only checks only. */
  adminUrl: string;
  /** The app's login for this database. */
  appLogin: string;
  /** Kysely on the new database. Run work through withOrg and withPlatform, never on it directly. */
  db: Kysely<AllTables>;
  /**
   * Kysely on the new database as its owner, opened on first use: for a test that sets up what the
   * app's roles may not (a row behind another module's back, a dropped partition) or watches locks.
   */
  readonly owner: Kysely<AllTables>;
  /** The contracts' driver: each call is its own transaction as the organization. */
  driver: TransactionDriver;
  /** The migrations applied. */
  migrations: Migration[];
  /** Inserts a `core.orgs` row as the platform, the way the operator enables Voice for an organization. */
  seedOrg(id: OrgId, fields?: { name?: string; timezone?: string; locale?: string }): Promise<void>;
  /** Closes the pool and drops the database. */
  dispose(): Promise<void>;
}

function adminUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === '') {
    throw new Error(
      'DATABASE_URL is not set: tests that use a database need a Postgres 18 server with pgvector (packages/db/README.md, "Testing")',
    );
  }
  return url;
}

function randomName(): string {
  return `voice_test_${randomHex(8)}`;
}

async function admin<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, application_name: 'voice-test-harness' });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Creates a fresh database with every migration applied. Prefer `useTestDatabase` in a test file. */
export async function createTestDatabase(options: { migrations?: readonly Migration[] } = {}): Promise<TestDatabase> {
  const base = adminUrl();
  const name = randomName();
  const appLogin = `${name}_app`;
  const password = randomHex(16);
  await admin(base, (client) => client.query(`CREATE DATABASE ${name}`));
  const ownerUrl = new URL(base);
  ownerUrl.pathname = `/${name}`;
  const appUrl = new URL(ownerUrl);
  appUrl.username = appLogin;
  appUrl.password = password;
  let migrations: Migration[];
  try {
    migrations = await migrate(ownerUrl.toString(), options.migrations ?? discoverMigrations());
    await setUpAppLogin(ownerUrl.toString(), appLogin, { password });
  } catch (error) {
    await drop(base, name, appLogin).catch(() => undefined);
    throw error;
  }
  const db = createDatabase({ connectionString: appUrl.toString(), max: 4, applicationName: 'voice-test' });
  let owner: Kysely<AllTables> | undefined;
  return {
    url: appUrl.toString(),
    adminUrl: ownerUrl.toString(),
    appLogin,
    db,
    get owner() {
      // A plain pool: createDatabase starts every connection in voice_none, which the owner isn't.
      owner ??= new Kysely<AllTables>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({ connectionString: ownerUrl.toString(), max: 2, application_name: 'voice-test-owner' }),
        }),
      });
      return owner;
    },
    migrations,
    driver: {
      inTransaction: <T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>) => withOrg(db, orgId, work),
    },
    async seedOrg(id, fields = {}) {
      await withPlatform(db, (tx) =>
        inModule(tx, 'core', async (trx) => {
          await trx
            .insertInto('core.orgs')
            .values({
              id,
              name: fields.name ?? `Organization ${id}`,
              timezone: fields.timezone ?? 'America/Toronto',
              locale: fields.locale ?? 'en-CA',
            })
            .execute();
        }),
      );
    },
    async dispose() {
      await owner?.destroy();
      await db.destroy();
      await drop(base, name, appLogin);
    },
  };
}

/** Drops the database, then its app login (a role belongs to the cluster, not to the database). */
async function drop(base: string, name: string, appLogin: string): Promise<void> {
  await admin(base, async (client) => {
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await client.query(`DROP ROLE IF EXISTS ${appLogin}`);
  });
}

export interface TestDatabaseHandle extends Omit<TestDatabase, 'dispose'> {
  /**
   * Resolves once the database exists. Await it first in a beforeAll of your own: on Node, a file's
   * top-level hooks start together instead of one after the other (QUESTIONS.md Q6), so the
   * database may still be on its way when your hook starts.
   */
  ready(): Promise<TestDatabase>;
}

/**
 * A fresh database for this test file, created before its first test and dropped after its last.
 * `seedOrg` and `driver` wait for it; read `db` and `url` inside tests, or after `await ready()`.
 */
export function useTestDatabase(options: { migrations?: readonly Migration[] } = {}): TestDatabaseHandle {
  let creating: Promise<TestDatabase> | undefined;
  let current: TestDatabase | undefined;
  const ready = (): Promise<TestDatabase> => {
    creating ??= createTestDatabase(options).then((created) => {
      current = created;
      return created;
    });
    return creating;
  };
  const get = (): TestDatabase => {
    if (current === undefined) throw new Error('the test database is not ready: await database.ready() first');
    return current;
  };
  beforeAll(async () => {
    await ready();
  });
  afterAll(async () => {
    const created = await creating?.catch(() => undefined);
    creating = undefined;
    current = undefined;
    await created?.dispose();
  });
  return {
    ready,
    get url() {
      return get().url;
    },
    get adminUrl() {
      return get().adminUrl;
    },
    get appLogin() {
      return get().appLogin;
    },
    get db() {
      return get().db;
    },
    get owner() {
      return get().owner;
    },
    get migrations() {
      return get().migrations;
    },
    driver: {
      inTransaction: async (orgId, work) => (await ready()).driver.inTransaction(orgId, work),
    },
    seedOrg: async (id, fields) => (await ready()).seedOrg(id, fields),
  };
}

// Fakes that keep the module rule --------------------------------------------------------------------

/**
 * Throws, as packages/jobs (runner.ts `inTransaction`) and the event sink (webhooks sink.ts, through
 * outbox.ts `emit`) do, when a job is sent or an event emitted in an open transaction outside any
 * module's inModule: there the real ones refuse, and the whole transaction rolls back. Nothing for no
 * transaction, or for a stand-in a test made that withOrg didn't open.
 */
export function assertInModule(tx: unknown, what: string): void {
  if (typeof tx !== 'object' || tx === null || !isOpenTransaction(tx)) return;
  if (currentModule(tx as OrgTransaction) === null) {
    throw new Error(`${what} in a transaction outside any module's inModule`);
  }
}

/**
 * Waits, for up to `timeoutMs`, until every committed event still unpublished in `modules`' outboxes
 * is below the relay's horizon, so `relayOnce` sees it. The relay reads only below the oldest
 * transaction still running anywhere on the server (packages/jobs/src/relay.ts), and on Node the test
 * files run at the same time on one server: another file's open transaction holds that back for a
 * moment. Then it returns all the same, for a test that holds a transaction open on purpose. Call it
 * before each relay a test expects to deliver.
 */
export async function untilRelayable(
  database: Pick<TestDatabaseHandle, 'owner'>,
  modules: readonly string[] = MODULE_NAMES,
  timeoutMs = 2_000,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    let waiting = false;
    for (const module of modules) {
      const { rows } = await sql<{ waiting: boolean }>`select exists (
          select 1 from ${sql.table(`${module}.outbox`)}
           where published_at is null and xid >= pg_snapshot_xmin(pg_current_snapshot())
        ) as waiting`.execute(database.owner);
      if (rows[0]?.waiting === true) {
        waiting = true;
        break;
      }
    }
    if (!waiting || Date.now() >= until) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * A `jobs.send` fake that sends nothing and answers `answer`, checking the module as the runner does
 * (`assertInModule`).
 */
export function sendNothing(answer: string | null = null) {
  return async (job: { name: string }, _data: unknown, options?: { tx?: unknown }): Promise<string | null> => {
    assertInModule(options?.tx, `jobs.send(${job.name})`);
    return answer;
  };
}

/**
 * Wraps a test's own `jobs.send` fake so that it checks the module first (`assertInModule`), then
 * does what the fake does.
 */
export function inModuleSend<F extends (job: never, data: never, options?: never) => Promise<unknown>>(send: F): F {
  return new Proxy(send, {
    apply(target, self, args) {
      const [job, , options] = args;
      assertInModule(options?.tx, `jobs.send(${job?.name})`);
      return Reflect.apply(target, self, args);
    },
  });
}

/** The contracts' FakeEventSink, refusing an event emitted outside any module's inModule, as the real sink does. */
export class ModuleEventSink<OpTx = FakeOperatorTransaction> extends FakeEventSink<OpTx> {
  override emit<Tx extends OrgTransaction | OpTx>(tx: Tx, event: EventInput<EmittableEventType<Tx>>): Promise<EventId> {
    assertInModule(tx, `events.emit(${event.type})`);
    return super.emit(tx, event);
  }
}
