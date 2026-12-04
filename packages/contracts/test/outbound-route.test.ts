// The outbound route fake against its contract suite (OutboundRoute, 10.6, 9.2), and tests of the
// fake's own controls.

import { describe, expect, it } from '@devresponse/voice-testing';
import { FakeOutboundRoute } from '../src/fakes/outbound-route.ts';
import { outboundRouteContract } from '../src/suites/outbound-route.ts';
import { contractSessionPlan } from '../src/suites/voice-engine.ts';
import { Secret } from '../src/vendors/credentials.ts';
import type { DialTask, PlaceResult } from '../src/vendors/outbound-route.ts';
import { CALLEE, ORG_ID, ORG_NUMBER, routeInstance, TestCredentials } from './telephony-fixtures.ts';

outboundRouteContract('FakeOutboundRoute (A-oa-tw, engine-dials)', { create: () => routeInstance({}) });
outboundRouteContract('FakeOutboundRoute (B-tw-uv, carrier-dials)', {
  create: () => routeInstance({ method: 'carrier-dials', engine: 'ultravox' }),
});

describe('FakeOutboundRoute controls', () => {
  const store = new TestCredentials();
  const voicemail = 'https://storage.example.test/voicemail/org_test.mp3?signature=test-signature';
  const task: DialTask = {
    orgId: ORG_ID,
    taskId: 'task_1',
    callId: 'call_1',
    to: CALLEE,
    from: ORG_NUMBER,
    purpose: 'reminder',
    attempt: 1,
    credentials: { engine: store.current('openai', 'org'), carrier: store.current('twilio', 'org') },
    termination: {
      carrier: 'twilio',
      uri: 'sip:termination.example.test',
      auth: { username: 'sip-user-1', password: new Secret('test-sip-password-1') },
    },
    voicemailAudioUrl: null,
  };
  const outB: DialTask = { ...task, termination: null, voicemailAudioUrl: voicemail };
  const plan = contractSessionPlan({ direction: 'outbound' });
  const credentials = { engine: { id: 'cred-openai-org', version: 1 }, carrier: { id: 'cred-twilio-org', version: 1 } };

  it('names itself from its method, engine and carrier as 4.2 does, unless given an ID', () => {
    expect(new FakeOutboundRoute().id).toBe('A-oa-tw');
    expect(new FakeOutboundRoute({ method: 'carrier-dials' }).id).toBe('B-tw-oa');
    expect(new FakeOutboundRoute({ engine: 'ultravox', carrier: 'telnyx' }).id).toBe('A-uv-tx');
    expect(new FakeOutboundRoute({ id: 'A-el-tw', engine: 'elevenlabs' })).toMatchObject({
      id: 'A-el-tw',
      method: 'engine-dials',
      engine: 'elevenlabs',
      carrier: 'twilio',
    });
  });

  it('returns the scripted results in order, then succeeds with IDs numbered by placement', async () => {
    const timedOut: PlaceResult = {
      ok: false,
      failureClass: 'pre_ring',
      kind: 'timeout',
      credential: null,
      detail: 'the create request timed out',
    };
    const route = new FakeOutboundRoute({ results: [timedOut] });
    expect(route.failNextPlacement('auth')).toBe(true);
    route.failNextPlacement('config', 'invalid_request', null, 'no trunk');
    route.script({ ok: true, legId: 'leg-scripted' });
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await route.place(task, plan));
    expect(results).toEqual([
      timedOut,
      { ok: false, failureClass: 'auth', kind: 'auth', credential: 'engine', detail: 'scripted auth failure' },
      { ok: false, failureClass: 'config', kind: 'invalid_request', credential: null, detail: 'no trunk' },
      { ok: true, legId: 'leg-scripted' },
      { ok: true, legId: 'A-oa-tw-leg-5', engineCallId: 'A-oa-tw-engine-call-5' },
    ]);
    expect(route.placements.map((placement) => placement.result)).toEqual(results);
    const dialled = {
      to: CALLEE,
      from: ORG_NUMBER,
      credentials,
      termination: { uri: 'sip:termination.example.test', username: 'sip-user-1', password: 'test-sip-password-1' },
      voicemailAudioUrl: null,
    };
    expect(route.dialled()).toEqual([dialled, dialled, dialled, dialled]);
  });

  it('names the credential a queued failure is about: the one given, else for auth and kind quota the one of the vendor that creates the leg, and none for the other failures (PlaceResult.credential)', async () => {
    const engineDials = new FakeOutboundRoute();
    engineDials.failNextPlacement('auth');
    engineDials.failNextPlacement('auth', 'auth', 'carrier');
    engineDials.failNextPlacement('pre_ring', 'quota');
    engineDials.failNextPlacement('pre_ring', 'quota', 'carrier');
    engineDials.failNextPlacement('pre_ring');
    engineDials.failNextPlacement('pre_ring', 'timeout');
    engineDials.failNextPlacement('rate_limited');
    engineDials.failNextPlacement('auth', 'auth', null);
    const named = [];
    for (let i = 0; i < 8; i++) {
      const result = await engineDials.place(task, plan);
      named.push(result.ok ? 'placed' : result.credential);
    }
    expect(named).toEqual(['engine', 'carrier', 'engine', 'carrier', null, null, null, null]);
    const carrierDials = new FakeOutboundRoute({ method: 'carrier-dials' });
    carrierDials.failNextPlacement('auth');
    carrierDials.failNextPlacement('rate_limited', 'quota');
    carrierDials.failNextPlacement('auth', 'auth', 'engine');
    expect(await carrierDials.place(outB, plan)).toMatchObject({ failureClass: 'auth', credential: 'carrier' });
    expect(await carrierDials.place(outB, plan)).toMatchObject({ kind: 'quota', credential: 'carrier' });
    expect(await carrierDials.place(outB, plan)).toMatchObject({ failureClass: 'auth', credential: 'engine' });
  });

  it('answers config at once on an engine-dials route when the task has no termination, without dialling or using the script (DialTask.termination)', async () => {
    const route = new FakeOutboundRoute({ results: [{ ok: true, legId: 'leg-scripted' }] });
    expect(await route.place(outB, plan)).toEqual({
      ok: false,
      failureClass: 'config',
      kind: 'invalid_request',
      credential: null,
      detail: "A-oa-tw dials through the carrier's termination, and the task has none",
    });
    expect({ dialled: route.dialled(), legs: route.legs }).toEqual({ dialled: [], legs: [] });
    expect(await route.place(task, plan)).toEqual({ ok: true, legId: 'leg-scripted' });
    expect(route.placements.map((placement) => placement.task.termination)).toEqual([null, task.termination]);
    const carrierDials = new FakeOutboundRoute({ method: 'carrier-dials' });
    expect(await carrierDials.place(outB, plan)).toMatchObject({ ok: true, carrierCallId: 'B-tw-oa-carrier-call-1' });
    expect(carrierDials.dialled()).toEqual([
      { to: CALLEE, from: ORG_NUMBER, credentials, termination: null, voicemailAudioUrl: voicemail },
    ]);
  });

  it('answers config at once on a carrier-dials route when the task has no voicemail recording, without dialling or using the script; an engine-dials route asks for none (DialTask.voicemailAudioUrl)', async () => {
    const route = new FakeOutboundRoute({ method: 'carrier-dials', results: [{ ok: true, legId: 'leg-scripted' }] });
    expect(await route.place({ ...outB, voicemailAudioUrl: null }, plan)).toEqual({
      ok: false,
      failureClass: 'config',
      kind: 'invalid_request',
      credential: null,
      detail: "B-tw-oa plays the organization's voicemail recording on a machine, and the task has none",
    });
    expect({ dialled: route.dialled(), legs: route.legs }).toEqual({ dialled: [], legs: [] });
    expect(await route.place(outB, plan)).toEqual({ ok: true, legId: 'leg-scripted' });
    expect(route.placements.map((placement) => placement.task.voicemailAudioUrl)).toEqual([null, voicemail]);
    expect(route.dialled().map((dialled) => dialled.voicemailAudioUrl)).toEqual([voicemail]);
    const engineDials = new FakeOutboundRoute();
    expect(await engineDials.place({ ...task, voicemailAudioUrl: voicemail }, plan)).toMatchObject({ ok: true });
    expect(engineDials.dialled().map((dialled) => dialled.voicemailAudioUrl)).toEqual([null]);
  });

  it('keeps the legs placements leave: up after a success, hung up after a create timeout, none for other failures (9.2)', async () => {
    const route = new FakeOutboundRoute({ method: 'carrier-dials' });
    route.failNextPlacement('pre_ring', 'timeout');
    route.failNextPlacement('pre_ring');
    route.failNextPlacement('rate_limited');
    for (let i = 0; i < 4; i++) await route.place(outB, plan);
    expect(route.legs).toEqual([
      { legId: 'B-tw-oa-leg-1', to: CALLEE, up: false },
      { legId: 'B-tw-oa-leg-4', to: CALLEE, up: true },
    ]);
    expect(route.legsUp()).toBe(1);
    route.endLeg('B-tw-oa-leg-4');
    expect(route.legsUp()).toBe(0);
    expect(route.placements[1]?.result).toMatchObject({ ok: false, failureClass: 'pre_ring', kind: 'unavailable' });
  });

  it("a carrier-dials route's default success carries the carrier's call ID", async () => {
    const route = new FakeOutboundRoute({ method: 'carrier-dials' });
    expect(await route.place(outB, plan)).toEqual({
      ok: true,
      legId: 'B-tw-oa-leg-1',
      carrierCallId: 'B-tw-oa-carrier-call-1',
    });
    expect(route.placements[0]?.task).toEqual(outB);
  });
});
