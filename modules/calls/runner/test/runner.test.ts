// The call loop against the GPT-Live fake (W1-RUN "Done when"), on Postgres 18 with a clock the test
// moves: taking a handed-over call, turns, the greeting nudge, the hang-ups (IN-6), commands (9.1
// "Transfer"), the keypad PIN (IN-5), the running clock (14.5), webhook events (contracts Q260), the
// finish (IN-8), fencing (9.3) and drain mode.

import { CALL_TIMING, type CallContext, inboundNotice } from '@devresponse/voice-contracts';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { PostgresCallCommands } from '../src/commands.ts';
import { greetingNudge } from '../src/texts.ts';
import { type Harness, harness } from './harness.ts';
import { asOrg, asPlatform, CALLER, clearCalls, updateAgent } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_run_a';

let h: Harness;

beforeEach(async () => {
  await clearCalls(database);
  h = harness(database);
});

/** Moves the clock, then runs the timers and the polls, as the intervals would. */
async function step(runner: ReturnType<Harness['runner']>, ms: number): Promise<void> {
  // Events already emitted are handled at the time they arrived, before the clock moves.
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

async function turns(callId: string) {
  return asOrg(database.db, ORG, (db) =>
    db
      .selectFrom('calls.turns')
      .select(['seq', 'speaker', 'text', 'at_ms'])
      .where('call_id', '=', callId)
      .orderBy('seq')
      .execute(),
  );
}

async function commands(callId: string) {
  return asOrg(database.db, ORG, (db) =>
    db
      .selectFrom('calls.commands')
      .select(['id', 'kind', 'status'])
      .where('call_id', '=', callId)
      .orderBy('created_at')
      .execute(),
  );
}

/** The call's rows in billing.usage, read as the billing module. */
async function usageOf(callId: string) {
  return asOrg(
    database.db,
    ORG,
    (db) =>
      db
        .selectFrom('billing.usage')
        .select(['kind', 'quantity', 'paid_by', 'vendor', 'source_module'])
        .where('source_module', '=', 'calls')
        .where('source_id', '=', callId)
        .orderBy('kind')
        .execute(),
    'billing',
  );
}

function instructions(engineCallId: string): string[] {
  return h.engine.sessionInputs(engineCallId).flatMap((input) => (input.kind === 'instruction' ? [input.text] : []));
}

function ctx(callId: string): CallContext {
  return { orgId: ORG, agentId: `agt_${ORG}`, callId, direction: 'inbound', taskId: null, phone: CALLER, keypad: true };
}

/** Keeps the call from going silent: one loud agent audio level. */
function speak(engineCallId: string, who: 'caller' | 'agent' = 'agent'): void {
  h.engine.emit(engineCallId, { type: 'audio-level', who, rms: 0.3 });
}

describe('following a call', () => {
  it('takes a handed-over call, follows it at its engine, and keeps the lease', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    expect(await runner.sweep()).toBe(1);
    expect(runner.held).toEqual([callId]);
    expect(h.engine.call(engineCallId)?.followers).toBe(1);
    const state = await asPlatform(database.db, (db) =>
      db.selectFrom('calls.state').select(['holder', 'epoch']).where('call_id', '=', callId).executeTakeFirstOrThrow(),
    );
    expect(state.holder).toBe(runner.holder);
    expect(Number(state.epoch)).toBe(1);
    // A second sweep takes nothing more.
    expect(await h.runner().sweep()).toBe(0);
  });

  it('writes each turn once its speaker is done, with its call.turn event; partial text is never stored', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    h.engine.emit(engineCallId, { type: 'said', who: 'agent', text: 'Hello, how can ', final: false });
    h.engine.emit(engineCallId, { type: 'said', who: 'agent', text: 'I help?', final: false });
    await step(runner, 500);
    expect(await turns(callId)).toEqual([]);
    h.engine.emit(engineCallId, { type: 'said', who: 'caller', text: 'I need a cleaning.', final: true });
    await step(runner, 100);
    expect((await turns(callId)).map((t) => [t.seq, t.speaker, t.text])).toEqual([
      [0, 'agent', 'Hello, how can I help?'],
      [1, 'caller', 'I need a cleaning.'],
    ]);
    expect(h.events.ofType('call.turn').map((e) => e.data)).toMatchObject([
      { call_id: callId, seq: 0, speaker: 'agent', text: 'Hello, how can I help?' },
      { call_id: callId, seq: 1, speaker: 'caller', text: 'I need a cleaning.' },
    ]);
    // A speaker quiet for the turn gap ends their turn.
    h.engine.emit(engineCallId, { type: 'said', who: 'agent', text: 'Sure.', final: false });
    await step(runner, 2_100);
    expect((await turns(callId)).map((t) => t.text)).toEqual(['Hello, how can I help?', 'I need a cleaning.', 'Sure.']);
  });

  it('feeds webhook events with the followed ones, once per event ID across both (contracts Q260)', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    const event = h.engine.emit(engineCallId, {
      type: 'said',
      who: 'caller',
      text: 'Are you open Saturday?',
      final: true,
    });
    await withOrg(database.db, ORG, (tx) =>
      h.handoff.deliverEvents(tx, callId, [
        event,
        { id: 'hook_1', at: event.at + 1_000, type: 'said', who: 'agent', text: 'Yes, from nine.', final: true },
      ]),
    );
    await step(runner, 100);
    await step(runner, 100);
    expect((await turns(callId)).map((t) => t.text)).toEqual(['Are you open Saturday?', 'Yes, from nine.']);
  });
});

