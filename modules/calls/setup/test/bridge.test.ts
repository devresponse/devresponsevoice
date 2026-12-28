// Out-B bridges (9.2 step 3; contracts Q12): the carrier sends the callee to the engine with
// `X-DR-Task`, and call setup answers with the outbound plan only for a task whose leg waits for it.

import type { CallTask, OrgTransaction } from '@devresponse/voice-contracts';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  AGENT_A,
  CALLER,
  callsOf,
  NUMBER_A,
  newSetup,
  ORG_A,
  ORG_B,
  OUT_B_ROUTE,
  type Setup,
  seedOrgs,
} from './harness.ts';

const database = useTestDatabase();
const TASK = 'task_bridge_1';
const CALL = 'call_bridge_1';

beforeAll(async () => {
  await seedOrgs(database);
});

let setup: Setup;
let task: CallTask;

function stubTasks(): void {
  setup.services.domains.tasks = {
    get: async (tx: OrgTransaction, id: string) => (tx.orgId === ORG_A && id === TASK ? structuredClone(task) : null),
    listOpenForNumber: async () => [],
  } as never;
}

beforeEach(async () => {
  await withPlatform(database.db, (tx) => platformDb(tx).deleteFrom('calls').execute());
  await withOrg(database.db, ORG_A, (tx) =>
    orgDb(tx)
      .insertInto('calls')
      .values({
        id: CALL,
        org_id: ORG_A,
        agent_id: AGENT_A,
        direction: 'outbound',
        from_number: NUMBER_A,
        to_number: CALLER,
        phone_number_id: `num_${ORG_A}`,
        engine: 'gpt-live',
        route: OUT_B_ROUTE,
        credential_id: 'env:openai',
        credential_version: 1,
        task_id: TASK,
        status: 'ringing',
        started_at: new Date('2026-12-09T14:59:30Z'),
      })
      .execute(),
  );
  setup = newSetup(database);
  setup.contacts.seedContact(ORG_A, { id: 'con_jamie', phone: CALLER, name: 'Jamie Tremblay' });
  task = {
    id: TASK,
    contactId: 'con_jamie',
    phone: CALLER,
    purpose: 'callback',
    goal: 'Call back about the message left this morning.',
    subject: null,
    campaignId: null,
    notBefore: new Date('2026-12-09T14:00:00Z'),
    notAfter: null,
    allowTransfer: false,
    status: 'in_progress',
    attempts: 0,
    routeFailures: 0,
    nextAttemptAt: null,
    lastAttemptAt: null,
    lastAttemptOutcome: null,
    lastCallId: null,
    lastReason: null,
  } as CallTask;
  stubTasks();
});

async function bridge(input: { routeToken?: string; taskId?: string } = {}) {
  const { request, engineCallId } = await setup.engine.signedIncomingCall({
    routeToken: input.routeToken ?? 'rt_env_openai',
    from: NUMBER_A,
    to: null,
    taskId: input.taskId ?? TASK,
  });
  const res = await setup.send(request);
  return { res, engineCallId, request };
}

