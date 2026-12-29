// What the runner does when something fails under it (review 08471da, items 2, 3, 12, 15, 36, 38): a
// finish or a hang-up that fails is tried again with backoff and never leaves the call stuck; a call
// that couldn't be started is given back; a call whose credential is gone ends as engine_failed; an
// unanswered outbound call ends at the ring deadline; the lease is renewed beside a call's work queue;
// a state that doesn't parse keeps its turn numbers. Failures are injected, never timed.

import { type CallId, PLAN_CALL_LIMIT_SECONDS, Secret, type SessionPlan } from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { PostgresCallCommands } from '../src/commands.ts';
import { jobs, orphanSweepJob } from '../src/jobs.ts';
import { Limiter } from '../src/limiter.ts';
import { handOverOrphans } from '../src/orphans.ts';
import { readState } from '../src/state.ts';
import { FINISH_ATTEMPTS, HANGUP_ATTEMPTS } from '../src/timing.ts';
import { withTimeout } from '../src/util.ts';
import { type Harness, harness } from './harness.ts';
import { asOrg, asPlatform, CALLER, clearCalls, ensureOrg, insertCall, ORG_NUMBER } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_rob_a';
let h: Harness;

beforeEach(async () => {
  await clearCalls(database);
  h = harness(database);
});

async function step(runner: ReturnType<Harness['runner']>, ms: number): Promise<void> {
  await runner.poll();
  h.clock?.advance(ms);
  await runner.poll();
  await runner.tick();
}

async function call(callId: string) {
  return asOrg(database.db, ORG, (db) =>
    db.selectFrom('calls.calls').selectAll().where('id', '=', callId).executeTakeFirstOrThrow(),
  );
}

async function stateRow(callId: string) {
  return asOrg(database.db, ORG, (db) =>
    db
      .selectFrom('calls.state')
      .select(['holder', 'epoch', 'state', sql<boolean>`lease_until > now()`.as('leased')])
      .where('call_id', '=', callId)
      .executeTakeFirst(),
  );
}

function hangUps(): number {
  return h.engine.requests().filter((request) => request.method === 'hangUp').length;
}

/** Lets the call's lease lapse now, as if its given-back wait had passed. */
async function lapse(callId: string): Promise<void> {
  await asPlatform(database.db, (db) =>
    sql`update calls.state set lease_until = now() - interval '1 second' where call_id = ${callId}`.execute(db),
  );
}

/** An Out-A call placed at the fake engine, written as the dialer does and handed over, started at the test's clock. */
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
    await insertCall(tx, callId, { direction: 'outbound', engineCallId, answeredAt: null, status: 'ringing' });
    await h.handoff.handOff(tx, callId);
  });
  await asOrg(database.db, ORG, (db) =>
    db.updateTable('calls.calls').set({ started_at: h.now() }).where('id', '=', callId).execute(),
  );
  return { callId, engineCallId };
}

describe('a finish that fails (review 2)', () => {
  it('is tried again on a later tick, with backoff, and the call ends; drain resolves', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    const countCall = h.limits.countCall.bind(h.limits);
    let refusals = 2;
    h.limits.countCall = (tx, usage) =>
      refusals-- > 0 ? Promise.reject(new Error('deadlock detected')) : countCall(tx, usage);
    h.engine.endCall(engineCallId);
    await step(runner, 10);
    expect((await call(callId)).ended_at).toBeNull();
    expect(runner.held).toEqual([callId]);
    const drained = runner.drain();
    // The first retry waits retryMinMs (1 s); a tick before then does nothing.
    await step(runner, 500);
    expect(refusals).toBe(1);
    await step(runner, 600);
    expect(refusals).toBe(0);
    expect((await call(callId)).ended_at).toBeNull();
    // The second waits 2 s, then the finish goes through.
    await step(runner, 2_000);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'completed' });
    expect(runner.held).toEqual([]);
    await drained;
    expect(await stateRow(callId)).toBeUndefined();
  });

  it(`gives the call back, state saved, after ${FINISH_ATTEMPTS} failures; the next holder finishes it`, async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const first = h.runner();
    await first.sweep();
    const countCall = h.limits.countCall.bind(h.limits);
    let broken = true;
    h.limits.countCall = (tx, usage) => (broken ? Promise.reject(new Error('billing refused')) : countCall(tx, usage));
    const commands = new PostgresCallCommands({ limits: () => h.limits });
    await withOrg(database.db, ORG, (tx) =>
      commands.endCall(
        tx,
        { orgId: ORG, agentId: `agt_${ORG}`, callId, direction: 'inbound', taskId: null, phone: CALLER, keypad: true },
        { reason: 'bye' },
      ),
    );
    for (let i = 0; i < FINISH_ATTEMPTS + 1; i++) await step(first, 40_000);
    expect(first.held).toEqual([]);
    const row = await stateRow(callId);
    if (row === undefined) throw new Error('the call has no state row');
    expect(row.holder).toBeNull();
    expect((row.state as { outcome: string | null }).outcome).toBe('completed');
    expect((await call(callId)).ended_at).toBeNull();
    broken = false;
    await lapse(callId);
    const second = h.runner();
    expect(await second.sweep()).toBe(1);
    // The engine no longer has the call (the first copy hung it up): the new holder finishes it.
    expect(h.engine.callIsUp(engineCallId)).toBe(false);
    await step(second, 10);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'completed' });
  });
});

