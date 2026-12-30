# packages/jobs

`@devresponse/voice-jobs` (F5, design 4.4, 5 "Jobs", 6.2, 7.2): jobs on pg-boss, their discovery, and the adapter lookup `adapterFor` with its 5-second binding cache. Breakers and automatic switching are W1-FAIL's (7.3).

| Path | What |
| --- | --- |
| `src/definition.ts` | `defineJob`, `collectJobs`, the job name rule, retry defaults, `checkData` (IDs only) |
| `src/runner.ts` | `startJobs`: the pg-boss wrapper (retries, backoff, cron, singleton policies, dead letters with `job.dead`, metrics, the operator's job list, retry and cancel by ID, and `wakeOn`: a job run at once on a NOTIFY) |
| `src/relay.ts` | The event relay: `defineConsumer`, `relayOnce` (a cursor per consumer and module in commit order, retries with backoff, dead letters), `replayDeadLetter`, `listDeadLetters`, `getDeadLetter`, `discardDeadLetter`, `asJobs`, `replayDeadLetterJob` (the replay job's name and data, for `jobs.send` on the edge, which runs no consumers), and `createRelayJobs` (`events.relay`, `events.replay_dead_letter`, `events.outbox_purge`) |
| `src/lookup.ts` | `createAdapterLookup` and `bindingStore`: the contracts' `AdapterLookup` over `ops.vendor_bindings` |
| `src/env.ts` | `JOBS_POOL_MAX`, `JOBS_POLL_INTERVAL_MS`, `JOBS_STOP_TIMEOUT_MS` (edge and runner) |
| `migrations/` | The `voice_jobs` role and the `pgboss` schema it owns (now in `db/migrations/*_jobs_baseline.sql`, with the relay's tables) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## Declaring a job

A package declares its jobs in `src/jobs.ts` (AGENTS.md rule 4):

```ts
import { defineJob } from '@devresponse/voice-jobs';
import { platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { z } from 'zod';

export const rateUsage = defineJob({
  name: 'billing.rate',                       // lowercase words joined by dots
  data: z.strictObject({ orgId: z.string(), periodId: z.string() }), // IDs only
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 3_600 }, // the defaults
  timeoutSeconds: 900,                        // one attempt; then it counts as failed
  policy: 'singleton',                        // standard | singleton | stately | exclusive | short
  async run(job) {
    await withOrg(job.db, job.data.orgId, async (tx) => { /* … */ });
  },
});

// A schedule's data is fixed, so a recurring job is platform-wide: its run fans out per organization.
export const rateAll = defineJob({
  name: 'billing.rate_all',
  data: z.strictObject({}),
  policy: 'exclusive',
  schedules: [{ cron: '0 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const orgs = await withPlatform(job.db, (tx) => platformDb(tx).selectFrom('orgs').select('id').execute());
    for (const { id } of orgs) await job.send(rateUsage, { orgId: id, periodId: '…' }, { singletonKey: id });
  },
});

export const jobs = [rateUsage, rateAll];
```

- **Data is IDs only.** pg-boss's tables have no row-level security and their own retention, so a job carries IDs and flags, never a caller's number, name or words. The data is checked against its schema when sent and again when run, and refused past `JOB_DATA_MAX_BYTES`. An `orgId` field names the job's organization for its logs and its `job.dead` event.
- **Work runs as the organization.** `job.db` is the service's database; open `withOrg` or `withPlatform` on it. pg-boss's own connections can't read Voice tables.
- **Other services.** Everything else a run needs, such as the adapters, the events or another package's service, comes from `jobServices(job)` in `@devresponse/voice-api-kit`, which reads `job.services`: whatever the server passed to `startJobs({ services })` (AGENTS.md, "Services"). This library hands it over untouched.
- **Throw to fail an attempt.** It is retried per `retry`; after the last attempt the job goes to the dead letters (`jobs.dead`), the runner emits `job.dead`, and an operator can retry it by ID. Data its schema refuses at run time goes straight to the dead letters.
- **Abort on `job.signal`.** It fires when the attempt times out or the runner stops.
- **Schedules.** A schedule's data is fixed. Give a recurring job empty data and let its run send one job per organization, as above. A schedule for one organization needs a `key` of its own, so two of them don't replace each other.
- **Sending from a run.** `job.send` sends another job with the same checks as `Jobs.send`. A run that sends and then fails sends again on its retry, so pass a `singletonKey` wherever a second copy would do harm, as the fan-out above does.
- **Singletons.** A policy holds across every runner; `send(job, data, { singletonKey: orgId })` narrows it to one key, such as one per organization. A `stately` job that fails while the same job (key and data) already waits for its retry is completed, since that retry does its work (QUESTIONS.md Q11).
- **Sending in your transaction.** A route or a run that queues a job for rows it is writing passes its transaction: `send(job, data, { tx })`, with the handle `withOrg` or `withPlatform` gave it. The job then exists only if that transaction commits, so no worker starts it before the rows are there, and a rollback takes it away too (design 7.7 "Lifecycle", 10.9 step 5; QUESTIONS.md Q10). Without `tx`, a job sent inside a transaction can start before it commits and find nothing.

## Starting jobs (the runner role)

apps/server discovers every package's `src/jobs.ts` and passes what it found to `collectJobs`. The runner role then makes one call, and stops it on shutdown:

```ts
const jobs = await startJobs({
  db,                                             // createDatabase()
  definitions: collectJobs(await discoverJobs(servicePackages())),
  work: true,                                     // the edge passes false: it only sends
  events,                                         // W1-EVT's EventSink<PlatformTransaction>, for job.dead
  logger,
  services,                                       // the server's Services: each run reads them with jobServices(job)
  applicationName: 'voice-runner-jobs',
});
// …
await jobs.stop();
```

The edge passes `work: false` and no `events`: it creates any missing queue and sends, and never works, schedules or maintains. `jobs.retry(id)`, `jobs.cancel(id)` and `jobs.metrics()` back `POST /v1/ops/jobs/{id}/retry|cancel` and the queue-age dead man's switch (10.4, 13.4).

`jobs.list({ status, limit, after })` and `jobs.get(id)` back `GET /v1/ops/jobs` and the job each of those `POST`s answers (QUESTIONS.md Q9). Both read pg-boss's table through pg-boss's own pool, since the service roles can't (Q1), and only the queues of the definitions `startJobs` was given: the dead letters' copies aren't listed. A page is newest first, by creation time then ID; its `next` holds the last job's creation time to the microsecond, so pass it back unchanged (the API wraps it in its own cursor). A `JobRecord` carries the job's ID, name, organization (its data's `orgId`), state, attempts started, the last failure's error name (`timeout` when an attempt ran past its time) and when pg-boss last changed it. Its data is never shown: only `orgId` is read from it.

## The adapter lookup

```ts
const lookup = createAdapterLookup({ store: bindingStore(db), adapters, logger });
await lookup.start();                     // reads ops.vendor_bindings, then every 5 seconds
const mailer = lookup.adapterFor('email', { orgId });
// …
lookup.stop();
```

`adapters` maps each dependency to a factory per coded adapter ID, each called with the `CredentialBinding` asked for (7.5; contracts QUESTIONS.md Q4). The lookup answers synchronously from a snapshot the timer refreshes, so a switch reaches every process within one cache lifetime (`BINDING_LOOKUP.CACHE_TTL_MS`) and one read. A failed read keeps the last bindings; a row that `BindingSchema` refuses, or whose active adapter this build doesn't code, keeps that dependency's last good binding (QUESTIONS.md Q3).

## Testing

`bun test packages/jobs` and `node toolchain/testing/src/run-node.ts packages/jobs`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). `test/lookup.test.ts` runs `adapterLookupContract` over a memory store and over `ops.vendor_bindings`; `test/runner.test.ts` runs sample jobs through pg-boss, including a scheduled one, and checks that `withOrg` and `withPlatform` are refused on `pgboss.job` and `pgboss.queue`.
