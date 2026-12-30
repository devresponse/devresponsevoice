// Inbound calls through the engine webhook (9.1; IN-1, IN-7; briefs QUESTIONS.md Q19 to Q21): every
// reject path through the route, with a webhook signed as the fake engine signs it, and the answer
// with its plan, call row, token, events and hand-over.

import {
  BILLING_CREDITS,
  CALL_TOKEN_LIMITS,
  type CallTask,
  inboundNotice,
  PLAN_CALL_LIMIT_SECONDS,
} from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  AGENT_A,
  asCore,
  asPlatform,
  CALLER,
  callsOf,
  clearCalls,
  EDGE,
  NUMBER_A,
  NUMBER_B,
  newSetup,
  ORG_A,
  ORG_B,
  type Setup,
  seedCaller,
  seedOrgs,
} from './harness.ts';

const database = useTestDatabase();
const DEFAULT_ROUTE = 'rt_env_openai';

beforeAll(async () => {
  await seedOrgs(database);
});

let setup: Setup;

beforeEach(async () => {
  await clearCalls(database);
  await asCore(database.db, ORG_A, (db) =>
    db
      .updateTable('core.agents')
      .set({
        deleted_at: null,
        voices: JSON.stringify({ 'gpt-live': 'marin' }),
        greeting: 'Thanks for calling.',
        greeting_upload_id: null,
        transfer_targets: JSON.stringify([]),
      })
      .where('id', '=', AGENT_A)
      .execute(),
  );
  setup = newSetup(database);
});

async function ring(input: { from?: string; to?: string | null; routeToken?: string } = {}) {
  const { request, engineCallId } = await setup.engine.signedIncomingCall({
    routeToken: input.routeToken ?? DEFAULT_ROUTE,
    from: input.from ?? CALLER,
    to: input.to === undefined ? NUMBER_A : input.to,
  });
  const res = await setup.send(request);
  return { res, engineCallId, request };
}

async function allCalls() {
  return [...(await callsOf(database, ORG_A)), ...(await callsOf(database, ORG_B))];
}

