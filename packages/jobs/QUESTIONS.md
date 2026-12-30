# Questions: F5 Jobs and adapter lookup

Questions the design didn't answer while building F5, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them.

### Q1. Does pg-boss create its schema, or does `packages/jobs` ship it as migrations?

**Design.** 4.4 and 5 put jobs on pg-boss in Voice's Postgres. packages/db SCHEMA.md says `pgboss.*` is "created and migrated by pg-boss". The F5 brief asks for a choice, and that pg-boss's connections touch only its schema.

**Reading.** Both, split by who owns what. A migration (`migrations/20261208231000_jobs_role_and_schema.sql`) creates a `voice_jobs` role (NOLOGIN, granted to the service's login user) and the `pgboss` schema it owns. pg-boss connects with `-c role=voice_jobs` and `createSchema: false`, and creates and upgrades its own tables in that schema when it starts, under its advisory lock. So pg-boss's DDL stays pg-boss's (shipping its SQL as our migrations would freeze a version's internals in files we'd have to regenerate on every upgrade), while its connections hold no privilege on any Voice table: `test/runner.test.ts` checks that `voice_jobs` is refused on `orgs`, `vendor_bindings` and `calls`.

### Q2. Can a job be sent in the same transaction as the change that causes it?

**Design.** Not said. pg-boss can send on a caller's connection, but `withOrg` and `withPlatform` run as `voice_app` and `voice_platform`, which hold no privilege on `pgboss`.

**Reading.** Not offered in F5. `send` uses pg-boss's own pool, so a job sent after a transaction commits can be lost if the process dies between the two. A package that needs both to commit together keeps an outbox row in its own table and lets a job pick it up (as W1-KNOW's `kb_index_outbox` does). Granting the service roles access to `pgboss` would let any organization's transaction read every job's data, so it waits for a decision.

### Q3. What does the lookup do with a binding it can't use?

**Design.** 7.2 gives the binding and the 5-second cache, not what happens when the row is wrong or the database is down.

**Reading.** Keep serving. A failed read keeps the last snapshot and is retried once per cache lifetime. A row that `BindingSchema` refuses, or whose active adapter this build doesn't code (a rollout in progress), keeps that dependency's last good binding and logs an error. Before the first successful read, `start()` rejects and lookups throw: a process with no bindings refuses work rather than guessing an adapter. `adapters()` lists only coded adapters, in the binding's order.

### Q4. How is "IDs only" enforced on job data?

**Design.** The F5 brief: payloads carry IDs only, never personal data.

**Reading.** By schema and size. Each job's data has a Zod schema, checked when sent and when run, and its JSON is refused past `JOB_DATA_MAX_BYTES` (2,048 bytes). Errors name the job and the failing path, never the data. A failed attempt's stored output is the error's name only (`{ error: 'TypeError' }`); the message goes to the runner's log. A tighter rule (every string an `IdSchema` ID) would refuse dates, enums and flags that jobs need.

### Q5. What retries does a job get by default?

**Design.** 5 lists retries and backoff without numbers.

**Reading.** 5 retries (6 attempts), from 30 seconds, doubling with jitter, capped at an hour: about an hour of retries in all. Attempts time out after 15 minutes. A job overrides any of these. The dead-letter queue's own worker, which emits `job.dead`, retries 10 times on the same backoff.

### Q6. "Switching a binding reaches every process within 5 seconds": with or without the read?

**Design.** 7.2: "reads the binding with a 5-second cache… a switch reaches every copy within seconds". The F5 card: within 5 seconds.

**Reading.** A switch reaches every process within one cache lifetime plus one read of `vendor_bindings`. Refreshing more often would read the table more than once per 5 seconds, which the cache rule and `adapterLookupContract` forbid. `test/lookup.test.ts` measures two lookups on their own timers: about 5.0 seconds, under 6 seconds with the read and the test's polling. If "within 5 seconds" is strict, the timer can run at 4 seconds instead; say so and it changes in one constant.

### Q7. pg-boss on Bun (design 19)

**Design.** Phase 0 checks "pg-boss on Bun" (P0-1). Its script has not run yet.

