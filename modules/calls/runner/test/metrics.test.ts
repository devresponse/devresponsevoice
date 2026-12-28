// What the runner measures for 13.4's SLOs (contracts telemetry.ts, QUESTIONS.md Q16): one
// `voice.inbound.calls` per inbound call by who answered it, `voice.call.first_agent_audio` once per
// inbound call, both once even across a takeover, and the `lease_sweeper` dead man's switch.

import { INBOUND_CALLER_LEFT_WITHIN_MS, METRICS } from '@devresponse/voice-contracts';
import { type MetricsRecorder, recordMetrics } from '@devresponse/voice-core/testing';
import { platformDb, readDeadMansSwitches, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { type Harness, harness } from './harness.ts';
import { clearCalls } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_run_metrics';

let h: Harness;
let metrics: MetricsRecorder;

beforeEach(async () => {
  await clearCalls(database);
  h = harness(database);
  metrics = recordMetrics();
});

afterEach(() => metrics.stop());

async function step(runner: ReturnType<Harness['runner']>, ms: number): Promise<void> {
  await runner.poll();
  h.clock?.advance(ms);
  await runner.poll();
  await runner.tick();
}

function answeredBy(): unknown[] {
  return metrics.points(METRICS.INBOUND_CALLS).map((point) => [point.value, point.attributes.answered_by]);
}

describe('voice.inbound.calls and voice.call.first_agent_audio', () => {
  it("counts a call the agent answered, and times its first audio from Voice's accepting the call", async () => {
    const { engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    await step(runner, 700);
    h.engine.emit(engineCallId, { type: 'audio-level', who: 'agent', rms: 0.3 });
    await step(runner, 10);
    h.engine.emit(engineCallId, { type: 'said', who: 'agent', text: 'Hello.', final: true });
    h.engine.emit(engineCallId, { type: 'audio-level', who: 'agent', rms: 0.3 });
    await step(runner, 10);
    h.engine.endCall(engineCallId);
    await step(runner, 10);
    expect(metrics.points(METRICS.FIRST_AGENT_AUDIO)).toEqual([{ value: 700, attributes: { engine: 'gpt-live' } }]);
    expect(answeredBy()).toEqual([[1, 'agent']]);
  });

  it('ignores audio levels below speech, and counts a caller who hung up within 1.5 s as caller_left', async () => {
    const { engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    h.engine.emit(engineCallId, { type: 'audio-level', who: 'agent', rms: 0.001 });
    await step(runner, INBOUND_CALLER_LEFT_WITHIN_MS - 100);
    h.engine.endCall(engineCallId);
    await step(runner, 10);
    expect(metrics.points(METRICS.FIRST_AGENT_AUDIO)).toEqual([]);
    expect(answeredBy()).toEqual([[1, 'caller_left']]);
  });

  it('counts a call that ended later with no agent audio as nobody', async () => {
    const { engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    for (let i = 0; i < 4; i += 1) await step(runner, 500);
    h.engine.endCall(engineCallId);
    await step(runner, 10);
    expect(answeredBy()).toEqual([[1, 'nobody']]);
  });

  it('records each once when a second copy takes the call over and finishes it', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const first = h.runner();
    await first.sweep();
    await step(first, 400);
    h.engine.emit(engineCallId, { type: 'audio-level', who: 'agent', rms: 0.3 });
    await step(first, 10);
    await first.stop();
    await withPlatform(database.db, (tx) =>
      sql`update call_state set lease_until = now() - interval '1 second' where call_id = ${callId}`.execute(
        platformDb(tx),
      ),
    );
    const second = h.runner();
    expect(await second.sweep()).toBe(1);
    h.engine.emit(engineCallId, { type: 'said', who: 'agent', text: 'Still here.', final: true });
    await step(second, 10);
    h.engine.endCall(engineCallId);
    await step(second, 10);
    expect(metrics.points(METRICS.FIRST_AGENT_AUDIO)).toEqual([{ value: 400, attributes: { engine: 'gpt-live' } }]);
    expect(answeredBy()).toEqual([[1, 'agent']]);
  });
});

describe('the lease_sweeper switch', () => {
  async function beat(): Promise<Date | null> {
    const reports = await readDeadMansSwitches(database.db);
    return reports.find((report) => report.name === 'lease_sweeper')?.reportedAt ?? null;
  }

  it('beats after a sweep, at most once a minute per copy', async () => {
    const runner = h.runner();
    await runner.sweep();
    const first = await beat();
    expect(first).not.toBeNull();
    await runner.sweep();
    expect(await beat()).toEqual(first);
    h.clock?.advance(60_000);
    await runner.sweep();
    expect((await beat())?.getTime()).toBeGreaterThan(first?.getTime() ?? 0);
  });

  it("doesn't beat while draining, since its sweep doesn't reach the database", async () => {
    await h.runner().sweep();
    const before = await beat();
    const draining = h.runner();
    await draining.drain();
    expect(await draining.sweep()).toBe(0);
    expect(await beat()).toEqual(before);
  });
});