describe('an inbound call that is answered', () => {
  it('answers with the plan: the notice first, the greeting, the call limit, no vendor copy', async () => {
    const { res, engineCallId } = await ring();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    const engineCall = setup.engine.call(engineCallId);
    expect(engineCall?.state).toBe('answered');
    const plan = engineCall?.plan;
    expect(plan?.greeting.notice).toBe(inboundNotice('Clinique Alpha', 'en-CA'));
    expect(plan?.greeting.text).toBe('Thanks for calling.');
    expect(plan?.greeting.fixtureUrl).toBeNull();
    expect(plan?.direction).toBe('inbound');
    expect(plan?.maxDurationSeconds).toBe(PLAN_CALL_LIMIT_SECONDS);
    expect(plan?.vendorStoresConversation).toBe(false);
    expect(plan?.delegation).toBe('responses');
    expect(plan?.voice).toBe('marin');
    expect(plan?.language).toBe('en-CA');
    expect(plan?.tools.edgeUrl).toBe(EDGE);
    expect(plan?.tools.allowedTools).not.toContain('setTaskOutcome');
    expect(plan?.tools.allowedTools).not.toContain('transferCall');
    expect(plan?.tools.allowedTools).toContain('takeMessage');
  });

  it('writes the call row, signs the token, raises call.started and hands the call over', async () => {
    const { engineCallId } = await ring();
    const [row] = await callsOf(database, ORG_A);
    expect(row?.status).toBe('in_progress');
    expect(row?.engine).toBe('gpt-live');
    expect(row?.engine_call_id).toBe(engineCallId);
    expect(row?.credential_id).toBe('env:openai');
    expect(row?.credential_version).toBe(1);
    expect(row?.from_number).toBe(CALLER);
    expect(row?.to_number).toBe(NUMBER_A);
    expect(row?.phone_number_id).toBe(`num_${ORG_A}`);
    expect(row?.answered_at).not.toBeNull();
    expect(row?.ended_at).toBeNull();

    const plan = setup.engine.call(engineCallId)?.plan;
    const claims = await (setup.services.domains.callTokens?.verify(plan?.tools.callToken ?? '') ?? Promise.reject());
    expect(claims.org).toBe(ORG_A);
    expect(claims.agent).toBe(AGENT_A);
    expect(claims.call).toBe(row?.id);
    expect(claims.direction).toBe('inbound');
    const started = Math.floor(setup.clock.now().getTime() / 1000);
    expect(claims.exp).toBe(started + PLAN_CALL_LIMIT_SECONDS + CALL_TOKEN_LIMITS.EXPIRY_AFTER_CALL_LIMIT_SECONDS);
    expect(claims.tools).toEqual(plan?.tools.allowedTools ?? []);

    expect(setup.events.forOrg(ORG_A).map((event) => event.type)).toEqual(['call.started']);
    expect(setup.handoff.fake.waiting()).toEqual([{ orgId: ORG_A, callId: row?.id ?? '' }]);
    const samples = setup.health.samples;
    expect(samples.map((sample) => [sample.dependency, sample.adapter, sample.ok])).toEqual([
      ['voice.inbound', 'gpt-live', true],
    ]);
  });

  it('uses the plan call limit the limits give, for the engine and the token alike', async () => {
    const limits = setup.limits;
    setup.services.domains.limits = {
      checkInbound: (tx, input) => limits.checkInbound(tx, input),
      clock: (tx, input) => limits.clock(tx, input),
      limitOf: (tx, limit) => limits.limitOf(tx, limit),
      effect: async (tx) => ({ ...(await limits.effect(tx)), callLimitSeconds: 600 }),
    } as typeof limits;
    const { engineCallId } = await ring();
    const plan = setup.engine.call(engineCallId)?.plan;
    expect(plan?.maxDurationSeconds).toBe(600);
    const claims = await (setup.services.domains.callTokens?.verify(plan?.tools.callToken ?? '') ?? Promise.reject());
    expect(claims.exp - claims.iat).toBe(600 + CALL_TOKEN_LIMITS.EXPIRY_AFTER_CALL_LIMIT_SECONDS);
  });

  it('answers with the first agent when the tier has no room for the number’s own', async () => {
    const second = 'agt_second';
    await asCore(database.db, ORG_A, async (db) => {
      await db
        .insertInto('core.agents')
        .values({
          id: second,
          org_id: ORG_A,
          name: 'Evening desk',
          languages: ['en-CA'],
          voices: JSON.stringify({ 'gpt-live': 'cedar' }),
          greeting: 'Good evening.',
          created_at: new Date(Date.now() + 60_000),
        })
        .execute();
      await db.updateTable('core.phone_numbers').set({ agent_id: second }).where('e164', '=', NUMBER_A).execute();
    });
    try {
      const greeting = async () => setup.engine.call((await ring()).engineCallId)?.plan?.greeting.text;
      setup.limits.seedAccount(ORG_A, { state: 'free' });
      expect(await greeting()).toBe('Thanks for calling.');
      // The call is the first agent's.
      expect((await callsOf(database, ORG_A))[0]?.agent_id).toBe(AGENT_A);
      setup.limits.seedAccount(ORG_A, { state: 'active' });
      expect(await greeting()).toBe('Good evening.');
    } finally {
      await clearCalls(database);
      await asCore(database.db, ORG_A, async (db) => {
        await db.updateTable('core.phone_numbers').set({ agent_id: AGENT_A }).where('e164', '=', NUMBER_A).execute();
        await db.deleteFrom('core.agents').where('id', '=', second).execute();
      });
    }
  });

  it("puts the organization's date, time and hours in the instructions, open or closed", async () => {
    const open = await ring();
    const instructions = setup.engine.call(open.engineCallId)?.plan?.instructions ?? '';
    expect(instructions).toContain(
      'Today is Wednesday 2026-12-09. The time now is 10:00 in the America/Toronto time zone.',
    );
    expect(instructions).toContain('The organization is open now.');

    setup.clock.advance(3 * 86_400_000); // Saturday 12 December, 10:00 in Toronto
    const closed = await ring();
    const later = setup.engine.call(closed.engineCallId)?.plan?.instructions ?? '';
    expect(later).toContain('The organization is closed now and next opens on Monday 2026-12-14 at 09:00.');
  });

  it("adds the organization's own instructions, and one line about the caller's open tasks", async () => {
    await asCore(database.db, ORG_A, (db) =>
      db
        .updateTable('core.agents')
        .set({ extra_instructions: 'Never book on Sundays.' })
        .where('id', '=', AGENT_A)
        .execute(),
    );
    const task = { purpose: 'callback', status: 'scheduled' } as CallTask;
    setup.services.domains.tasks = { listOpenForNumber: async () => [task] } as never;
    const { engineCallId } = await ring();
    const instructions = setup.engine.call(engineCallId)?.plan?.instructions ?? '';
    expect(instructions).toContain('Never book on Sundays.');
    expect(instructions).toContain('1 open outbound call task(s) for this caller');
    await asCore(database.db, ORG_A, (db) =>
      db.updateTable('core.agents').set({ extra_instructions: null }).where('id', '=', AGENT_A).execute(),
    );
  });

  it('offers transferCall only when the agent has a transfer target', async () => {
    await asCore(database.db, ORG_A, (db) =>
      db
        .updateTable('core.agents')
        .set({ transfer_targets: JSON.stringify([{ name: 'Front desk', e164: '+15145550130' }]) })
        .where('id', '=', AGENT_A)
        .execute(),
    );
    const { engineCallId } = await ring();
    expect(setup.engine.call(engineCallId)?.plan?.tools.allowedTools).toContain('transferCall');
  });

  it('uses the default greeting when the agent has none', async () => {
    await asCore(database.db, ORG_A, (db) =>
      db.updateTable('core.agents').set({ greeting: null }).where('id', '=', AGENT_A).execute(),
    );
    const { engineCallId } = await ring();
    expect(setup.engine.call(engineCallId)?.plan?.greeting.text).toBe('How can I help you today?');
  });

  it("signs the recorded greeting's clip for an engine that plays clips, and speaks the text without one", async () => {
    await asCore(database.db, ORG_A, async (db) => {
      await db
        .insertInto('core.uploads')
        .values({
          id: 'upl_greeting_1',
          org_id: ORG_A,
          kind: 'greeting',
          file_name: 'greeting.wav',
          declared_type: 'audio/wav',
          declared_size_bytes: '3',
          checked_type: 'wav',
          size_bytes: '3',
          staging_key: `staging/${ORG_A}/upl_greeting_1`,
          final_key: `orgs/${ORG_A}/files/upl_greeting_1/original`,
          storage_id: 'r2',
          // A greeting the agent names is attached (core baseline: checked, sized and moved together).
          status: 'attached',
          expires_at: new Date('2027-01-01T00:00:00Z'),
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      await db
        .updateTable('core.agents')
        .set({ greeting_upload_id: 'upl_greeting_1' })
        .where('id', '=', AGENT_A)
        .execute();
    });
    const without = await ring();
    expect(setup.engine.call(without.engineCallId)?.plan?.greeting.fixtureUrl).toBeNull();

    const format = setup.engine.can.fixtureFormat;
    if (format === null) throw new Error('the fake GPT-Live plays clips');
    const { greetingClipKey } = await import('@devresponse/voice-contracts');
    const key = greetingClipKey(ORG_A, 'upl_greeting_1', format);
    await setup.storage.put(key, new Blob([new Uint8Array([1, 2, 3])]).stream(), { contentType: format.contentType });
    const withClip = await ring();
    const url = setup.engine.call(withClip.engineCallId)?.plan?.greeting.fixtureUrl ?? '';
    expect(url).toContain(encodeURIComponent(key));
  });

  it('takes a withheld number, and keeps no number on the row', async () => {
    const { res, engineCallId } = await ring({ from: 'anonymous' });
    expect(res.status).toBe(200);
    expect(setup.engine.call(engineCallId)?.state).toBe('answered');
    const [row] = await callsOf(database, ORG_A);
    expect(row?.from_number).toBeNull();
  });

  it('answers a fallback engine in its webhook response with the plan (3b)', async () => {
    const { request, engineCallId } = await setup.ultravox.signedIncomingCall({
      routeToken: 'rt_env_ultravox',
      from: CALLER,
      to: NUMBER_A,
    });
    await asCore(database.db, ORG_A, (db) =>
      db
        .updateTable('core.agents')
        .set({ voices: JSON.stringify({ 'gpt-live': 'marin', ultravox: 'Mark' }) })
        .where('id', '=', AGENT_A)
        .execute(),
    );
    const res = await setup.send(request);
    expect(res.status).toBe(200);
    const received = setup.ultravox.receivedPlan(engineCallId, {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') ?? '' },
      body: await res.text(),
    });
    expect(received?.greeting.startsWith(inboundNotice('Clinique Alpha', 'en-CA'))).toBe(true);
    expect(received?.voice).toBe('Mark');
    const [row] = await callsOf(database, ORG_A);
    expect(row?.engine).toBe('ultravox');
  });
});

describe('an inbound call that is refused', () => {
  it('rejects a number nobody holds with 404, and leaves no row', async () => {
    const { res, engineCallId } = await ring({ to: '+15145550199' });
    expect(res.status).toBe(200);
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(404);
    expect(await allCalls()).toEqual([]);
    expect(setup.handoff.fake.handOffCalls).toEqual([]);
  });

  it('rejects a call with no dialled number (to the SIP address, without a task) with 404', async () => {
    const { engineCallId } = await ring({ to: null });
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(404);
    expect(await allCalls()).toEqual([]);
  });

  it('rejects a released number, or one held for texts only, with 404', async () => {
    const number = (fields: { released_at?: Date | null; capabilities?: string[] }) =>
      asCore(database.db, ORG_A, (db) =>
        db.updateTable('core.phone_numbers').set(fields).where('e164', '=', NUMBER_A).execute(),
      );
    await number({ released_at: new Date() });
    try {
      const released = await ring();
      expect(setup.engine.call(released.engineCallId)?.rejectedWith).toBe(404);
    } finally {
      await number({ released_at: null });
    }
    await number({ capabilities: ['sms'] });
    try {
      const textsOnly = await ring();
      expect(setup.engine.call(textsOnly.engineCallId)?.rejectedWith).toBe(404);
    } finally {
      await number({ capabilities: ['voice'] });
    }
    expect(await allCalls()).toEqual([]);
  });

  it('rejects a number with no agent, or whose agent or organization was deleted, with 404', async () => {
    await asCore(database.db, ORG_A, (db) =>
      db.updateTable('core.agents').set({ deleted_at: new Date() }).where('id', '=', AGENT_A).execute(),
    );
    const deletedAgent = await ring();
    expect(setup.engine.call(deletedAgent.engineCallId)?.rejectedWith).toBe(404);

    await asCore(database.db, ORG_A, (db) =>
      db.updateTable('core.phone_numbers').set({ agent_id: null }).where('e164', '=', NUMBER_A).execute(),
    );
    const noAgent = await ring();
    expect(setup.engine.call(noAgent.engineCallId)?.rejectedWith).toBe(404);
    await asCore(database.db, ORG_A, (db) =>
      db.updateTable('core.phone_numbers').set({ agent_id: AGENT_A }).where('e164', '=', NUMBER_A).execute(),
    );
    await asCore(database.db, ORG_A, (db) =>
      db.updateTable('core.agents').set({ deleted_at: null }).where('id', '=', AGENT_A).execute(),
    );

    await asPlatform(
      database.db,
      (db) => db.updateTable('core.orgs').set({ kit_status: 'deleted' }).where('id', '=', ORG_A).execute(),
      'core',
    );
    const deletedOrg = await ring();
    expect(setup.engine.call(deletedOrg.engineCallId)?.rejectedWith).toBe(404);
    await asPlatform(
      database.db,
      (db) => db.updateTable('core.orgs').set({ kit_status: 'active' }).where('id', '=', ORG_A).execute(),
      'core',
    );
    expect(await allCalls()).toEqual([]);
  });

  it("links the call to the caller's contact once they are on file", async () => {
    // An earlier call is linked afterwards by the runner's consumer of core.contact.created.v1
    // (modules/calls/runner/test/consumers.test.ts).
    const contacts = async () => (await callsOf(database, ORG_A)).map((row) => row.contact_id);
    await ring();
    expect(await contacts()).toEqual([null]);
    await seedCaller(database, setup, ORG_A);
    await ring();
    expect(await contacts()).toEqual([null, `con_${ORG_A}`]);
  });

  it('rejects a blocked caller with 603, and leaves an ended row with call.ended', async () => {
    await seedCaller(database, setup, ORG_A, { blocked: true });
    const { engineCallId } = await ring();
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(603);
    const [row] = await callsOf(database, ORG_A);
    expect(row?.status).toBe('ended');
    expect(row?.outcome).toBe('blocked');
    expect(row?.contact_id).toBe(`con_${ORG_A}`);
    expect(row?.billed_seconds).toBe(0);
    expect(row?.ended_at?.getTime()).toBe(row?.started_at.getTime());
    const events = setup.events.forOrg(ORG_A);
    expect(events.map((event) => event.type)).toEqual(['call.ended']);
    expect(events[0]?.data).toEqual({
      call_id: row?.id,
      agent_id: AGENT_A,
      direction: 'inbound',
      task_id: null,
      outcome: 'blocked',
      billed_seconds: 0,
    });
    expect(setup.handoff.fake.handOffCalls).toEqual([]);
  });

  it('holds credits for the call it answers, and gives them back when the engine refuses it', async () => {
    const month = () => withOrg(database.db, ORG_A, (tx) => setup.limits.counters(tx));
    await ring();
    const held = await month();
    expect(held.heldMilli).toBe(BILLING_CREDITS.CALL_HOLD_AHEAD_MILLI);
    const [row] = await callsOf(database, ORG_A);
    expect(setup.limits.callsInProgress(ORG_A).map((call) => call.callId)).toEqual([row?.id]);
    setup.engine.failNext('answer', 'unavailable');
    await ring();
    expect(await month()).toMatchObject({ heldMilli: held.heldMilli, usedMilli: 0 });
    expect(setup.limits.callsInProgress(ORG_A)).toHaveLength(1);
  });

  it('passes a call on when other calls hold the last credits', async () => {
    setup.limits.seedAccount(ORG_A, { state: 'free', remainingMilli: BILLING_CREDITS.CALL_HOLD_AHEAD_MILLI });
    const first = await ring();
    expect(setup.engine.call(first.engineCallId)?.state).toBe('answered');
    const second = await ring();
    expect(setup.engine.call(second.engineCallId)?.rejectedWith).toBe(503);
    expect((await callsOf(database, ORG_A)).map((row) => row.outcome ?? 'open').sort()).toEqual([
      'open',
      'out_of_minutes',
    ]);
    expect(setup.limits.callsInProgress(ORG_A)).toHaveLength(1);
  });

  it('passes the call on with 503 when the organization has no credits left', async () => {
    setup.limits.seedAccount(ORG_A, { state: 'free', remainingMilli: 0 });
    const { engineCallId } = await ring();
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(503);
    const [row] = await callsOf(database, ORG_A);
    expect(row?.outcome).toBe('out_of_minutes');
    expect(row?.status).toBe('ended');
    expect(setup.events.forOrg(ORG_A).map((event) => event.type)).toEqual(['call.ended']);
  });

  it('passes the call on with 503 when the organization is suspended', async () => {
    setup.limits.updateAccount(ORG_A, { suspended: true });
    const { engineCallId } = await ring();
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(503);
    const [row] = await callsOf(database, ORG_A);
    expect(row?.outcome).toBe('suspended');
  });

  it('counts each refused call as free, so the nightly check of billing misses none', async () => {
    setup.limits.seedAccount(ORG_A, { state: 'free', remainingMilli: 0 });
    await ring();
    setup.limits.updateAccount(ORG_A, { suspended: true });
    await ring();
    await seedCaller(database, setup, ORG_A, { blocked: true });
    await ring();
    const rows = await callsOf(database, ORG_A);
    expect(rows.map((row) => row.outcome).sort()).toEqual(['blocked', 'out_of_minutes', 'suspended']);
    for (const { id } of rows) {
      // Counting a call again answers how it was counted first.
      const counted = await withOrg(database.db, ORG_A, (tx) =>
        setup.limits.countCall(tx, {
          callId: id,
          direction: 'inbound',
          vendor: 'openai',
          paidBy: 'deployment',
          answered: true,
          rejected: false,
          billedSeconds: 60,
          transfersConnected: 0,
        }),
      );
      expect(counted).toMatchObject({ free: 'rejected', billedSeconds: 0, chargedMilli: 0 });
    }
  });

  it('ends the row as engine_failed and passes the call on when the engine refuses the answer', async () => {
    setup.engine.failNext('answer', 'unavailable');
    const { engineCallId } = await ring();
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(503);
    const [row] = await callsOf(database, ORG_A);
    expect(row?.status).toBe('failed');
    expect(row?.outcome).toBe('engine_failed');
    expect(row?.ended_at).not.toBeNull();
    expect(setup.events.forOrg(ORG_A).map((event) => event.type)).toEqual(['call.ended']);
    expect(setup.handoff.fake.handOffCalls).toEqual([]);
    const answer = setup.health.samples[0];
    expect(answer?.ok).toBe(false);
    expect(answer?.ok === false ? answer.failure : null).toBe('unavailable');
  });

  it('ends the row and passes the call on when the plan cannot be built (no voice for the engine)', async () => {
    await asCore(database.db, ORG_A, (db) =>
      db
        .updateTable('core.agents')
        .set({ voices: JSON.stringify({}) })
        .where('id', '=', AGENT_A)
        .execute(),
    );
    const { engineCallId } = await ring();
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(503);
    const [row] = await callsOf(database, ORG_A);
    expect(row?.outcome).toBe('engine_failed');
  });

  it('passes the call on when a service call setup needs is not wired', async () => {
    const bare = newSetup(database, { omit: ['callTokens'] });
    const { request, engineCallId } = await bare.engine.signedIncomingCall({
      routeToken: DEFAULT_ROUTE,
      from: CALLER,
      to: NUMBER_A,
    });
    expect((await bare.send(request)).status).toBe(200);
    expect(bare.engine.call(engineCallId)?.rejectedWith).toBe(503);
  });

  it('answers an empty 200 when the reject itself fails, and records it', async () => {
    setup.engine.failNext('reject', 'timeout');
    const { res } = await ring({ to: '+15145550199' });
    expect(res.status).toBe(200);
    expect(setup.health.samples.map((sample) => sample.ok)).toEqual([false]);
  });
});

describe('the webhook itself', () => {
  it('answers 401 for a signature that fails, and touches nothing', async () => {
    const { request } = await setup.engine.signedIncomingCall({
      routeToken: DEFAULT_ROUTE,
      from: CALLER,
      to: NUMBER_A,
    });
    const tampered = {
      ...request,
      body: new TextEncoder().encode(new TextDecoder().decode(request.body).replace(NUMBER_A, NUMBER_B)),
    };
    const res = await setup.send(tampered);
    expect(res.status).toBe(401);
    expect(await allCalls()).toEqual([]);
  });

  it('answers 404 for an unknown route token, and for an engine with no adapter yet', async () => {
    const { request } = await setup.engine.signedIncomingCall({
      routeToken: DEFAULT_ROUTE,
      from: CALLER,
      to: NUMBER_A,
    });
    const unknown = { ...request, url: request.url.replace(DEFAULT_ROUTE, 'rt_nobody') };
    expect((await setup.send(unknown)).status).toBe(404);
    const elevenLabs = { ...request, url: `${EDGE}/hooks/elevenlabs/${DEFAULT_ROUTE}/initiation` };
    expect((await setup.send(elevenLabs)).status).toBe(404);
    expect(await allCalls()).toEqual([]);
  });

  it('answers a webhook it has nothing to do with by an empty 200', async () => {
    const request = await setup.engine.signedOtherHook({ routeToken: DEFAULT_ROUTE });
    const res = await setup.send(request);
    expect(res.status).toBe(200);
    expect(await allCalls()).toEqual([]);
  });

  it('answers a retried webhook as the first did, and writes nothing more', async () => {
    const { request, engineCallId } = await ring();
    const again = await setup.send(request);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe('');
    expect(await callsOf(database, ORG_A)).toHaveLength(1);
    expect(setup.engine.requests().filter((r) => r.method === 'answer')).toHaveLength(1);
    expect(setup.handoff.fake.handOffCalls).toHaveLength(1);
    expect(setup.engine.call(engineCallId)?.state).toBe('answered');
  });

  it('answers a retried refusal as the first did, and writes nothing more', async () => {
    setup.limits.updateAccount(ORG_A, { suspended: true });
    const { request } = await ring();
    const again = await setup.send(request);
    expect(again.status).toBe(200);
    expect(await callsOf(database, ORG_A)).toHaveLength(1);
    expect(setup.events.forOrg(ORG_A)).toHaveLength(1);
  });

  it('logs IDs and codes only: never the caller, the number or the token', async () => {
    const { engineCallId } = await ring();
    const token = setup.engine.call(engineCallId)?.plan?.tools.callToken ?? 'none';
    const text = JSON.stringify(setup.lines);
    expect(text).not.toContain(CALLER);
    expect(text).not.toContain(NUMBER_A);
    expect(text).not.toContain(token);
  });
});