describe('a hang-up the engine refuses (review 2)', () => {
  it('is tried again with backoff, not on every tick, and the call ends once the engine takes it', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    h.engine.failNext('hangUp', 'unavailable');
    const commands = new PostgresCallCommands({ limits: () => h.limits });
    await withOrg(database.db, ORG, (tx) =>
      commands.endCall(
        tx,
        { orgId: ORG, agentId: `agt_${ORG}`, callId, direction: 'inbound', taskId: null, phone: CALLER, keypad: true },
        { reason: 'bye' },
      ),
    );
    await step(runner, 10);
    expect(hangUps()).toBe(1);
    await step(runner, 250);
    await step(runner, 250);
    expect(hangUps()).toBe(1);
    expect(h.engine.callIsUp(engineCallId)).toBe(true);
    await step(runner, 600);
    expect(hangUps()).toBe(2);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'completed' });
  });

  it(`finishes the record anyway after ${HANGUP_ATTEMPTS} refusals`, async () => {
    const { callId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    for (let i = 0; i < HANGUP_ATTEMPTS; i++) h.engine.failNext('hangUp', 'unavailable');
    const commands = new PostgresCallCommands({ limits: () => h.limits });
    await withOrg(database.db, ORG, (tx) =>
      commands.endCall(
        tx,
        { orgId: ORG, agentId: `agt_${ORG}`, callId, direction: 'inbound', taskId: null, phone: CALLER, keypad: true },
        { reason: 'bye' },
      ),
    );
    for (let i = 0; i < HANGUP_ATTEMPTS + 1; i++) await step(runner, 40_000);
    expect(hangUps()).toBe(HANGUP_ATTEMPTS);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'completed' });
    expect(runner.held).toEqual([]);
  });
});

describe('a call that could not be started (review 3)', () => {
  it('is given back with a wait, not held unfollowed, and a later sweep follows it', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const effect = h.limits.effect.bind(h.limits);
    let refusals = 1;
    h.limits.effect = (tx) => (refusals-- > 0 ? Promise.reject(new Error('connection reset')) : effect(tx));
    const runner = h.runner();
    expect(await runner.sweep()).toBe(1);
    expect(runner.held).toEqual([]);
    const row = await stateRow(callId);
    expect(row).toMatchObject({ holder: null, leased: true });
    // Not taken again while the wait runs.
    expect(await runner.sweep()).toBe(0);
    await lapse(callId);
    expect(await runner.sweep()).toBe(1);
    expect(runner.held).toEqual([callId]);
    expect(h.engine.call(engineCallId)?.followers).toBe(1);
  });
});

describe('a call whose engine credential is gone (review 12)', () => {
  it('ends as engine_failed instead of being given back to every sweep', async () => {
    await ensureOrg(database, ORG);
    const callId = newId('call');
    await withOrg(database.db, ORG, async (tx) => {
      await insertCall(tx, callId, {
        engineCallId: 'gpt-live-gone',
        credentialId: 'cred_removed',
        credentialVersion: 1,
      });
      await h.handoff.handOff(tx, callId);
    });
    const runner = h.runner();
    expect(await runner.sweep()).toBe(1);
    expect(runner.held).toEqual([]);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'engine_failed' });
    expect(await stateRow(callId)).toBeUndefined();
    expect(await runner.sweep()).toBe(0);
  });
});

describe('the ring deadline for outbound calls (review 36)', () => {
  it('cancels a leg nobody answered and ends the call as no_answer, telling the dialer', async () => {
    const { callId, engineCallId } = await placed();
    const runner = h.runner();
    await runner.sweep();
    h.engine.emit(engineCallId, { type: 'ringing' });
    await step(runner, runner.timings.ringTimeoutMs - 1_000);
    expect((await call(callId)).ended_at).toBeNull();
    await step(runner, 1_000);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'no_answer', billed_seconds: 0 });
    expect(h.engine.callIsUp(engineCallId)).toBe(false);
    expect(h.dialer.reportsOf(ORG).map((report) => report.progress)).toEqual([
      { kind: 'ringing' },
      { kind: 'failed', phase: 'ringing', sipCode: 408, failure: null },
    ]);
  });

  it('ends a call whose leg the dialer never recorded as failed', async () => {
    await ensureOrg(database, ORG);
    const callId = newId('call');
    await withOrg(database.db, ORG, async (tx) => {
      await insertCall(tx, callId, { direction: 'outbound', engineCallId: null, answeredAt: null, status: 'ringing' });
      await h.handoff.handOff(tx, callId);
    });
    await asOrg(database.db, ORG, (db) =>
      db.updateTable('calls.calls').set({ started_at: h.now() }).where('id', '=', callId).execute(),
    );
    const runner = h.runner();
    await runner.sweep();
    for (let waited = 0; waited <= runner.timings.ringTimeoutMs; waited += 30_000) await step(runner, 30_000);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'failed' });
  });
});

