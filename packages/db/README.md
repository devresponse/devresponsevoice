# packages/db

`@devresponse/voice-db` (F2, design 20.2): the Voice database (design 6.4) through Kysely on `pg`, the migration runner, the row-level security helpers, the shared tables and their schema spec, and the test database harness.

| Path | What |
| --- | --- |
| `src/database.ts` | `createDatabase()`: Kysely on a `pg` pool, from `DATABASE_URL` and `DATABASE_POOL_MAX` (`src/env.ts`). A connection Postgres drops while idle in the pool (a restart, a crash, `pg_terminate_backend`) is logged at `warn` as `IDLE_CONNECTION_LOST` through the `logger` option, and the pool opens a new one when needed; without that listener Node exits on the pool's `error` event |
| `src/transactions.ts` | `withOrg`, `withPlatform`, `orgDb`, `platformDb`, and `transactionOf` for code that takes either handle (packages/jobs, `SendOptions.tx`) |
| `src/roles.ts` | `DB_ROLES`: `voice_app`, `voice_platform`, and `voice_none`, the role every pooled connection starts in |
| `src/migrations.ts` | `discoverMigrations`, `migrate`, `plan` |
| `src/notifications.ts` | `createNotifications()`: LISTEN on one connection outside the pool, reopened on its own, that the server gives every route and job as `services(c).notifications`; `FakeNotifications` for tests |
| `src/switches.ts` | `reportDeadMansSwitch` and `readDeadMansSwitches`: the dead man's switches of 13.4 |
| `src/tables.ts` | Kysely types of the shared tables (`VoiceDatabase`) |
| `src/spec/` | The schema spec of every table; [SCHEMA.md](SCHEMA.md) is generated from it |
| `migrations/` | F2's migrations: roles and helpers, then the shared tables and the dead man's switches |
| `test/harness.ts` | The test harness, imported as `@devresponse/voice-db/testing` |

## Running work as an organization

Every query runs in a transaction opened by `withOrg` or `withPlatform`, never on the bare pool. The pool fails closed: each connection starts in `voice_none`, a role with no privileges, so a query outside those two gets "permission denied" instead of rows.

```ts
import { orgDb, withOrg } from '@devresponse/voice-db';

await withOrg(db, orgId, async (tx) => {
  // tx is the contracts' OrgTransaction: pass it first to every domain service and to emit().
  const contacts = await orgDb(tx).selectFrom('contacts').selectAll().execute();
});
```

`withOrg` opens one transaction, switches to the `voice_app` role and sets `voice.org_id`, both transaction-local. Forced row-level security then shows and accepts only that organization's rows, even when the service logs in as a superuser. The handle works only while its transaction is open. `withPlatform` does the same as `voice_platform`, which sees every row: operator routes, jobs that span organizations, vendor bindings and health, operator events. Use it only where no single organization applies.

`voice_app` may change only an organization's settings in `orgs` (column grants), and can't delete from `deletions`. Deleting a call under `withOrg` takes its legs, turns, state and commands with it and keeps its `usage` rows (SCHEMA.md, `calls`).

A package with tables of its own declares their Kysely types and widens the handle: `orgDb<MyTables & VoiceDatabase>(tx)`.

## Migrations

Each package keeps its own SQL in `migrations/`, named `<UTC YYYYMMDDHHMMSS>_<package>_<what>.sql`, where `<package>` is its npm name without `@devresponse/voice-` (`knowledge`, `calls-setup`). The runner finds every package's files and applies them in time order, each in its own transaction, unless its first line is `-- voice:no-transaction` (for `CREATE INDEX CONCURRENTLY`). It refuses to start when an applied file changed or disappeared, or when a new file sorts before one already applied: never edit a merged migration, add a new one with the current time. Run it with `bun run migrate` in this package, or `node packages/db/src/cli.ts migrate`.

## Row-level security

Every organization table calls one helper at the end of its migration (migrations/20261208220000_db_roles_and_helpers.sql):

