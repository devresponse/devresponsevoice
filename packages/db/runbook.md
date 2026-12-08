# Runbook: packages/db

## Applying migrations

`DATABASE_URL=… bun run migrate` in `packages/db` (or `node packages/db/src/cli.ts migrate`). It prints each file applied. Two processes started at once are safe: an advisory lock makes the second wait, then find nothing to do.

## "the migrations and the database disagree; nothing was applied"

The message names each problem:

- **changed after it was applied.** A merged migration was edited. Restore the file as it was on `main` and put the change in a new migration with the current time.
- **was applied but its file is gone.** A merged migration was deleted or renamed. Restore it.
- **sorts before …, which is already applied.** Two branches merged in an order that puts an older time after a newer one. Rename the unapplied file with a time after the latest applied one, in a pull request; it hasn't run anywhere, so renaming it is safe.

Never edit `voice_migrations` by hand to get past this.

## A migration failed

`<file> failed: <reason>`. A transactional file is rolled back whole and isn't recorded, so fix it in a pull request and run the runner again. A `-- voice:no-transaction` file may have applied some statements: check what exists before running again, and write such files so each statement can run twice (`IF NOT EXISTS`, `CONCURRENTLY`).

## "permission denied to set role voice_app"

The user in `DATABASE_URL` can't switch to the service roles. The first migration grants `voice_app` and `voice_platform` to the user that runs it, unless that user is a superuser. Run the migrations as the user the service logs in as, or `GRANT voice_app, voice_platform TO <user>` as a superuser.

## "new row violates row-level security policy"

A write in `withOrg` named another organization's `org_id`. It is the caller's bug: an organization's transaction can only write its own rows. Work that spans organizations belongs in `withPlatform`.

## A query returns no rows that should be there

Check which transaction it runs in. Outside `withOrg`, or in another organization's, `voice_app` sees nothing; a `DELETE` or `UPDATE` there reports 0 rows rather than an error (design 7.7 step 3: compare with a count taken first).

## Test databases left behind

A test run that was killed may leave `voice_test_<hex>` databases. Drop them on a test server only: `SELECT 'DROP DATABASE ' || datname || ' WITH (FORCE);' FROM pg_database WHERE datname LIKE 'voice\_test\_%';`.