describe('the greeting nudge (9.1 "Greeting")', () => {
  it('sends the same sentence again after 4 s of silence, up to 3 times, while the agent has not spoken', async () => {
    const { engineCallId } = await h.inbound(ORG, { greeting: 'Thanks for calling Maple Dental.' });
    const runner = h.runner();
    await runner.sweep();
    const sentence = greetingNudge('Maple Dental', 'Thanks for calling Maple Dental.', 'en-CA');
    expect(sentence).toContain(inboundNotice('Maple Dental', 'en-CA'));
    await step(runner, CALL_TIMING.GREETING_NUDGE_AFTER_SILENCE_MS - 100);
    expect(instructions(engineCallId)).toEqual([]);
    for (let i = 0; i < 5; i++) await step(runner, CALL_TIMING.GREETING_NUDGE_AFTER_SILENCE_MS);
    expect(instructions(engineCallId)).toEqual([sentence, sentence, sentence]);
  });

  it('stops once the agent speaks', async () => {
    const { engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    await step(runner, CALL_TIMING.GREETING_NUDGE_AFTER_SILENCE_MS);
    speak(engineCallId);
    for (let i = 0; i < 3; i++) await step(runner, CALL_TIMING.GREETING_NUDGE_AFTER_SILENCE_MS);
    expect(instructions(engineCallId)).toHaveLength(1);
  });
});

describe('hang-ups (IN-6) and the finish (IN-8)', () => {
  it('hangs up after 75 s of silence and finishes the record in one transaction', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    speak(engineCallId);
    h.engine.emit(engineCallId, { type: 'said', who: 'agent', text: 'Hello?', final: true });
    await step(runner, CALL_TIMING.SILENCE_HANGUP_MS - 1_000);
    expect(h.engine.callIsUp(engineCallId)).toBe(true);
    await step(runner, 1_000);
    expect(h.engine.call(engineCallId)?.hungUp).toBe(true);
    const row = await call(callId);
    expect(row).toMatchObject({ status: 'ended', outcome: 'silence' });
    expect(row.ended_at).not.toBeNull();
    expect(row.billed_seconds).toBe(75);
    expect(h.events.ofType('call.ended').map((e) => e.data)).toEqual([
      {
        call_id: callId,
        agent_id: `agt_${ORG}`,
        direction: 'inbound',
        task_id: null,
        outcome: 'silence',
        billed_seconds: 75,
      },
    ]);
    expect(h.sent.map((job) => job.name).sort()).toEqual(['calls.recording', 'calls.summary']);
    expect(runner.held).toEqual([]);
    const left = await asPlatform(database.db, (db) =>
      db.selectFrom('calls.state').select('call_id').where('call_id', '=', callId).execute(),
    );
    expect(left).toEqual([]);
  });

  it("warns a minute before the plan's call limit and hangs up at it (W1-OA Q12)", async () => {
    h.limits.seedAccount(ORG, {
      state: 'managed',
      plan: { voiceMinutes: 100, textSegments: 0, transfers: 0, outbound: 'off', overage: null, callLimitSeconds: 120 },
    });
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    for (let s = 0; s < 59; s++) {
      speak(engineCallId, 'caller');
      await step(runner, 1_000);
    }
    expect(instructions(engineCallId)).toEqual([]);
    for (let s = 0; s < 2; s++) {
      speak(engineCallId, 'caller');
      await step(runner, 1_000);
    }
    expect(instructions(engineCallId)).toHaveLength(1);
    expect(instructions(engineCallId)[0]).toContain('time limit');
    for (let s = 0; s < 58; s++) {
      speak(engineCallId, 'caller');
      await step(runner, 1_000);
    }
    expect(h.engine.callIsUp(engineCallId)).toBe(true);
    speak(engineCallId, 'caller');
    await step(runner, 1_000);
    expect(h.engine.callIsUp(engineCallId)).toBe(false);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'call_limit' });
  });

  it('finishes when the caller hangs up, failing any command left', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    const commandsSvc = new PostgresCallCommands({ limits: () => h.limits });
    speak(engineCallId);
    await withOrg(database.db, ORG, (tx) => commandsSvc.endCall(tx, ctx(callId), { reason: 'caller said goodbye' }));
    h.engine.endCall(engineCallId);
    await step(runner, 10);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'completed' });
    expect((await commands(callId)).map((c) => c.status)).toEqual(['failed']);
  });
});

