# packages/calls/runner

`@devresponse/voice-calls-runner` (W1-RUN; design 4.4, 6.2 "Call runner", 9.1, 9.3, 10.2, 14.5): the call runner. Call setup and the dialer hand calls over to it, the agent's transferCall and endCall tools queue commands for it, and the runner role holds a lease on each live call, follows it at its engine and finishes its record.

| Path | What |
| --- | --- |
| `src/handoff.ts` | `PostgresCallHandoff`, the contracts' `CallHandoff`: `handOff` writes the call's `call_state` row and wakes the runners; `deliverEvents` keeps an engine's webhook events in `call_engine_events` (contracts Q258, Q260; QUESTIONS.md Q1, Q2) |
| `src/commands.ts` | `PostgresCallCommands`, the contracts' `CallCommands`: transferCall and endCall write `call_commands` rows (10.3; contracts Q148, Q149, Q237) |
| `src/factories.ts` | The factories the server wires |
| `src/tables.ts` | Kysely types of `call_engine_events` |
| `migrations/` | `call_engine_events` |

## Wiring

```ts
import { createCallCommands, createCallHandoff } from '@devresponse/voice-calls-runner';

services.domains.handoff = createCallHandoff();        // call setup (W1-SETUP) and the dialer (W2-DIAL)
services.domains.calls = createCallCommands(services); // the tool server (W1-TOOLS); reads `limits`
```

Both run in the caller's transaction and hold no state, so one of each per process is enough.

## Testing

`bun test packages/calls/runner` and `node toolchain/testing/src/run-node.ts packages/calls/runner`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). The tests run `callHandoffContract` and `callCommandsContract` against the database, and check rollbacks and tenant isolation on this package's table.
