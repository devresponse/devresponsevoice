# DevResponse Voice database

This folder is the whole database: one Postgres 18 database (`voice`), with pgvector and pg_trgm,
built from the files in `migrations/` by `apply.sh`. It is the first build; there is no earlier schema
to upgrade from.

## Modules

Each module is a Postgres schema with its own roles and its own worker:

| Schema | Holds |
|---|---|
| `voice` | migrations record, module list, shared functions, event relay state and subscriptions |
| `core` | orgs, contacts and their identities, agents, phone numbers, trunks, staff, uploads, consents, audit log, deletions |
| `calls` | calls, legs, turns, engine state and commands, voicemails, callback requests, outbound tasks, verification, do-not-call |
| `chat` | web chat widgets, Telegram and WhatsApp channels, conversations, messages, handoff requests, AI usage |
| `qr` | QR codes, how they are printed, scans per day, the organization's public business page |
| `sms` | threads, messages, media, opt-outs |
| `email` | mailboxes, threads, messages, attachments, suppressions |
| `appointments` | services, availability, appointments, change requests |
| `knowledge` | facts, documents, chunks, vectors, index queue, unanswered questions |
| `billing` | the catalog (plans, prices, packs, credit rates), accounts, periods, usage by source, credit lots, entries and holds, live and counted calls, alerts |
| `ops` | vendor credentials and health, failover, dead man's switches, metrics, alerts, probes, instances |
| `webhooks` | the public event log, endpoints, deliveries |
| `inbox` | the unified inbox: conversations, items (monthly partitions), labels, read state, saved views |
| `pgboss` | the job queue, created by pg-boss itself as `voice_jobs_owner` |

Rules:

- Every org table has `org_id`, composite keys `(org_id, id)`, and forced row-level security on
  `voice.current_org()`, the setting `voice.org_id` set per transaction with `set_config(..., true)`.
- Two roles per module: `voice_<module>` sees one org's rows; `voice_<module>_platform` sees all
  rows for cross-org work. A module role has no rights in any other module's schema, in `pgboss`
  or in the relay's tables (`voice.relay_state`, `voice.subscriptions`).
- `voice_none` holds nothing: every connection of the app starts in it. `voice_jobs` reads and
  writes pg-boss's rows and the relay's bookkeeping, and changes no table; `voice_jobs_owner` owns
  schema `pgboss`, since pg-boss creates its tables (one per queue) while it runs, and only pg-boss's
  own pool runs as it. No module role is a member of either: a job sent in a module's transaction
  switches to `voice_jobs` for pg-boss's statements and back (packages/jobs).
- Foreign keys between modules go only into `core`. Everything else is a plain
  `source_module` / `source_id` pair. `SELECT * FROM voice.cross_module_links` lists the links.
- Every module has `<module>.outbox` (events, uuidv7 ids, the writing transaction's `xid`, type
  `<module>.<thing>.<verb>.vN`), `<module>.event_versions` (the newest version each aggregate got),
  `<module>.consumed_events` (event ids a consumer has applied) and `<module>.consumed_versions` (the
  newest version of each aggregate a consumer has applied). An insert into an outbox sends
  `NOTIFY voice_outbox` with the module name, which wakes the relay. Rows that change carry a
  `version` bumped by trigger, and events carry it; `emit` never lets an aggregate's versions go back
  (an event without one gets one past the newest), and a consumer never applies an event older than
  one it applied for the same aggregate.
- The relay (packages/jobs relay.ts) delivers each module's events in commit order, `(xid, id)` below
  `pg_snapshot_xmin(pg_current_snapshot())`, with a cursor per consumer (`voice.relay_cursors`); a
  failing consumer is held alone, retried with backoff (`voice.relay_attempts`) and, after 10 tries,
  dead-lettered (`voice.relay_dead_letters`) for a replay.
- Because the modules only meet in `core` and through events, any module can move to its own
  database later; the relay then reads its outbox over a separate connection.

## The inbox

`inbox` is a read model built by the inbox worker from the events of calls, chat, sms, email and
core. It is eventually consistent with them. Applying events is safe to repeat and to reorder:

1. The worker switches to `voice_inbox_platform`, inserts the event id into
   `inbox.consumed_events` (a repeat fails and is skipped), then switches to `voice_inbox` with the
   event's org set, all in one transaction.
2. `inbox.resolve_conversation` finds or creates the conversation for the channel thread: the
   thread's own, else the contact's open one, else the open one for the identity (phone, email,
   chat visitor) when no contact is known yet.
3. `inbox.upsert_item` writes the item keyed by `(org_id, source_module, source_id, occurred_at)`
   and only replaces it when `source_version` is newer. It then recomputes the conversation summary
   from its items, so arrival order makes no difference.
4. `inbox.link_contact` moves a thread's items when it gets a contact, and `inbox.delete_item`
   removes an item deleted at its source.

Team state that belongs to the inbox itself (status, assignee, snooze, labels, read state, saved
views) is written only here. A reply or a close goes out as an inbox event for the channel module.
A daily job calls `inbox.ensure_partitions()` to add the next months' partitions.

## Building

```sh
createdb voice
DATABASE_URL=postgresql://<superuser>@<host>:<port>/voice APP_LOGIN=voice_app APP_LOGIN_PASSWORD=<password> ./db/apply.sh
```

`apply.sh` runs the migrate command of packages/db (`bun packages/db/src/cli.ts migrate`, or Node 24),
so it needs the repository's `node_modules`. It applies each file in name order, in one transaction
each, or none for a file whose first line is `-- voice:no-transaction` (`CREATE INDEX CONCURRENTLY`),
under an advisory lock, so two runs at once apply each file once, and records each with its checksum
in `voice.migrations`. Running it again skips what is recorded; it stops, applying nothing, if a
recorded file changed or disappeared, or a new file sorts before one already applied. Run it as a
superuser (`CREATE EXTENSION vector` needs one) or as the database's owner once the extensions exist.

## The app login

The app never connects as a superuser or as the owner of the tables. Its login (`voice_app` above)
holds no right of its own: it connects with `-c role=voice_none` and switches each transaction to a
module's role with `SET LOCAL ROLE` (packages/db `inModule`), and pg-boss's pool connects as
`voice_jobs_owner`. Postgres checks those switches against the login, so the login is granted each
role `WITH INHERIT FALSE, SET TRUE`: it may become the role, and holds none of its rights while it is
itself. A `RESET ROLE` goes back to `voice_none`, a `SET ROLE NONE` to the login, and neither can read
anything, so neither escapes row-level security.

With `APP_LOGIN` set, `apply.sh` sets the login up after the migrations, through
`voice.grant_app_login(login)`: it grants `voice_none`, `voice_jobs`, `voice_jobs_owner` and both roles
of every module. `APP_LOGIN_PASSWORD` creates the login (`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
NOBYPASSRLS`), or sets its password if it exists; without it the login must exist already. It refuses
a superuser, a login that bypasses row-level security and one that owns anything in the database.
It also makes `voice_none` the login's default role in this database, for connections that can't ask for
it at the start (behind PgBouncer; packages/db/runbook.md).
Running it again is safe, and grants the roles of modules added since. The app's `DATABASE_URL` then
names that login:

```sh
DATABASE_URL=postgresql://voice_app:<password>@<host>:<port>/voice
```

The test harness does the same for every test database: `DATABASE_URL` is the admin that creates the
database and migrates it, and each test file's app runs as a login of its own made this way
(packages/db/README.md, "Testing").