describe('commands (9.1 "Transfer"; IN-4)', () => {
  it('runs an end once the agent stops speaking: the goodbye', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    const commandsSvc = new PostgresCallCommands({ limits: () => h.limits });
    await withOrg(database.db, ORG, (tx) => commandsSvc.endCall(tx, ctx(callId), { reason: 'caller said goodbye' }));
    speak(engineCallId);
    await step(runner, 100);
    expect(h.engine.callIsUp(engineCallId)).toBe(true);
    await step(runner, 1_000);
    expect(h.engine.call(engineCallId)?.hungUp).toBe(true);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'completed' });
    expect((await commands(callId)).map((c) => c.status)).toEqual(['done']);
  });

  it('transfers to the target, fails it with call.transfer_failed and an offer of a message, then connects the next', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    await updateAgent(database.db, ORG, `agt_${ORG}`, {
      transfer_targets: JSON.stringify([{ name: 'Front desk', e164: '+15145550110' }]),
    });
    const runner = h.runner();
    await runner.sweep();
    const commandsSvc = new PostgresCallCommands({ limits: () => h.limits });
    await withOrg(database.db, ORG, (tx) => commandsSvc.transferCall(tx, ctx(callId), { target: 'front desk' }));
    await step(runner, 1_000);
    expect(h.engine.transfersOf(engineCallId)).toEqual(['tel:+15145550110']);
    expect((await commands(callId)).map((c) => c.status)).toEqual(['running']);
    h.engine.emit(engineCallId, { type: 'failed', phase: 'ringing', sipCode: 486 });
    await step(runner, 10);
    expect((await commands(callId)).map((c) => c.status)).toEqual(['failed']);
    expect(h.events.ofType('call.transfer_failed').map((e) => e.data)).toEqual([{ call_id: callId, reason: 'busy' }]);
    expect(instructions(engineCallId).at(-1)).toContain('take a message');

    await withOrg(database.db, ORG, (tx) => commandsSvc.transferCall(tx, ctx(callId), { target: 'Front desk' }));
    await step(runner, 1_000);
    h.engine.emit(engineCallId, { type: 'answered' });
    await step(runner, 10);
    h.engine.endCall(engineCallId);
    await step(runner, 10);
    expect((await commands(callId)).map((c) => c.status)).toEqual(['failed', 'done']);
    const ended = await call(callId);
    expect(ended).toMatchObject({ status: 'ended', outcome: 'transferred' });
    // One usage row per kind for the call: the transfer that connected, and its billed seconds.
    const usage = await usageOf(callId);
    expect(usage.map((u) => [u.kind, Number(u.quantity)])).toEqual([
      ['transfers', 1],
      ['voice_in_seconds', ended.billed_seconds],
    ]);
  });

  it('a copy that takes the call over right after a transfer went running counts its answer, or times it out', async () => {
    const commandsSvc = new PostgresCallCommands({ limits: () => h.limits });
    const expire = (callId: string) =>
      asPlatform(database.db, (db) =>
        sql`update calls.state set lease_until = now() - interval '1 second' where call_id = ${callId}`.execute(db),
      );

    // Answered after the takeover: the new holder counts it once.
    const answered = await h.inbound(ORG);
    await updateAgent(database.db, ORG, `agt_${ORG}`, {
      transfer_targets: JSON.stringify([{ name: 'Front desk', e164: '+15145550110' }]),
    });
    const first = h.runner();
    await first.sweep();
    await withOrg(database.db, ORG, (tx) =>
      commandsSvc.transferCall(tx, ctx(answered.callId), { target: 'Front desk' }),
    );
    await step(first, 1_000);
    expect((await commands(answered.callId)).map((c) => c.status)).toEqual(['running']);
    await first.stop(); // as a crash: no write after the command went running
    await expire(answered.callId);
    const second = h.runner();
    expect(await second.sweep()).toBe(1);
    h.engine.emit(answered.engineCallId, { type: 'answered' });
    await step(second, 10);
    expect((await commands(answered.callId)).map((c) => c.status)).toEqual(['done']);
    expect(h.engine.transfersOf(answered.engineCallId)).toEqual(['tel:+15145550110']);
    h.engine.endCall(answered.engineCallId);
    await step(second, 10);
    expect(await call(answered.callId)).toMatchObject({ status: 'ended', outcome: 'transferred' });

    // No outcome after the takeover: the new holder times the transfer out.
    const silent = await h.inbound(ORG);
    const third = h.runner();
    await third.sweep();
    await withOrg(database.db, ORG, (tx) => commandsSvc.transferCall(tx, ctx(silent.callId), { target: 'Front desk' }));
    await step(third, 1_000);
    await third.stop();
    await expire(silent.callId);
    const fourth = h.runner();
    expect(await fourth.sweep()).toBe(1);
    for (let i = 0; i < 61; i += 1) {
      speak(silent.engineCallId);
      await step(fourth, 1_000);
    }
    expect((await commands(silent.callId)).map((c) => c.status)).toEqual(['failed']);
    expect(h.events.ofType('call.transfer_failed').map((e) => e.data)).toEqual([
      { call_id: silent.callId, reason: null },
    ]);
  });
  it('adopts a transfer left running with nothing in call_state, and times it out', async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    await updateAgent(database.db, ORG, `agt_${ORG}`, {
      transfer_targets: JSON.stringify([{ name: 'Front desk', e164: '+15145550110' }]),
    });
    const commandsSvc = new PostgresCallCommands({ limits: () => h.limits });
    await withOrg(database.db, ORG, async (tx) => {
      await commandsSvc.transferCall(tx, ctx(callId), { target: 'Front desk' });
      await inModule(tx, 'calls', (db) =>
        db.updateTable('calls.commands').set({ status: 'running' }).where('call_id', '=', callId).execute(),
      );
    });
    const runner = h.runner();
    await runner.sweep();
    for (let i = 0; i < 62; i += 1) {
      speak(engineCallId);
      await step(runner, 1_000);
    }
    expect(h.engine.transfersOf(engineCallId)).toEqual([]);
    expect((await commands(callId)).map((c) => c.status)).toEqual(['failed']);
    expect(h.events.ofType('call.transfer_failed').map((e) => e.data)).toEqual([{ call_id: callId, reason: null }]);
  });
});