```sql
CREATE TABLE kb_docs (id text PRIMARY KEY, org_id text NOT NULL REFERENCES orgs (id), …, UNIQUE (org_id, id));
SELECT voice_track_updated_at('kb_docs');   -- keeps updated_at
SELECT voice_org_table('kb_docs');          -- forced RLS, per-organization policy, grants
```

| Helper | Does |
| --- | --- |
| `voice_org_table(t, append_only => false)` | Enables and forces row-level security; `voice_app` sees and writes only rows whose `org_id` is its organization's; `voice_platform` sees every row; grants both roles SELECT, INSERT, UPDATE, DELETE, or only SELECT and INSERT when `append_only` |
| `voice_platform_table(t, append_only => false)` | A table with no organization: forced row-level security and access for `voice_platform` only |
| `voice_platform_may_purge(t)` | Lets `voice_platform` delete from an append-only table, for retention purges |
| `voice_track_updated_at(t)` | The trigger that keeps `updated_at` |
| `voice_current_org()` | The organization the transaction runs as, or null |

A child table references its parent on `(org_id, parent_id)`, so a row can never point into another organization. `test/schema.test.ts` fails for any table in the database that has `org_id` without forced row-level security and the platform policy.

## Dead man's switches

13.4 pages when work that should run all the time stops, or falls behind. The contracts list each switch, its owner and its thresholds (`DEAD_MANS_SWITCHES`, contracts QUESTIONS.md Q269). The owner reports it after the work it watches:

```ts
import { reportDeadMansSwitch } from '@devresponse/voice-db';

await reportDeadMansSwitch(db, 'lease_sweeper'); // a beat
await reportDeadMansSwitch(db, 'search_outbox', oldestRowAgeMs); // the age of the oldest thing waiting
```

A report runs in a platform transaction of its own and saves the newest age and the database's time in `dead_mans_switches`, one row per switch. It never fails the work: it resolves false when the database can't be reached, and the switch then goes stale and pages, as it should. A name the contracts don't list, or an age that isn't a finite number, is a TypeError. The Postgres image's backup loop reports by SQL, as the database's superuser: `select voice_report_dead_mans_switch('backups', <age in ms>)`. W1-OPS reads every report with `readDeadMansSwitches(db)`, whose `sinceMs` is measured by the database's clock, and pages.

## The schema spec

[SCHEMA.md](SCHEMA.md) lists every table of design 8 and 14.7, its owner package, who may read it and every column. Owner packages build their migrations from it. Change `src/spec/tables.ts`, then run `bun run spec:schema` in this package; a test fails while the two differ, and another checks F2's tables in a migrated database against the spec. Other packages' migrations may add tables and columns of their own (AGENTS.md rule 5), so the spec can fall behind them: `bun run spec:drift` in this package, after `bun run migrate`, lists every table and column of the database at `DATABASE_URL` that the spec lacks or describes differently, and exits 1 while there are any. The integrator runs it after builders' migrations merge, and brings the spec up to date (`src/spec/drift.ts`).

## Testing

Tests that touch the database use the harness:

```ts
import { useTestDatabase } from '@devresponse/voice-db/testing';

const database = useTestDatabase(); // a fresh database for this file, every migration applied

beforeAll(async () => {
  // Runs after the harness's own beforeAll on both runtimes (toolchain/testing), so the database is ready.
  await database.seedOrg('org_a');
});

it('…', async () => {
  await withOrg(database.db, 'org_a', async (tx) => { … });
});

myServiceContract('postgres', { create: () => ({ subject: createService(), driver: database.driver }) });
```

It needs `DATABASE_URL` pointing at a Postgres 18 server with pgvector, whose user may create databases; CI gives one. Locally: `docker run -d -p 5432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg18`, then `DATABASE_URL=postgres://postgres@localhost:5432/postgres bun test packages/db`. `database.driver` is the contracts' `TransactionDriver`: each call opens its own transaction on its own connection, as `expectConcurrentTransactions` requires.
