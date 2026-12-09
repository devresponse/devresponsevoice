# packages/core

`@devresponse/voice-core` (F2, design 20.2): the building blocks every Voice package uses. It imports only the contracts, Zod and the OpenTelemetry API, and holds no database code.

| Module | What | Design |
| --- | --- | --- |
| `config.ts` | `defineEnv`, `discoverEnv`, `checkEnv`, and `intVar`, `boolVar`, `urlVar` | 20.5 F2, AGENTS.md rule 4 |
| `errors.ts` | RFC 9457 problem+json: `problem`, `problemFromError`, `problemResponse`, `ProblemSchema` | 10.4 "Errors" |
| `ids.ts` | Prefixed IDs: `newId('contact')` gives `con_…`; `ID_PREFIXES`, `isPrefixedId`, `idTime` | 10.4 "Format" |
| `logger.ts` | `createLogger`: JSON lines with bindings, trace IDs and secrets redacted | 13.4 |
| `telemetry.ts` | `withSpan(name, work)` on the OpenTelemetry API | 5 "Telemetry" |
| `metrics.ts` | `countMetric` and `recordDuration` for the contracts' metric catalog (`METRICS`), on the OpenTelemetry API | 13.4 "SLOs" |
| `workspace.ts` | `findRepoRoot`, `listPackages`, `shortName`: how discovery finds packages | AGENTS.md rule 4 |

## Environment variables

A package that reads the environment declares its variables in `src/env.ts`:

```ts
import { defineEnv, intVar, urlVar } from '@devresponse/voice-core';

export const env = defineEnv({
  roles: ['edge', 'runner'], // the default; the parser gets a variable only when a declaration names it
  vars: {
    KIT_URL: urlVar(['https:']),
    KIT_TIMEOUT_MS: intVar({ min: 100, default: 2_000 }),
  },
});
```

It reads its typed values with `env.read()`. At start the server calls `checkEnv(await discoverEnv(), role)`: every package under `apps/` and `packages/` with a `src/env.ts` is found, and every variable the role needs is checked at once. A missing or malformed variable stops the process with each problem named and no value printed. One package owns each variable; another that needs it imports the owner's `env`. An empty value counts as unset.

## Errors

A route answers any error with `problemResponse(problemFromError(error, { instance: path }))`, after logging the error. A `DomainError` keeps its code and message, with the status from `DOMAIN_ERROR_HTTP_STATUS`; a `ZodError` is a 422 whose `errors` list each field by JSON Pointer; anything else is a 500 that repeats nothing of the error. `type` is `urn:devresponse:voice:problem:<code>`, and `code` carries the same code (QUESTIONS.md Q2).

## IDs

`newId(kind)` gives `<prefix>_<26 characters>`: a ULID in lowercase Crockford base32, so IDs sort by creation time and stay within the object key alphabet (contracts QUESTIONS.md Q187). A new resource adds its prefix to `ID_PREFIXES`. Organizations and kit users keep the kit's IDs.

## Logs and traces

`createLogger({ level, bindings })` writes one JSON object per line on stdout. `child({ org_id })` adds bindings. Inside `withSpan`, each line carries `trace_id` and `span_id`. Log IDs and codes, never a caller's number, name or words (design 12). Keys that name a secret are written as `[redacted]`.

`withSpan` uses only the OpenTelemetry API: with no SDK registered, spans cost nothing. W1-OPS registers the SDK and its exporter.

## Metrics

The contracts list every metric another package records (`METRICS` in `telemetry.ts`, contracts QUESTIONS.md Q269): its name, unit, buckets and attributes, and who records it. Record one with the helpers, never with the OpenTelemetry API directly:

```ts
import { METRICS } from '@devresponse/voice-contracts';
import { countMetric, recordDuration } from '@devresponse/voice-core';

countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
recordDuration(METRICS.TOOL_DURATION, elapsedMs, { tool: 'searchKnowledge', outcome: 'ok' });
```

Each data point carries exactly the catalog's attributes. A value the catalog doesn't allow, or a `code` that isn't one, is recorded as `other`, so no ID, number, name or words reach a metric and its cardinality stays bounded. A count below 0 or a value that isn't a finite number is dropped; a duration below 0, which only two machines' clocks can give, counts as 0. With no SDK registered every call is a no-op; W1-OPS registers the SDK, its readers and exporters, and computes the SLOs from these metrics.

In tests, `recordMetrics()` from `@devresponse/voice-core/testing` registers a meter provider that keeps every data point: start it in `beforeEach`, read `points(METRICS.X)`, and `stop()` it in `afterEach`, since the global meter provider is the whole process's.

## Testing

`bun test packages/core` and `node toolchain/testing/src/run-node.ts packages/core`. No database needed.
