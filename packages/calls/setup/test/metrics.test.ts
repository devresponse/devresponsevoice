// Call setup's duration (13.4 "Call-setup webhook accepted: p95 under 300 ms"; contracts Q269;
// QUESTIONS.md Q14): one data point per incoming call, from the webhook's arrival to the engine's
// accept or reject, by outcome, and none for a retried webhook.

import { METRICS } from '@devresponse/voice-contracts';
import { type MetricsRecorder, recordMetrics } from '@devresponse/voice-core/testing';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { AGENT_A, CALLER, NUMBER_A, newSetup, ORG_A, type Setup, seedOrgs } from './harness.ts';

const database = useTestDatabase();

beforeAll(async () => {
  await seedOrgs(database);
});

let setup: Setup;
let recorder: MetricsRecorder;

beforeEach(async () => {
  await withPlatform(database.db, (tx) => platformDb(tx).deleteFrom('calls').execute());
  await withOrg(database.db, ORG_A, (tx) =>
    orgDb(tx)
      .updateTable('agents')
      .set({ voices: JSON.stringify({ 'gpt-live': 'marin' }) })
      .where('id', '=', AGENT_A)
      .execute(),
  );
  setup = newSetup(database);
  recorder = recordMetrics();
});

afterEach(() => {
  recorder.stop();
});

async function ring(to: string = NUMBER_A) {
  const { request } = await setup.engine.signedIncomingCall({ routeToken: 'rt_env_openai', from: CALLER, to });
  const res = await setup.send(request);
  return { res, request };
}

function outcomes(): string[] {
  return recorder.points(METRICS.CALL_SETUP_DURATION).map((point) => String(point.attributes.outcome));
}

describe('call setup duration', () => {
  it('records one accepted point per answered call, with a duration and only the outcome', async () => {
    await ring();
    const points = recorder.points(METRICS.CALL_SETUP_DURATION);
    expect(points).toHaveLength(1);
    expect(points[0]?.attributes).toEqual({ outcome: 'accepted' });
    expect(points[0]?.value).toBeGreaterThanOrEqual(0);
    expect(points[0]?.value).toBeLessThan(60_000);
  });

  it('records nothing more for a retried webhook of a call already answered', async () => {
    const { request } = await ring();
    expect((await setup.send(request)).status).toBe(200);
    expect(outcomes()).toEqual(['accepted']);
  });

  it('records rejected for a number not served, a blocked caller and an organization out of minutes', async () => {
    await ring('+15145550199');
    setup.contacts.seedContact(ORG_A, { phone: CALLER, name: 'Sam', blockedAt: new Date('2026-12-01T00:00:00Z') });
    await ring();
    setup = newSetup(database);
    setup.limits.updateAccount(ORG_A, { suspended: true });
    await ring();
    expect(outcomes()).toEqual(['rejected', 'rejected', 'rejected']);
  });

  it('records failed when the engine refuses the answer, the plan cannot be built, or the reject fails', async () => {
    setup.engine.failNext('answer', 'unavailable');
    await ring();
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb(tx)
        .updateTable('agents')
        .set({ voices: JSON.stringify({}) })
        .where('id', '=', AGENT_A)
        .execute(),
    );
    await ring();
    setup.engine.failNext('reject', 'timeout');
    await ring('+15145550199');
    expect(outcomes()).toEqual(['failed', 'failed', 'failed']);
  });

  it('records failed when a service call setup needs is not wired', async () => {
    setup = newSetup(database, { omit: ['limits'] });
    await ring();
    expect(outcomes()).toEqual(['failed']);
  });
});
