// Tenant isolation (AGENTS.md "Tenant isolation"; 7.5 "Resolution"): a webhook touches only the rows
// of the organization its number names, and an organization's own credential can't start a call on
// another organization's number.

import { platformDb, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  CALLER,
  callsOf,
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

beforeAll(async () => {
  await seedOrgs(database);
});

let setup: Setup;

beforeEach(async () => {
  await withPlatform(database.db, (tx) => platformDb(tx).deleteFrom('calls').execute());
  setup = newSetup(database);
});

function ownCredentialOfB() {
  return setup.credentials.save({
    orgId: ORG_B,
    vendor: 'openai',
    projectId: 'proj_b',
    apiKey: ['k', 'b'].join('-'),
    webhookSecret: ['w', 'b', 'secret'].join('-'),
  });
}

describe('isolation between organizations', () => {
  it("refuses, with 404, a call on A's number through B's own credential, and writes nothing anywhere", async () => {
    const own = ownCredentialOfB();
    const { request, engineCallId } = await setup.engine.signedIncomingCall({
      routeToken: own.routeToken,
      from: CALLER,
      to: NUMBER_A,
    });
    expect((await setup.send(request)).status).toBe(200);
    expect(setup.engine.call(engineCallId)?.rejectedWith).toBe(404);
    expect(await callsOf(database, ORG_A)).toEqual([]);
    expect(await callsOf(database, ORG_B)).toEqual([]);
    expect(setup.events.emitted).toEqual([]);
  });

  it("answers B's own number through B's own credential, on that credential", async () => {
    const own = ownCredentialOfB();
    const { request, engineCallId } = await setup.engine.signedIncomingCall({
      routeToken: own.routeToken,
      from: CALLER,
      to: NUMBER_B,
    });
    await setup.send(request);
    expect(setup.engine.call(engineCallId)?.state).toBe('answered');
    const [row] = await callsOf(database, ORG_B);
    expect(row?.credential_id).toBe(own.id);
    expect(await callsOf(database, ORG_A)).toEqual([]);
    expect(setup.limits.callsInProgress(ORG_A)).toEqual([]);
  });

  it("answers A's call by A's rows alone: B's block and B's limits change nothing", async () => {
    await seedCaller(database, setup, ORG_B, { blocked: true });
    setup.limits.updateAccount(ORG_B, { suspended: true });
    const { request, engineCallId } = await setup.engine.signedIncomingCall({
      routeToken: 'rt_env_openai',
      from: CALLER,
      to: NUMBER_A,
    });
    await setup.send(request);
    expect(setup.engine.call(engineCallId)?.state).toBe('answered');
    expect((await callsOf(database, ORG_A)).map((row) => row.contact_id)).toEqual([null]);
    expect(await callsOf(database, ORG_B)).toEqual([]);
    expect(setup.events.forOrg(ORG_B)).toEqual([]);
    expect(setup.events.forOrg(ORG_A).map((event) => event.type)).toEqual(['call.started']);
    expect(setup.handoff.fake.waiting().map((call) => call.orgId)).toEqual([ORG_A]);
  });

  it("puts each organization's call in its own organization, with its own agent and number", async () => {
    for (const to of [NUMBER_A, NUMBER_B]) {
      const { request } = await setup.engine.signedIncomingCall({ routeToken: 'rt_env_openai', from: CALLER, to });
      await setup.send(request);
    }
    const [a] = await callsOf(database, ORG_A);
    const [b] = await callsOf(database, ORG_B);
    expect([a?.org_id, a?.to_number, a?.phone_number_id]).toEqual([ORG_A, NUMBER_A, `num_${ORG_A}`]);
    expect([b?.org_id, b?.to_number, b?.phone_number_id]).toEqual([ORG_B, NUMBER_B, `num_${ORG_B}`]);
  });
});
