// The operator's calls (10.4 "Operator endpoints"; briefs QUESTIONS.md Q12): the list across
// organizations, live ones by status, and the hang-up through the runner's CallCommands.

import type { KitCaller } from '@devresponse/voice-contracts';
import { FakeCallCommands, FakeCallHandoff } from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  asPlatform,
  caller,
  ManualClock,
  OPERATOR,
  seedCall,
  seedOrgWithAgent,
  type TestApi,
  testApi,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_ops_a';
const OTHER = 'org_ops_b';
const clock = new ManualClock();
const NOW = clock.now();

const CALLERS: Record<string, KitCaller> = {
  reader: caller(['voice.ops.read'], OPERATOR, NOW),
  operator: caller(['voice.ops.read', 'voice.ops.manage'], OPERATOR, NOW),
  member: caller(['voice.calls.read', 'voice.billing.read'], ORG, NOW),
};

let commands: FakeCallCommands;
let handoff: FakeCallHandoff;
let api: TestApi;

beforeAll(async () => {
  await seedOrgWithAgent(database, ORG, { name: 'Acme', timezone: 'America/Toronto' });
  await seedOrgWithAgent(database, OTHER, { name: 'Beta', timezone: 'UTC' });
});

beforeEach(async () => {
  await asPlatform(database, 'calls', (db) => db.deleteFrom('calls.calls').execute());
  commands = new FakeCallCommands();
  handoff = new FakeCallHandoff();
  handoff.addCall(ORG, 'call_ops_live');
  api = testApi(database, clock, CALLERS, { domains: { calls: commands, handoff } });
});

describe('/v1/ops/calls', () => {
  it('lists calls across organizations, live ones by status, and refuses an organization’s token', async () => {
    await seedCall(database, { id: 'call_ops_1', orgId: ORG, startedAt: '2026-12-08T10:00:00Z', archivedAt: NOW });
    await seedCall(database, {
      id: 'call_ops_2',
      orgId: OTHER,
      startedAt: '2026-12-09T08:00:00Z',
      status: 'bridging',
      endedAt: null,
      answeredAt: NOW,
    });
    expect((await api.call('GET', '/v1/ops/calls', 'member')).status).toBe(403);
    const all = await api.call('GET', '/v1/ops/calls', 'reader');
    expect(all.status).toBe(200);
    expect(all.body.items.map((c: { id: string; org_id: string }) => [c.id, c.org_id])).toEqual([
      ['call_ops_2', OTHER],
      ['call_ops_1', ORG],
    ]);
    const live = await api.call('GET', '/v1/ops/calls?status=in_progress', 'reader');
    expect(live.body.items.map((c: { id: string }) => c.id)).toEqual(['call_ops_2']);
    const one = await api.call('GET', `/v1/ops/calls?org=${ORG}`, 'reader');
    expect(one.body.items.map((c: { id: string }) => c.id)).toEqual(['call_ops_1']);
  });

  it('hangs up a live call through the runner’s commands, 409 once ended, 404 when unknown (Q12)', async () => {
    await seedCall(database, {
      id: 'call_ops_live',
      orgId: ORG,
      startedAt: '2026-12-09T08:00:00Z',
      status: 'in_progress',
      endedAt: null,
      answeredAt: NOW,
    });
    await seedCall(database, { id: 'call_ops_done', orgId: ORG, startedAt: '2026-12-09T07:00:00Z' });
    expect((await api.call('POST', '/v1/ops/calls/call_ops_live/hangup', 'reader', { reason: 'abuse' })).status).toBe(
      403,
    );
    const res = await api.call('POST', '/v1/ops/calls/call_ops_live/hangup', 'operator', { reason: 'abuse' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });
    expect(commands.commands(ORG, 'call_ops_live').map((c) => c.payload)).toEqual([
      { kind: 'end', reason: 'Ended by DevResponse staff: abuse' },
    ]);
    // Review 11: a call no runner follows (setup's handoff_failed) is handed over with the command, so
    // a runner takes it and carries the end out; a held call keeps its holder (handOff writes nothing).
    expect(handoff.handOffCalls).toEqual([{ orgId: ORG, callId: 'call_ops_live' }]);
    expect((await api.call('POST', '/v1/ops/calls/call_ops_done/hangup', 'operator', { reason: 'x' })).status).toBe(
      409,
    );
    expect((await api.call('POST', '/v1/ops/calls/call_nobody/hangup', 'operator', { reason: 'x' })).status).toBe(404);
  });
});
