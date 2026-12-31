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

## "timeout exceeded when trying to connect", or the API answers 503 "Voice is busy"

Every connection of this process's pool stayed busy for `DATABASE_POOL_WAIT_MS` (5 seconds), or Postgres took that long to accept a new one. Nothing ran, so the work may be tried again: the API answers 503 with `Retry-After`, and a job is retried. Look at what holds the connections: `SELECT pid, application_name, state, now() - xact_start AS open_for, left(query, 80) FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start`. A transaction that hangs gives its connection back by itself: a statement is cancelled after 30 seconds on the edge and the chat and 10 minutes on the runner, and a transaction that does nothing is ended after 1 and 5 minutes. If the work is real, the pool is too small for it (infra runbook, "Connections").

## Behind PgBouncer

Not needed until the copies' pools no longer fit in Postgres (infra runbook, "Connections"). PgBouncer in **transaction mode** lends a connection for one transaction, so it suits `withOrg` and `withPlatform`, which set everything they need inside the transaction. It can't carry LISTEN (notifications are lost with no error), session advisory locks, or a role asked for at the start of a connection. So the jobs, LISTEN and the migrations go around it.

1. Make the app login, on a direct connection as the tables' owner: `DATABASE_URL=<owner, direct> APP_LOGIN=voice_app APP_LOGIN_PASSWORD=<password> bun src/cli.ts migrate`. It also makes `voice_none` the login's default role in this database, which stands in for the startup role.
2. Run PgBouncer 1.26.2 or later with `pool_mode = transaction`, logging in to Postgres as `voice_app` and never as the owner. Leave `options` out of `ignore_startup_parameters`: Voice sends none through PgBouncer, and a client that does should be refused.
3. On the edge, the runner and the chat set `DATABASE_URL` to PgBouncer and `DATABASE_DIRECT_URL` to Postgres itself, both as `voice_app`, and `DATABASE_MIGRATE_URL` to Postgres itself as the owner, for the pre-deploy command.

Setting `DATABASE_DIRECT_URL` is what tells the service that `DATABASE_URL` is pooled.

## A role exits at start with "the database pool runs as …, not voice_none"

A query outside a transaction would run with that login's own rights instead of being refused, so the service doesn't start. `DATABASE_URL` goes through PgBouncer as a login without the default role: the owner, or an app login made by hand. Use the login step 1 above makes. If the login was made by somebody else, run as them: `ALTER ROLE voice_app IN DATABASE voice SET role = 'voice_none'`.

## Test databases left behind

A test run that was killed may leave `voice_test_<hex>` databases. Drop them on a test server only: `SELECT 'DROP DATABASE ' || datname || ' WITH (FORCE);' FROM pg_database WHERE datname LIKE 'voice\_test\_%';`.

## "notifications: connection lost; reopening"

The LISTEN connection (`src/notifications.ts`) dropped: a database restart, a failover or a network blip. It reopens on its own, waiting 1 s, then twice as long each time up to 30 s, and logs "notifications: connection reopened" with the channels it listens on again. Its listeners then catch up (`onReconnect`), so nothing is lost but a little latency: the events stream polls once a second anyway, and the credentials cache clears itself. If the warning repeats without "reopened", the database is unreachable from that process: check `DATABASE_URL` and the database itself. The connection shows in `pg_stat_activity` under the process's `application_name` with `-listen` at the end, in the `voice_none` role.
