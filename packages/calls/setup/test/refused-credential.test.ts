// A vendor that refuses an organization's own key during call setup (7.5 "On failure"; QUESTIONS.md
// Q15): the credential turns `invalid` at once and one alert goes to its owners and the operator; a
// quota refusal alerts and keeps the status; the operator's own credential is never reported.

import { platformDb, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { CALLER, NUMBER_A, NUMBER_B, newSetup, ORG_A, type Setup, seedOrgs } from './harness.ts';

const database = useTestDatabase();

beforeAll(async () => {
  await seedOrgs(database);
});

let setup: Setup;

beforeEach(async () => {
  await withPlatform(database.db, (tx) => platformDb(tx).deleteFrom('calls').execute());
  setup = newSetup(database);
});

function ownCredentialOfA() {
  return setup.credentials.save({
    orgId: ORG_A,
    vendor: 'openai',
    projectId: 'proj_a',
    apiKey: ['k', 'a'].join('-'),
    webhookSecret: ['w', 'a', 'secret'].join('-'),
  });
}

async function ring(routeToken: string, to: string = NUMBER_A) {
  const { request, engineCallId } = await setup.engine.signedIncomingCall({ routeToken, from: CALLER, to });
  const res = await setup.send(request);
  return { res, engineCallId };
}

describe("a refused organization's own key", () => {
  it('marks the credential invalid and alerts once when the engine refuses the answer', async () => {
    const own = ownCredentialOfA();
    setup.engine.refuseCredential(own);
    const { res } = await ring(own.routeToken);
    expect(res.status).toBe(200);
    expect(setup.credentials.status(own.id)).toBe('invalid');
    const alerts = setup.credentials.alerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ credentialId: own.id, orgId: ORG_A, kind: 'auth' });
    expect(alerts[0]?.reason).toBe('the gpt-live adapter reported auth');
    expect(setup.lines.some((line) => line.msg === 'call_setup.credential_refused')).toBe(true);
  });

  it('marks the credential invalid when the engine refuses the reject', async () => {
    const own = ownCredentialOfA();
    setup.engine.refuseCredential(own);
    // A number this organization doesn't hold is turned away with a reject, on the webhook's credential.
    await ring(own.routeToken, NUMBER_B);
    expect(setup.credentials.status(own.id)).toBe('invalid');
    expect(setup.credentials.alerts()).toHaveLength(1);
  });

  it('alerts on a quota refusal and keeps the credential valid', async () => {
    const own = ownCredentialOfA();
    setup.engine.failNext('answer', 'quota');
    await ring(own.routeToken);
    expect(setup.credentials.status(own.id)).toBe('valid');
    expect(setup.credentials.alerts().map((alert) => alert.kind)).toEqual(['quota']);
  });

  it("reports nothing for other failures, or for the operator's own credential", async () => {
    const own = ownCredentialOfA();
    setup.engine.failNext('answer', 'unavailable');
    await ring(own.routeToken);
    setup.engine.failNext('answer', 'auth');
    await ring('rt_env_openai');
    expect(setup.credentials.status(own.id)).toBe('valid');
    expect(setup.credentials.alerts()).toEqual([]);
  });

  it('never costs the caller the call when the report fails', async () => {
    const own = ownCredentialOfA();
    setup.engine.refuseCredential(own);
    const credentials = setup.services.domains.credentials;
    if (credentials === undefined) throw new Error('credentials are wired in the harness');
    setup.services.domains.credentials = Object.assign(Object.create(credentials), {
      reportFailure: async () => {
        throw new Error('credential store down');
      },
      byRouteToken: credentials.byRouteToken.bind(credentials),
    });
    const { res } = await ring(own.routeToken);
    expect(res.status).toBe(200);
    expect(setup.lines.some((line) => line.msg === 'call_setup.credential_report_failed')).toBe(true);
  });
});
