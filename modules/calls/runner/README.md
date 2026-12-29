# modules/calls/runner

`@devresponse/voice-calls-runner` (W1-RUN; design 4.4, 6.2 "Call runner", 9.1, 9.3, 10.2, 14.5): the call runner. Call setup and the dialer hand calls over to it, the agent's transferCall and endCall tools queue commands for it, and the runner role holds a lease on each live call, follows it at its engine and finishes its record.

| Path | What |
| --- | --- |
| `src/handoff.ts` | `PostgresCallHandoff`, the contracts' `CallHandoff`: `handOff` writes the call's `calls.state` row and wakes the runners; `deliverEvents` keeps an engine's webhook events in `calls.engine_events`, numbered per call (contracts Q258, Q260; QUESTIONS.md Q1, Q2) |
| `src/commands.ts` | `PostgresCallCommands`, the contracts' `CallCommands`: transferCall and endCall write `calls.commands` rows (10.3; contracts Q148, Q149, Q237) |
| `src/runner.ts` | `CallRunner`, one per runner copy: the sweeper, lease renewals, each call's timers and polls, `drain()` and `stop()` |
| `src/call.ts` | `HeldCall`, one call a copy holds: following it at its engine, turns, the greeting nudge, hang-ups, commands, the keypad PIN, the running clock, outbound leg progress, client delegation |
| `src/leases.ts` | Leases with epochs: `claimCalls`, `fence` (every write checks the epoch first), `releaseLease` (optionally with a wait before another copy may claim), `renewLeases` (one statement for all of a copy's calls) |
| `src/limiter.ts` | `Limiter`: the copy's calls share at most `maxTransactions` (default 8) open transactions, first come first served; lease renewals run beside it |
| `src/finish.ts` | The finish: the call's end, outcome and billed seconds, `call.ended`, commands left failed, `countCall`, the call's usage (one `billing.usage` row per kind, written as the billing module), the jobs, all in one transaction |
| `src/jobs.ts` | `calls.recording`, `calls.summary` and `calls.orphan_sweep` (every 2 minutes) |
| `src/orphans.ts` | `handOverOrphans`: live calls older than 2 minutes with no `calls.state` row are handed to the runners |
| `src/state.ts`, `src/texts.ts`, `src/timing.ts`, `src/audio.ts`, `src/delegation.ts` | The state kept per call, what the model is told, the intervals and timeouts (ring 90 s, vendor calls 5 s, delegation 20 s, retry backoff 1–30 s), the recording check, client delegation |
| `src/tables.ts` | `scoped(tx, work)`: every query runs as the calls module (`inModule(tx, 'calls')`) on `calls.calls`, `calls.state`, `calls.commands`, `calls.turns`, `calls.engine_events`, reading `core` |
| `src/env.ts` | `RUNNER_CLIENT_DELEGATION` (runner, optional, default false) |

## Wiring

```ts
import { createCallCommands, createCallHandoff, createCallRunner } from '@devresponse/voice-calls-runner';

services.domains.handoff = createCallHandoff();        // call setup (W1-SETUP) and the dialer (W2-DIAL)
services.domains.calls = createCallCommands(services); // the tool server (W1-TOOLS); reads `limits`

// The runner role only, after startJobs and the heartbeat:
const runner = createCallRunner({ services });
await runner.start();
process.on('SIGTERM', async () => {
  await runner.drain(); // keeps following its calls to their end and takes no new ones (9.3)
  await runner.stop();
});
```

`handoff` and `calls` run in the caller's transaction and hold no state. The runner reads `events`, `limits` and `credentials` (required), and `knowledge` (the warm-up), `verification` (the keypad PIN), `dialer` (outbound legs), `failover` (summaries, delegation) and `toolDispatcher` (delegation) when they are wired. Its jobs need `adapters` with `storage` and the call's engine, `credentials` and `failover`. The deploy must let a draining copy run for up to the plan's call limit (9.3; contracts Q196).

For 13.4's SLOs it records `voice.inbound.calls` (by `answered_by`) when it finishes an inbound call and `voice.call.first_agent_audio` at the agent's first audio, through core's metric helpers, and reports the `lease_sweeper` dead man's switch after a sweep, at most once a minute per copy (QUESTIONS.md Q16).

## Testing

`bun test modules/calls/runner` and `node toolchain/testing/src/run-node.ts modules/calls/runner`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). The tests run `callHandoffContract` and `callCommandsContract`, the call loop against the GPT-Live fake with a clock they move (`test/runner.test.ts`, `test/outbound.test.ts`), the jobs, and crash takeover on real time with the design's timings (`test/takeover.test.ts`, about 9 s).
