// Call events an engine sends by webhook (10.1; contracts Q260): handed to the runner in the call's
// organization, once per event ID, and never to another organization's call.

import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { AGENT_A, CALLER, NUMBER_A, newSetup, ORG_A, ORG_B, type Setup, seedOrgs } from './harness.ts';

const database = useTestDatabase();
const CALL = 'call_events_1';
const ENGINE_CALL = 'uv-call-events-1';

beforeAll(async () => {
  await seedOrgs(database);
});

let setup: Setup;

beforeEach(async () => {
  await withPlatform(database.db, (tx) => platformDb(tx).deleteFrom('calls').execute());
  await withOrg(database.db, ORG_A, (tx) =>
    orgDb(tx)
      .insertInto('calls')
      .values({
        id: CALL,
        org_id: ORG_A,
        agent_id: AGENT_A,
        direction: 'inbound',
        from_number: CALLER,
        to_number: NUMBER_A,
        engine: 'ultravox',
        engine_call_id: ENGINE_CALL,
        credential_id: 'env:ultravox',
        credential_version: 1,
        status: 'in_progress',
      })
      .execute(),
  );
  setup = newSetup(database);
});

async function eventsHook(engineCallId: string, routeToken = 'rt_env_ultravox') {
  const request = await setup.ultravox.signedEventsHook({
    routeToken,
    engineCallId,
    events: [{ type: 'ringing' }, { type: 'said', who: 'caller', text: 'hello', final: true }],
  });
  if (request === null) throw new Error('the fake Ultravox sends events by webhook');
  return request;
}

describe('call events by webhook', () => {
  it("hands them to the runner in the call's organization, once per event ID", async () => {
    const request = await eventsHook(ENGINE_CALL);
    expect((await setup.send(request)).status).toBe(200);
    expect((await setup.send(request)).status).toBe(200);
    const delivered = setup.handoff.fake.delivered(ORG_A, CALL);
    expect(delivered.map((event) => event.type)).toEqual(['ringing', 'said']);
  });

  it('answers 200 for events of no call of ours, and keeps nothing', async () => {
    const request = await eventsHook('uv-unknown');
    expect((await setup.send(request)).status).toBe(200);
    expect(setup.handoff.fake.delivered(ORG_A, CALL)).toEqual([]);
  });

  it("drops events through another organization's own credential", async () => {
    const own = setup.credentials.save({
      orgId: ORG_B,
      vendor: 'ultravox',
      apiKey: ['k', 'b'].join('-'),
      webhookSecret: ['w', 'b', 'secret'].join('-'),
    });
    const request = await eventsHook(ENGINE_CALL, own.routeToken);
    expect((await setup.send(request)).status).toBe(200);
    expect(setup.handoff.fake.delivered(ORG_A, CALL)).toEqual([]);
  });
});
