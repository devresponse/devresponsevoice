// An Out-A call the dialer handed over (9.2; contracts dialer.ts): the runner reports its leg's
// progress, records the answer, and finishes an unanswered call as busy, unbilled.

import { type CallId, METRICS, PLAN_CALL_LIMIT_SECONDS, Secret, type SessionPlan } from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type MetricsRecorder, recordMetrics } from '@devresponse/voice-core/testing';
import { orgDb, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { type Harness, harness } from './harness.ts';
import { CALLER, clearCalls, ensureOrg, insertCall, ORG_NUMBER } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_out_a';
let h: Harness;
let metrics: MetricsRecorder;

beforeEach(async () => {
  await clearCalls(database);
  h = harness(database);
  metrics = recordMetrics();
});

afterEach(() => metrics.stop());

async function placed(): Promise<{ callId: CallId; engineCallId: string }> {
  await ensureOrg(database, ORG);
  const callId = newId('call');
  const plan: SessionPlan = {
    orgId: ORG,
    agentId: `agt_${ORG}`,
    callId,
    direction: 'outbound',
    instructions: 'Remind the person of their appointment.',
    greeting: { notice: null, text: 'Hello, this is the automated assistant for Maple Dental.', fixtureUrl: null },
    voice: 'marin',
    language: 'en-CA',
    tools: { edgeUrl: 'https://edge.example.test', callToken: 'call-token', allowedTools: [] },
    delegation: 'responses',
    vendorStoresConversation: false,
    maxDurationSeconds: PLAN_CALL_LIMIT_SECONDS,
  };
  const placeCall = h.engine.placeCall;
  if (placeCall === undefined) throw new Error('the GPT-Live fake places calls');
  const { engineCallId } = await placeCall({
    to: CALLER,
    from: ORG_NUMBER,
    trunk: {
      carrier: 'twilio',
      uri: 'sips:trunk.example.test:5061',
      auth: { username: 'voice', password: new Secret(['made', 'up'].join('-')) },
    },
    plan,
  });
  await withOrg(database.db, ORG, async (tx) => {
    await insertCall(tx, callId, {
      direction: 'outbound',
      engineCallId,
      answeredAt: null,
      status: 'ringing',
      taskId: 'task_1',
    });
    await h.handoff.handOff(tx, callId);
  });
  return { callId, engineCallId };
}

async function step(runner: ReturnType<Harness['runner']>, ms: number): Promise<void> {
  await runner.poll();
  h.clock?.advance(ms);
  await runner.poll();
  await runner.tick();
}

async function call(callId: CallId) {
  return withOrg(database.db, ORG, (tx) =>
    orgDb(tx).selectFrom('calls').selectAll().where('id', '=', callId).executeTakeFirstOrThrow(),
  );
}

describe('an outbound call (9.2)', () => {
  it("reports the leg's ringing and answer to the dialer and records the answer", async () => {
    const { callId, engineCallId } = await placed();
    const runner = h.runner();
    await runner.sweep();
    h.engine.emit(engineCallId, { type: 'ringing' });
    h.engine.emit(engineCallId, { type: 'answered' });
    await step(runner, 10);
    expect(h.dialer.reportsOf(ORG).map((report) => [report.callId, report.leg, report.progress.kind])).toEqual([
      [callId, { engineCallId }, 'ringing'],
      [callId, { engineCallId }, 'answered'],
    ]);
    const row = await call(callId);
    expect(row.status).toBe('in_progress');
    expect(row.answered_at).not.toBeNull();
    expect(h.events.ofType('call.updated').map((e) => e.data)).toEqual([
      { call_id: callId, status: 'in_progress', route: null, failover: false },
    ]);
    h.engine.emit(engineCallId, { type: 'usage', billedSeconds: 20 });
    h.engine.endCall(engineCallId);
    await step(runner, 10);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'completed', billed_seconds: 20 });
    // 13.4: outbound calls are neither counted nor timed.
    expect(metrics.points(METRICS.INBOUND_CALLS)).toEqual([]);
    expect(metrics.points(METRICS.FIRST_AGENT_AUDIO)).toEqual([]);
  });

  it('finishes a call nobody answered as busy, unbilled and with no jobs (briefs Q23: the SIP code as received)', async () => {
    const { callId, engineCallId } = await placed();
    const runner = h.runner();
    await runner.sweep();
    h.engine.emit(engineCallId, { type: 'failed', phase: 'ringing', sipCode: 486 });
    await step(runner, 10);
    expect(h.dialer.reportsOf(ORG).map((report) => report.progress)).toEqual([
      { kind: 'failed', phase: 'ringing', sipCode: 486, failure: null },
    ]);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'busy', billed_seconds: 0 });
    expect(h.sent).toEqual([]);
  });
});
