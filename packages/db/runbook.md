# Runbook: packages/db

## Applying migrations

`DATABASE_URL=… bun run migrate` in `packages/db` (or `node packages/db/src/cli.ts migrate`). It prints each file applied. Two processes started at once are safe: an advisory lock makes the second wait, then find nothing to do.

## "the migrations and the database disagree; nothing was applied"

The message names each problem:

- **changed after it was applied.** A migration was edited after this database applied it. While the module baselines are a first build they are edited in place (db/README.md): on a development or test database, build it again (`DROP DATABASE … WITH (FORCE)`, `CREATE DATABASE …`, then migrate). Once a database holds data that must be kept, restore the file as it was on `main` and put the change in a new migration with the current time.
- **was applied but its file is gone.** A merged migration was deleted or renamed. Restore it.
- **sorts before …, which is already applied.** Two branches merged in an order that puts an older time after a newer one. Rename the unapplied file with a time after the latest applied one, in a pull request; it hasn't run anywhere, so renaming it is safe.

Never edit `voice.migrations` by hand to get past this.

## A migration failed

`<file> failed: <reason>`. A transactional file is rolled back whole and isn't recorded, so fix it in a pull request and run the runner again. A `-- voice:no-transaction` file may have applied some statements: check what exists before running again, and write such files so each statement can run twice (`IF NOT EXISTS`, `CONCURRENTLY`).

## "permission denied to set role voice_<module>" (or `voice_none`)

The user in `DATABASE_URL` can't switch to the service roles. The migrations grant `voice_none` and each module's `voice_<module>` and `voice_<module>_platform` to the user that runs them, unless that user is a superuser. Run the migrations as the user the service logs in as, or grant those roles to it as a superuser (db/README.md, "Building").

## "permission denied for table …" from a query

The query ran outside a module: on the bare pool, or in `withOrg` or `withPlatform` without `inModule`. Every pooled connection and transaction starts as `voice_none`, which may read nothing, on purpose: put the query in `inModule(tx, '<module>', …)` of the module that owns the table. "permission denied for schema …" means the module ran a query on another module's schema, which only `core` allows: call that module's service, or consume its events. The migration runner uses its own connection and isn't affected.

In an organization's transaction the same error on `core.orgs` means an update touched a column only the operator may change (`name`, the suspension, the kit's status); on `core.deletions` it means a `DELETE`, which only the platform role may do.

## "new row violates row-level security policy"

A write in `withOrg` named another organization's `org_id`. It is the caller's bug: an organization's transaction can only write its own rows. Work that spans organizations belongs in `withPlatform`.

## A query returns no rows that should be there

Check which transaction and module it runs in. Outside `withOrg`, or in another organization's, `voice_<module>` sees nothing; a `DELETE` or `UPDATE` there reports 0 rows rather than an error (design 7.7 step 3: compare with a count taken first).

## Test databases left behind

A test run that was killed may leave `voice_test_<hex>` databases. Drop them on a test server only: `SELECT 'DROP DATABASE ' || datname || ' WITH (FORCE);' FROM pg_database WHERE datname LIKE 'voice\_test\_%';`.

## "notifications: connection lost; reopening"

The LISTEN connection (`src/notifications.ts`) dropped: a database restart, a failover or a network blip. It reopens on its own, waiting 1 s, then twice as long each time up to 30 s, and logs "notifications: connection reopened" with the channels it listens on again. Its listeners then catch up (`onReconnect`), so nothing is lost but a little latency: the events stream polls once a second anyway, and the credentials cache clears itself. If the warning repeats without "reopened", the database is unreachable from that process: check `DATABASE_URL` and the database itself. The connection shows in `pg_stat_activity` under the process's `application_name` with `-listen` at the end, in the `voice_none` role.