describe('the keypad PIN (IN-5)', () => {
  it('collects the digits up to #, submits them, and tells the model only the outcome', async () => {
    const pin = ['2', '5', '8', '0'];
    h.book.addContact(ORG, { phone: CALLER, name: 'Sam', pin: pin.join('') });
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    expect(
      await withOrg(database.db, ORG, (tx) => h.verification.verify(tx, ctx(callId), { method: 'pin' })),
    ).toMatchObject({
      status: 'awaiting_keypad',
    });
    await step(runner, 10);
    for (const key of [...pin, '#']) h.engine.emit(engineCallId, { type: 'key', key });
    await step(runner, 10);
    expect(instructions(engineCallId)).toEqual(['The caller typed their PIN on the keypad and it was verified.']);
    const state = await withOrg(database.db, ORG, (tx) => h.verification.state(tx, callId));
    expect(state.verified).toHaveLength(1);
    // The digits reach no turn, event or instruction.
    expect(await turns(callId)).toEqual([]);
    expect(JSON.stringify(h.events.emitted)).not.toContain(pin.join(''));
  });

  it('submits what was typed once the caller stops typing', async () => {
    h.book.addContact(ORG, { phone: CALLER, name: 'Sam', pin: ['1', '2', '3', '4'].join('') });
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    await withOrg(database.db, ORG, (tx) => h.verification.verify(tx, ctx(callId), { method: 'pin' }));
    await step(runner, 10);
    speak(engineCallId);
    for (const key of ['9', '9']) h.engine.emit(engineCallId, { type: 'key', key });
    await step(runner, 4_000);
    expect(instructions(engineCallId)).toEqual([]);
    await step(runner, 1_000);
    expect(instructions(engineCallId)).toEqual([
      'The PIN the caller typed on the keypad was not verified. Checks left on this call: 2.',
    ]);
  });
});

