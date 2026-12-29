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
// applies db/migrations; and an afterAll that drops it. Files can therefore run at the
// same time, as on Node, without seeing each other's rows. `driver` is the contracts'
// TransactionDriver for domain service suites: each call opens its own transaction, on its own
// connection, as the organization.

import type { EmittableEventType, EventId, EventInput, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { FakeEventSink, type FakeOperatorTransaction } from '@devresponse/voice-contracts/fakes';
import type { TransactionDriver } from '@devresponse/voice-contracts/suites';
import { afterAll, beforeAll } from '@devresponse/voice-testing';
import type { Kysely } from 'kysely';
import pg from 'pg';
import { createDatabase } from '../src/database.ts';
import { discoverMigrations, type Migration, migrate } from '../src/migrations.ts';
import type { AllTables } from '../src/schema/index.ts';
import { currentModule, inModule, isOpenTransaction, withOrg, withPlatform } from '../src/transactions.ts';

export interface TestDatabase {
  /** The new database's URL, as its owner (the user in DATABASE_URL). */
  url: string;
  /** Kysely on the new database. Run work through withOrg and withPlatform, never on it directly. */
  db: Kysely<AllTables>;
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
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `voice_test_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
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

/** Creates a fresh database with every migration applied. Prefer `useTestDatabase` in a test file. */
export async function createTestDatabase(options: { migrations?: readonly Migration[] } = {}): Promise<TestDatabase> {
  const base = adminUrl();
  const name = randomName();
  await admin(base, (client) => client.query(`CREATE DATABASE ${name}`));
  const url = new URL(base);
  url.pathname = `/${name}`;
  const migrations = await migrate(url.toString(), options.migrations ?? discoverMigrations());
  const db = createDatabase({ connectionString: url.toString(), max: 4, applicationName: 'voice-test' });
  return {
    url: url.toString(),
    db,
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
      await db.destroy();
      await admin(base, (client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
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
    get db() {
      return get().db;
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