describe('an Out-B bridge', () => {
  it('answers with the outbound plan: no notice, the fixed opening, the task purpose, outbound tools', async () => {
    const { res, engineCallId } = await bridge();
    expect(res.status).toBe(200);
    const plan = setup.engine.call(engineCallId)?.plan;
    expect(plan?.direction).toBe('outbound');
    expect(plan?.callId).toBe(CALL);
    expect(plan?.greeting.notice).toBeNull();
    expect(plan?.greeting.text).toBe(
      'Hello, this is the automated assistant for Clinique Alpha. This call is recorded. Am I speaking with Jamie?',
    );
    expect(plan?.instructions).toContain("The call's purpose is callback.");
    expect(plan?.tools.allowedTools).toContain('setTaskOutcome');
    expect(plan?.tools.allowedTools).not.toContain('transferCall');
    const claims = await (setup.services.domains.callTokens?.verify(plan?.tools.callToken ?? '') ?? Promise.reject());
    expect(claims.direction).toBe('outbound');
    expect(claims.direction === 'outbound' ? claims.task : null).toBe(TASK);
  });

  it("writes the engine's call ID on the dialer's row, and hands the call over", async () => {
    const { engineCallId } = await bridge();
    const [row] = await callsOf(database, ORG_A);
    expect(row?.engine_call_id).toBe(engineCallId);
    expect(row?.status).toBe('ringing');
    expect(setup.handoff.fake.waiting()).toEqual([{ orgId: ORG_A, callId: CALL }]);
    expect(setup.events.emitted).toEqual([]);
    expect(setup.health.samples.map((sample) => [sample.dependency, sample.ok])).toEqual([['voice.outbound', true]]);
  });

  it('answers a retried bridge as the first did, and writes nothing more', async () => {
    const { request } = await bridge();
    const again = await setup.send(request);
    expect(again.status).toBe(200);
    expect(setup.engine.requests().filter((r) => r.method === 'answer')).toHaveLength(1);
  });

  it('rejects with 404 a task with no call, or one that is no longer in progress', async () => {
    const unknown = await bridge({ taskId: 'task_nobody' });
    expect(setup.engine.call(unknown.engineCallId)?.rejectedWith).toBe(404);
    task = { ...task, status: 'done' };
    const done = await bridge();
    expect(setup.engine.call(done.engineCallId)?.rejectedWith).toBe(404);
    const [row] = await callsOf(database, ORG_A);
    expect(row?.engine_call_id).toBeNull();
  });

  it('rejects with 404 a bridge already taken, an ended call, or a route where the engine dials', async () => {
    await bridge();
    const second = await bridge();
    expect(setup.engine.call(second.engineCallId)?.rejectedWith).toBe(404);

    await withOrg(database.db, ORG_A, (tx) =>
      orgDb(tx).updateTable('calls').set({ engine_call_id: null, route: 'A-oa-tw' }).where('id', '=', CALL).execute(),
    );
    const engineDials = await bridge();
    expect(setup.engine.call(engineDials.engineCallId)?.rejectedWith).toBe(404);

    await withOrg(database.db, ORG_A, (tx) =>
      orgDb(tx).updateTable('calls').set({ route: OUT_B_ROUTE, ended_at: new Date() }).where('id', '=', CALL).execute(),
    );
    const ended = await bridge();
    expect(setup.engine.call(ended.engineCallId)?.rejectedWith).toBe(404);
  });

  it("rejects with 404 another organization's own credential, or one the dialer didn't resolve for the call", async () => {
    const own = setup.credentials.save({
      orgId: ORG_B,
      vendor: 'openai',
      projectId: 'proj_b',
      apiKey: ['k', 'b'].join('-'),
      webhookSecret: ['w', 'b', 'secret'].join('-'),
    });
    const foreign = await bridge({ routeToken: own.routeToken });
    expect(setup.engine.call(foreign.engineCallId)?.rejectedWith).toBe(404);
    expect(await callsOf(database, ORG_B)).toEqual([]);
    const [row] = await callsOf(database, ORG_A);
    expect(row?.engine_call_id).toBeNull();
  });

  it('takes no bridge while the task service is not wired', async () => {
    delete setup.services.domains.tasks;
    const { engineCallId } = await bridge();
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(404);
  });

  it('passes the bridge on when the engine refuses the answer, leaving the row to the dialer', async () => {
    setup.engine.failNext('answer', 'unavailable');
    const { engineCallId } = await bridge();
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(503);
    const [row] = await callsOf(database, ORG_A);
    expect(row?.ended_at).toBeNull();
    expect(setup.handoff.fake.handOffCalls).toEqual([]);
  });

  it("marks an organization's own engine key invalid when the engine refuses the bridge's answer (7.5)", async () => {
    const own = setup.credentials.save({
      orgId: ORG_A,
      vendor: 'openai',
      projectId: 'proj_a',
      apiKey: ['k', 'a'].join('-'),
      webhookSecret: ['w', 'a', 'secret'].join('-'),
    });
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb(tx).updateTable('calls').set({ credential_id: own.id }).where('id', '=', CALL).execute(),
    );
    setup.engine.refuseCredential(own);
    const { res } = await bridge({ routeToken: own.routeToken });
    expect(res.status).toBe(200);
    expect(setup.credentials.status(own.id)).toBe('invalid');
    expect(setup.credentials.alerts()).toHaveLength(1);
    expect(setup.handoff.fake.handOffCalls).toEqual([]);
  });
});