describe('leases beside the work queue (review 15)', () => {
  it("renews a call's lease while its queue waits on slow work, and saves its state once that ends", async () => {
    const { callId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    // A barrier: the poll's keypad check waits until the test lets it go.
    let release: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = h.verification.state.bind(h.verification);
    h.verification.state = async (tx, id) => {
      await barrier;
      return state(tx, id);
    };
    const polling = runner.poll();
    await asPlatform(database.db, (db) =>
      sql`update calls.state set lease_until = now() + interval '50 milliseconds' where call_id = ${callId}`.execute(
        db,
      ),
    );
    const renewing = runner.renew();
    // The lease is renewed before the queue frees up: lease_until is the full lease ahead again.
    for (let i = 0; i < 100; i++) {
      const row = await asOrg(database.db, ORG, (db) =>
        db
          .selectFrom('calls.state')
          .select(sql<boolean>`lease_until > now() + interval '500 milliseconds'`.as('renewed'))
          .where('call_id', '=', callId)
          .executeTakeFirstOrThrow(),
      );
      if (row.renewed) break;
      await new Promise((resolve) => setImmediate(resolve));
      if (i === 99) throw new Error('the lease was not renewed while the queue was busy');
    }
    release();
    await polling;
    await renewing;
    expect(runner.held).toEqual([callId]);
  });

  it('stops a call whose lease another copy took, found by the renewal', async () => {
    const { callId } = await h.inbound(ORG);
    const first = h.runner();
    await first.sweep();
    await lapse(callId);
    const second = h.runner();
    expect(await second.sweep()).toBe(1);
    await first.renew();
    expect(first.held).toEqual([]);
    expect(second.held).toEqual([callId]);
  });

  it('runs at most its cap of work at once, first come first served', async () => {
    const limiter = new Limiter(2);
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    const job = (name: string) =>
      limiter.run(async () => {
        order.push(`start ${name}`);
        await new Promise<void>((resolve) => gates.set(name, resolve));
        order.push(`end ${name}`);
      });
    const all = ['a', 'b', 'c', 'd'].map(job);
    await new Promise((resolve) => setImmediate(resolve));
    expect([limiter.running, limiter.waiting]).toEqual([2, 2]);
    gates.get('a')?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['start a', 'start b', 'end a', 'start c']);
    gates.get('b')?.();
    await new Promise((resolve) => setImmediate(resolve));
    gates.get('c')?.();
    await new Promise((resolve) => setImmediate(resolve));
    gates.get('d')?.();
    await Promise.all(all);
    expect([limiter.running, limiter.waiting]).toEqual([0, 0]);
  });

  it('gives up on an engine request after its timeout, and hands a late answer to `late`', async () => {
    let resolveLate: (value: string) => void = () => undefined;
    const hanging = new Promise<string>((resolve) => {
      resolveLate = resolve;
    });
    const lates: string[] = [];
    const error = await withTimeout(hanging, 1, 'gpt-live', 'follow', (value) => lates.push(value)).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ name: 'VendorError', kind: 'timeout', adapter: 'gpt-live' });
    resolveLate('session');
    await hanging;
    await new Promise((resolve) => setImmediate(resolve));
    expect(lates).toEqual(['session']);
  });
});

describe('a state that does not parse (review 38)', () => {
  it('keeps every field that parses on its own', () => {
    const state = readState({ turnSeq: 'seven', webhookSeq: '12', outcome: 'silence', recentIds: 'x' });
    expect(state).toMatchObject({ turnSeq: 0, webhookSeq: '12', outcome: 'silence', recentIds: [] });
  });

  it("raises turnSeq past the call's last turn, so the next turn is written", async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    await asOrg(database.db, ORG, (db) =>
      db
        .insertInto('calls.turns')
        .values(
          [0, 1, 2].map((seq) => ({
            org_id: ORG,
            call_id: callId,
            seq,
            speaker: 'caller',
            text: `t${seq}`,
            at_ms: seq,
          })),
        )
        .execute(),
    );
    await asPlatform(database.db, (db) =>
      sql`update calls.state set state = '{"turnSeq": -1}'::jsonb where call_id = ${callId}`.execute(db),
    );
    const runner = h.runner();
    await runner.sweep();
    h.engine.emit(engineCallId, { type: 'said', who: 'caller', text: 'Next words.', final: true });
    await step(runner, 10);
    const turns = await asOrg(database.db, ORG, (db) =>
      db.selectFrom('calls.turns').select(['seq', 'text']).where('call_id', '=', callId).orderBy('seq').execute(),
    );
    expect(turns.map((t) => [t.seq, t.text])).toEqual([
      [0, 't0'],
      [1, 't1'],
      [2, 't2'],
      [3, 'Next words.'],
    ]);
    expect(runner.held).toEqual([callId]);
  });
});

