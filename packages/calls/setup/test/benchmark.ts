// Call setup's local benchmark (W1-SETUP "Done when": p95 under 300 ms). Not a CI gate: run it by
// hand against a local Postgres 18 with pgvector (DATABASE_URL), on Bun or Node 24:
//
//   bun packages/calls/setup/test/benchmark.ts [calls]
//   node packages/calls/setup/test/benchmark.ts [calls]
//
// It creates a database of its own with every migration, seeds the test harness's two organizations,
// and times incoming calls through the route, from the signed webhook to the engine's answer: the
// number lookup, the organization's transaction (contact, limits, hours, tasks), the call row, the
// call token, the session plan, the answer and the hand-over. Vendors and other domains are the
// contracts' fakes, so this measures call setup and the database, not the network. It exits 1 when
// p95 is 300 ms or more.

import { createTestDatabase } from '@devresponse/voice-db/testing';
import { CALLER, callsOf, NUMBER_A, NUMBER_B, newSetup, ORG_A, ORG_B, seedOrgs } from './harness.ts';

const P95_BUDGET_MS = 300;
const WARMUP = 20;

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? Number.NaN;
}

async function main(): Promise<number> {
  const calls = Number.parseInt(process.argv[2] ?? '200', 10);
  if (!Number.isInteger(calls) || calls < 1) throw new TypeError('calls is a whole number above 0');
  const created = await createTestDatabase();
  try {
    const database = { ...created, ready: async () => created };
    await seedOrgs(database);
    const setup = newSetup(database);
    const times: number[] = [];
    for (let i = 0; i < WARMUP + calls; i += 1) {
      const { request } = await setup.engine.signedIncomingCall({
        routeToken: 'rt_env_openai',
        from: CALLER,
        to: i % 2 === 0 ? NUMBER_A : NUMBER_B,
      });
      const started = performance.now();
      const response = await setup.send(request);
      const elapsed = performance.now() - started;
      if (response.status !== 200) throw new Error(`call ${i} answered ${response.status}`);
      if (i >= WARMUP) times.push(elapsed);
      setup.clock.advance(1000);
    }
    // Every call must have been accepted and handed over, or the times measure refusals.
    const accepted = [...(await callsOf(database, ORG_A)), ...(await callsOf(database, ORG_B))].filter(
      (row) => row.status === 'in_progress',
    ).length;
    if (accepted !== WARMUP + calls) throw new Error(`${accepted} of ${WARMUP + calls} calls were accepted`);
    times.sort((a, b) => a - b);
    const p95 = percentile(times, 95);
    const line = (name: string, ms: number) => `${name.padEnd(4)} ${ms.toFixed(1)} ms`;
    console.log(`call setup, ${calls} incoming calls after ${WARMUP} to warm up`);
    for (const [name, p] of [
      ['p50', 50],
      ['p95', 95],
      ['p99', 99],
    ] as const) {
      console.log(line(name, percentile(times, p)));
    }
    console.log(line('max', times[times.length - 1] ?? Number.NaN));
    console.log(
      p95 < P95_BUDGET_MS ? `OK: p95 is under ${P95_BUDGET_MS} ms` : `FAIL: p95 is ${P95_BUDGET_MS} ms or more`,
    );
    return p95 < P95_BUDGET_MS ? 0 : 1;
  } finally {
    await created.dispose();
  }
}

process.exitCode = await main();
