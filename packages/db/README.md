# packages/db

`@devresponse/voice-db` (F2, design 20.2): the Voice database (design 6.4) through Kysely on `pg`, the migration runner for `db/migrations`, module transactions, the outbox, the generated table types, and the test database harness. The database itself, one schema per module with its roles, is described in [db/README.md](../../db/README.md).

| Path | What |
| --- | --- |
| `src/database.ts` | `createDatabase()`: Kysely on a `pg` pool, from `DATABASE_URL` and `DATABASE_POOL_MAX` (`src/env.ts`). A connection Postgres drops while idle in the pool (a restart, a crash, `pg_terminate_backend`) is logged at `warn` as `IDLE_CONNECTION_LOST` through the `logger` option, and the pool opens a new one when needed; without that listener Node exits on the pool's `error` event |
| `src/transactions.ts` | `withOrg`, `withPlatform`, `inModule`, `inModulePlatform`, `currentModule`, `orgOf`, and `orgDb`, `platformDb` and `transactionOf` for code that takes either handle (packages/jobs, `SendOptions.tx`) |
| `src/modules.ts` | The module names (`MODULE_NAMES`) and their roles, `voice_<module>` and `voice_<module>_platform` |
| `src/roles.ts` | `DB_ROLES`: `voice_none`, the role every pooled connection and transaction starts in; `voice_jobs`, which changes pg-boss's rows (a job sent in a transaction); `voice_jobs_owner`, pg-boss's own pool, which owns its schema |
| `src/outbox.ts` | `emit`: an internal event into the current module's outbox; `consumeEvent`, with which the event relay (packages/jobs) applies each event once per consumer |
| `src/migrations.ts` | `discoverMigrations`, `migrate`, `plan` over `db/migrations`; `setUpAppLogin`, the app login (db/README.md, "The app login") |
| `src/codegen.ts`, `src/schema/` | The Kysely types of every module's tables (`AllTables`, keyed by qualified name such as `'calls.calls'`), generated from a migrated database: `bun src/cli.ts types` |
| `src/notifications.ts` | `createNotifications()`: LISTEN on one connection outside the pool, reopened on its own, that the server gives every route and job as `services(c).notifications`; `FakeNotifications` for tests |
| `src/switches.ts` | `reportDeadMansSwitch` and `readDeadMansSwitches`: the dead man's switches of 13.4, in `ops.dead_mans_switches` |
| `src/volumes.ts` | `reportVolume` and `readVolumeReports`: the volume reports in `ops.volume_reports` |
| `test/harness.ts` | The test harness, imported as `@devresponse/voice-db/testing` |

## Running work as a module of an organization

Every query runs in a transaction opened by `withOrg` or `withPlatform`, and inside the module that owns its tables, never on the bare pool. The pool fails closed: each connection and each transaction starts in `voice_none`, a role with no privileges, so a query outside a module gets "permission denied" instead of rows.

```ts
import { inModule, withOrg } from '@devresponse/voice-db';

await withOrg(db, orgId, async (tx) => {
  // tx is the contracts' OrgTransaction: pass it first to every domain service and to emit().
  const contacts = await inModule(tx, 'core', (trx) => trx.selectFrom('core.contacts').selectAll().execute());
});
```

`withOrg` opens one transaction and sets `voice.org_id`, transaction-local. `inModule(tx, '<module>', work)` switches the transaction to `voice_<module>` while `work` runs, and back after: forced row-level security then shows and accepts only that organization's rows of that module, and every other module's schema refuses it, except `core`, which every module may read. `withPlatform` opens a transaction outside any organization, where `inModule` switches to `voice_<module>_platform`, which sees every row of the module: operator routes, jobs that span organizations, vendor bindings and health. Use it only where no single organization applies. The handles work only while their transaction is open.

Calls nest, one after the other, so a module's service may call another module's service in the same transaction; two modules' work may not run at the same time on one transaction. Each call is a frame, pushed before its first await: only a call made from the innermost open frame (or, with none open, from outside them) may enter, so two calls made in the same tick, or two nested calls side by side under one outer call, are refused at the second. `inModulePlatform` is a frame too, so `currentModule`, `emit` and a job's send inside it see its module. A module never writes another module's tables: it calls that module's service, or emits an event the other module consumes (db/README.md, "Rules"; packages/jobs `src/relay.ts`).

The Kysely transaction `work` gets is typed with the module's own tables and core's (`ModuleTables<'calls'>`, `ModuleTransaction<'calls'>`); a caller may pass a callback typed with its own refinement of those, never with another module's tables. It refuses every query once `work` has settled, and while a module nested in it runs, so a handle or a builder kept past its frame can't run as whichever role the transaction has by then.

## Migrations