describe('the running clock (14.5 "During a call")', () => {
  it("runs the clock on each usage reading, and writes the call's seconds once at the finish, paid by the deployment", async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    h.engine.emit(engineCallId, { type: 'usage', billedSeconds: 30 });
    h.engine.emit(engineCallId, { type: 'usage', billedSeconds: 45 });
    await step(runner, 10);
    expect(h.limits.callsInProgress(ORG)).toHaveLength(1);
    expect(await usageOf(callId)).toEqual([]);
    h.engine.endCall(engineCallId);
    await step(runner, 10);
    expect(await call(callId)).toMatchObject({ status: 'ended', billed_seconds: 45 });
    const usage = await usageOf(callId);
    expect(usage.map((u) => [u.kind, Number(u.quantity), u.paid_by, u.vendor, u.source_module])).toEqual([
      ['voice_in_seconds', 45, 'deployment', 'gpt-live', 'calls'],
    ]);
  });

  it('warns once when no minutes are left and hangs up within 60 s, keeping the first deadline', async () => {
    h.limits.seedAccount(ORG, {
      state: 'managed',
      plan: { voiceMinutes: 0, textSegments: 0, transfers: 0, outbound: 'off', overage: null },
    });
    const { callId, engineCallId } = await h.inbound(ORG);
    const runner = h.runner();
    await runner.sweep();
    h.engine.emit(engineCallId, { type: 'usage', billedSeconds: 5 });
    await step(runner, 10);
    h.engine.emit(engineCallId, { type: 'usage', billedSeconds: 10 });
    for (let s = 0; s < 59; s++) {
      speak(engineCallId, 'caller');
      await step(runner, 1_000);
    }
    expect(instructions(engineCallId).filter((text) => text.includes('within one minute'))).toHaveLength(1);
    expect(h.engine.callIsUp(engineCallId)).toBe(true);
    await step(runner, 1_000);
    expect(await call(callId)).toMatchObject({ status: 'ended', outcome: 'no_minutes', billed_seconds: 10 });
  });
});

describe('leases (9.3)', () => {
  it("a copy whose lease was taken writes nothing more, and the new holder doesn't repeat replayed events", async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const first = h.runner();
    await first.sweep();
    h.engine.emit(engineCallId, { type: 'said', who: 'caller', text: 'First words.', final: true });
    await step(first, 10);
    await asPlatform(database.db, (db) =>
      sql`update calls.state set lease_until = now() - interval '1 second' where call_id = ${callId}`.execute(db),
    );
    const second = h.runner();
    expect(await second.sweep()).toBe(1);
    await first.renew();
    expect(first.held).toEqual([]);
    // The second copy's own follow gets the next event once; the first wrote nothing for it.
    h.engine.emit(engineCallId, { type: 'said', who: 'agent', text: 'Second words.', final: true });
    await step(second, 10);
    expect((await turns(callId)).map((t) => [t.seq, t.text])).toEqual([
      [0, 'First words.'],
      [1, 'Second words.'],
    ]);
  });

  it("the copy that takes a call over writes buffered text the old one lost, from the engine's replay (Q5)", async () => {
    const { callId, engineCallId } = await h.inbound(ORG);
    const first = h.runner();
    await first.sweep();
    const deltas = [
      h.engine.emit(engineCallId, { type: 'said', who: 'caller', text: 'I would like ', final: false }),
      h.engine.emit(engineCallId, { type: 'said', who: 'caller', text: 'a cleaning.', final: false }),
    ];
    await step(first, 10);
    await first.renew(); // call_state is saved with the deltas buffered, not written
    await first.stop();
    await asPlatform(database.db, (db) =>
      sql`update calls.state set lease_until = now() - interval '1 second' where call_id = ${callId}`.execute(db),
    );
    const second = h.runner();
    expect(await second.sweep()).toBe(1);
    // The engine replays the deltas, with the same IDs, to the new holder.
    await withOrg(database.db, ORG, (tx) => h.handoff.deliverEvents(tx, callId, deltas));
    await step(second, 10);
    await step(second, 2_500);
    expect((await turns(callId)).map((t) => [t.speaker, t.text])).toEqual([['caller', 'I would like a cleaning.']]);
  });

  it('a draining copy keeps its call to the end and takes no new one; another copy takes it', async () => {
    const one = await h.inbound(ORG);
    const draining = h.runner();
    await draining.sweep();
    let drained = false;
    const done = draining.drain().then(() => {
      drained = true;
    });
    const two = await h.inbound(ORG);
    expect(await draining.sweep()).toBe(0);
    const other = h.runner();
    expect(await other.sweep()).toBe(1);
    expect(other.held).toEqual([two.callId]);
    await step(draining, 10);
    expect(drained).toBe(false);
    h.engine.endCall(one.engineCallId);
    await step(draining, 10);
    await done;
    expect(draining.held).toEqual([]);
    expect(await call(one.callId)).toMatchObject({ status: 'ended' });
  });
});