describe("the operator's hang-up of a call no runner followed (review 11)", () => {
  const end = (callId: string, direction: 'inbound' | 'outbound') =>
    withOrg(database.db, ORG, async (tx) => {
      const commands = new PostgresCallCommands({ limits: () => h.limits });
      const ctx =
        direction === 'inbound'
          ? ({
              orgId: ORG,
              agentId: `agt_${ORG}`,
              callId,
              direction,
              taskId: null,
              phone: CALLER,
              keypad: true,
            } as const)
          : ({ orgId: ORG, agentId: `agt_${ORG}`, callId, direction, taskId: 'task_1', phone: CALLER } as const);
      await commands.endCall(tx, ctx, { reason: 'Ended by DevResponse staff: abuse' });
      // As calls/history ops.ts does, in the same transaction.
      await h.handoff.handOff(tx, callId);
    });

  it('a runner takes the call it hands over, hangs it up at the engine and ends it', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    // Call setup's handoff_failed: the call runs at the engine with no state row.
    await asPlatform(database.db, (db) => db.deleteFrom('calls.state').where('call_id', '=', callId).execute());
    const runner = h.runner();
    expect(await runner.sweep()).toBe(0);
    await end(callId, 'inbound');
    expect(await runner.sweep()).toBe(1);
    await step(runner, 10);
    expect(h.engine.callIsUp(engineCallId)).toBe(false);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'completed' });
  });

  it('cancels an outbound leg that was not answered yet', async () => {
    const { callId, engineCallId } = await placed();
    const runner = h.runner();
    await runner.sweep();
    await end(callId, 'outbound');
    await step(runner, 10);
    expect(h.engine.callIsUp(engineCallId)).toBe(false);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'failed', billed_seconds: 0 });
  });
});

describe('the orphan sweep (review 16)', () => {
  /** A call whose hand-over failed in call setup: no state row, its answer rolled back with it. */
  async function orphan(minutesAgo: number): Promise<{ callId: string; engineCallId: string }> {
    const placed = await h.inbound(ORG);
    await asPlatform(database.db, async (db) => {
      await db.deleteFrom('calls.state').where('call_id', '=', placed.callId).execute();
      await sql`update calls.calls set status = 'ringing', answered_at = null,
        started_at = now() - make_interval(mins => ${minutesAgo}) where id = ${placed.callId}`.execute(db);
    });
    return placed;
  }

  it('hands over live calls no runner follows, older than 2 minutes; the runner records the answer', async () => {
    const old = await orphan(3);
    const fresh = await orphan(0);
    const ended = await orphan(3);
    await asPlatform(database.db, (db) =>
      db
        .updateTable('calls.calls')
        .set({ ended_at: new Date(), status: 'ended' })
        .where('id', '=', ended.callId)
        .execute(),
    );
    expect(await handOverOrphans(h.services)).toEqual([old.callId]);
    expect(await handOverOrphans(h.services)).toEqual([]);
    const runner = h.runner();
    expect(await runner.sweep()).toBe(1);
    expect(h.engine.call(old.engineCallId)?.followers).toBe(1);
    const row = await call(old.callId);
    expect(row.status).toBe('in_progress');
    expect(row.answered_at?.getTime()).toBe(row.started_at.getTime());
    expect(h.events.ofType('call.started').map((e) => e.data)).toEqual([
      { call_id: old.callId, agent_id: `agt_${ORG}`, direction: 'inbound', task_id: null },
    ]);
    expect(fresh.callId).not.toBe(old.callId);
  });

  it('ends an orphan its engine no longer has as failed, unbilled', async () => {
    const gone = await orphan(5);
    h.engine.endCall(gone.engineCallId);
    await handOverOrphans(h.services);
    const runner = h.runner();
    await runner.sweep();
    expect(await call(gone.callId)).toMatchObject({ status: 'ended', outcome: 'failed', billed_seconds: 0 });
    expect(runner.held).toEqual([]);
  });

  it('is a scheduled job of the runner package', () => {
    expect(orphanSweepJob.schedules).toEqual([{ cron: '*/2 * * * *', tz: 'UTC', data: {} }]);
    expect(jobs).toContain(orphanSweepJob);
  });
});