Every migration is a file in `db/migrations` at the repository root, named `<UTC YYYYMMDDHHMMSS>_<module>_<what>.sql`. The runner applies them in name order, each in its own transaction, unless its first line is `-- voice:no-transaction` (for `CREATE INDEX CONCURRENTLY`), and records each in `voice.migrations` with its checksum, under an advisory lock; `db/apply.sh` runs this command. A file that fails is reported with its own error, never the failed rollback or unlock after it. It refuses to start when an applied file changed or disappeared, or when a new file sorts before one already applied. Run it with `bun run migrate` in this package, or `node packages/db/src/cli.ts migrate`. While the module baselines are a first build they are edited in place (db/README.md): a database migrated with an earlier copy is built again.

After a change to a baseline, regenerate the table types from a database built from it: `DATABASE_URL=… bun src/cli.ts types` in this package.

## Row-level security

Every table calls a helper of the `voice` schema after its `CREATE TABLE` (db/migrations/20261229000000_voice_foundation.sql):

```sql
CREATE TABLE knowledge.docs (id text PRIMARY KEY, org_id text NOT NULL REFERENCES core.orgs (id), …, UNIQUE (org_id, id));
SELECT voice.track_updated_at('knowledge.docs');   -- keeps updated_at
SELECT voice.track_version('knowledge.docs');      -- bumps version on every update
SELECT voice.org_table('knowledge.docs');          -- forced RLS, per-organization policy, grants
```

| Helper | Does |
| --- | --- |
| `voice.org_table(t, append_only => false)` | Enables and forces row-level security; the module's `voice_<module>` sees and writes only rows whose `org_id` is its organization's; `voice_<module>_platform` sees every row; grants both SELECT, INSERT, UPDATE, DELETE, or only SELECT and INSERT when `append_only` |
| `voice.platform_table(t, append_only => false)` | A table with no organization: access for the module's platform role only |
| `voice.platform_may_purge(t)` | Lets the module's platform role delete from an append-only table, for retention purges |
| `voice.core_readable(t)` | Lets every module read a `core` table |
| `voice.track_updated_at(t)`, `voice.track_version(t)` | The triggers that keep `updated_at` and `version` |
| `voice.current_org()` | The organization the transaction runs as, or null |

A child table references its parent on `(org_id, parent_id)`, so a row can never point into another organization. Foreign keys between modules go only into `core`.

## Dead man's switches

13.4 pages when work that should run all the time stops, or falls behind. The contracts list each switch, its owner and its thresholds (`DEAD_MANS_SWITCHES`, contracts QUESTIONS.md Q269). The owner reports it after the work it watches:

```ts
import { reportDeadMansSwitch } from '@devresponse/voice-db';

await reportDeadMansSwitch(db, 'lease_sweeper'); // a beat
await reportDeadMansSwitch(db, 'search_outbox', oldestRowAgeMs); // the age of the oldest thing waiting
```

A report runs in a platform transaction of its own as the ops module and saves the newest age and the database's time in `ops.dead_mans_switches`, one row per switch. It never fails the work: it resolves false when the database can't be reached, and the switch then goes stale and pages, as it should. A name the contracts don't list, or an age that isn't a finite number, is a TypeError. The Postgres image's backup loop reports by SQL, as the database's superuser: `select ops.report_switch('backups', <age in ms>)`. The ops module reads every report with `readDeadMansSwitches(db)`, whose `sinceMs` is measured by the database's clock, and pages.

## Testing

Tests that touch the database use the harness:

```ts
import { useTestDatabase } from '@devresponse/voice-db/testing';

const database = useTestDatabase(); // a fresh database for this file, db/migrations applied

beforeAll(async () => {
  // Runs after the harness's own beforeAll on both runtimes (toolchain/testing), so the database is ready.
  await database.seedOrg('org_a');
});

it('…', async () => {
  await withOrg(database.db, 'org_a', (tx) => inModule(tx, 'core', async (trx) => { … }));
});

myServiceContract('postgres', { create: () => ({ subject: createService(), driver: database.driver }) });
```

It needs `DATABASE_URL` pointing at a Postgres 18 server with pgvector, whose user is a superuser (it creates the extensions, the databases and the app logins); CI gives one. That user is only the admin: it creates the database, migrates it and makes the file's app login, `voice_test_<random>_app`, which is no superuser, owns nothing and is granted the Voice roles with SET only, as in production (db/README.md, "The app login"). `database.db`, `database.driver` and `database.url` are that login; `database.adminUrl` is the admin, for setup and for a test that checks something as the owner. The login is dropped with the database. Locally: `docker run -d -p 5432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg18`, then `DATABASE_URL=postgres://postgres@localhost:5432/postgres bun test packages/db`. `database.driver` is the contracts' `TransactionDriver`: each call opens its own transaction on its own connection, as `expectConcurrentTransactions` requires.
