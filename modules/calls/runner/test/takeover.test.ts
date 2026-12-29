// Crash takeover on real time and the design's timings (9.3: "a crashed runner's leases lapse after
// 10 s, and a sweeper on every copy takes them over"; W1-RUN "Done when": within 10 s).

import { CALL_TIMING } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import type { CallRunner } from '../src/runner.ts';
import { harness } from './harness.ts';
import { clearCalls } from './helpers.ts';

const database = useTestDatabase();
const started: CallRunner[] = [];

afterEach(async () => {
  for (const runner of started.splice(0)) await runner.stop();
});

async function until(check: () => boolean, withinMs: number): Promise<number> {
  const from = Date.now();
  while (Date.now() - from < withinMs) {
    if (check()) return Date.now() - from;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`not within ${withinMs} ms`);
}

describe('crash takeover (9.3)', () => {
  it(
    "another copy takes a crashed copy's call within 10 s and follows it again",
    async () => {
      await clearCalls(database);
      const h = harness(database, { realTime: true });
      const crashed = h.runner({ timers: true, timings: {} });
      const survivor = h.runner({ timers: true, timings: {} });
      started.push(crashed, survivor);
      await crashed.start();
      const { callId, engineCallId } = await h.inbound('org_takeover');
      await until(() => crashed.held.includes(callId), 3_000);
      await survivor.start();
      // A crash: the copy stops without a write, and its channel to the engine goes with it.
      await crashed.stop();
      expect(h.engine.call(engineCallId)?.followers).toBe(0);
      const took = await until(() => survivor.held.includes(callId), CALL_TIMING.LEASE_LAPSE_MS + 2_000);
      expect(took).toBeLessThanOrEqual(CALL_TIMING.LEASE_LAPSE_MS);
      await until(() => h.engine.call(engineCallId)?.followers === 1, 2_000);
    },
    { timeout: 20_000 },
  );
});