**Reading.** F5's tests are the first evidence. pg-boss 12.41.0 on `pg` 8.23.1 passes the same tests on Bun 1.4.4 and Node 24: sending, working, retries with delay, dead letters, singleton policy, cron, retry and cancel by ID, and running as a restricted role. Only `node:` and web APIs are used. The cron test uses a second-precision schedule and a 1-second scheduler pass (`cronMonitorIntervalSeconds`), so it runs in about a second; production keeps pg-boss's default pass.

### Q8. Where do the coded adapters come from?

**Design.** 10.6 gives `adapterFor`; nothing says how adapter packages register their adapters.

**Reading.** `createAdapterLookup` takes them as a value (`AdapterFactories`: per dependency, a factory per adapter ID). apps/server, which the integrator owns, builds that value when the adapter packages exist (W1). A discovered file (`src/adapters.ts`, like `jobs.ts`) would fit AGENTS.md rule 4, but adding a convention is the integrator's call.

### Q10. How is a job queued in the same transaction as the rows it works on?

**Design.** 7.7 "Lifecycle": `POST /v1/knowledge/documents` "creates the document and queues its processing in one transaction, so every job has a document from its first second"; 10.9 step 5: "The same transaction queues the work" for documents and greetings. `Jobs.send` inserted on pg-boss's own pool, so a job sent inside a transaction could start before that transaction committed, find nothing, and end, or outlive a rollback (found reviewing W1-API's greeting conversion).

**Reading.** The integrator's reading. `SendOptions.tx` takes the caller's `withOrg` or `withPlatform` handle, and the send passes pg-boss a `db` over that transaction (pg-boss's per-call `db` option), so the job's row is inserted in it: it is visible, and can start, only from the commit, and a rollback removes it. pg-boss's schema stays closed to the service roles (Q1): the insert runs as `voice_jobs`, set with `set_config('role', …, true)` for that statement only, and the transaction's own role is put back at once, with the organization setting untouched, so the caller's work goes on under row-level security. A role may be changed this way because the service's login user is a member of all three (the migrations grant them). A singleton key holds inside the transaction as outside. Sending without `tx` is unchanged.

### Q9. How does the operator's API list jobs and show one?

**Design.** 10.4 `GET /v1/ops/jobs` lists jobs ("such as the failed ones"), and `POST /v1/ops/jobs/{id}/retry|cancel` answer the job (the catalog's `Job`: ID, name, organization, status, attempts, last error, created and updated). `Jobs` had only `retry`, `cancel` and `metrics`, and pg-boss's `findJobs` reads one queue at a time.

**Reading.** The integrator's reading, for W1-API. `Jobs.list({ status, limit, after })` and `Jobs.get(id)` read `pgboss.job` with SQL on pg-boss's own pool (only `voice_jobs` may read it, Q1), across the queues of the definitions given to `startJobs`; the dead letters' queue is left out, since each of its jobs is a copy of a failed job that is listed. Pages are newest first by `(created_on, id)`, with keyset paging, so jobs created meanwhile never shift a later page; the position keeps the creation time to the microsecond as text, because a `Date` would skip jobs created in the same millisecond. `attempts` is 0 before the first run and pg-boss's `retry_count` plus one after it, since pg-boss counts a retry when an attempt after the first starts. `lastError` is the error name the runner stores (Q4), or `timeout` for pg-boss's expiry, while the job waits for its retry or has failed; null otherwise. `updatedAt` is the latest of its creation, last start and completion, the changes pg-boss records. The data is never returned: only `orgId` is read from it. A job of an older build whose definition is gone isn't listed. `limit` is at most 500 (`JOB_LIST_LIMIT_MAX`; the API's page limit is lower).

### Q11. What happens when a `stately` job fails while the same job already waits for its retry?

**Design.** 5 lists retries and dead letters, and nothing about a policy's limits meeting a retry. pg-boss keeps one `stately` job per key in each state, so a second one that fails has no room to wait for a retry: pg-boss fails it for good after one attempt, whatever its retry limit. Three documents uploaded while the embedding service was down made two such dead letters of `knowledge.reembed_org` within seconds.

**Reading.** The integrator's reading. When the waiting job has the same key and the same data, its retry does this job's work, so the runner logs a warning and completes this one: an outage gives one dead letter per key, after the retries are used up, not one per send. With other data it is other work, so pg-boss's answer stands and it is dead-lettered. So does an attempt that runs past its `timeoutSeconds`, which pg-boss settles itself.
