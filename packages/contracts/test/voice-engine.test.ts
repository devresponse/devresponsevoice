// The voice engine fake against its contract suite (VoiceEngine, 10.6), and tests of the fake's own
// controls. Each fake passes its own suite (README, "Contract suites").

import { describe, expect, it } from '@devresponse/voice-testing';
import { INBOUND_WEBHOOKS, PLAN_CALL_LIMIT_SECONDS } from '../src/constants.ts';
import type { TelephonyFakeCredentialLookup } from '../src/fakes/voice-engine.ts';
import {
  FAKE_ENGINE_CAPABILITIES,
  FAKE_ENGINE_FIXTURE_FORMAT,
  FakeEngineEventsDataSchema,
  FakeEngineHookBodySchema,
  FakeEnginePlanBodySchema,
  FakeEngineRejectBodySchema,
  FakeVoiceEngine,
  fakeEngineClipBytes,
  fakeEngineRecordingBytes,
  signedTelephonyFakeRequest,
  TELEPHONY_FAKE_SIGNATURE_HEADER,
  TELEPHONY_FAKE_SIGNED_AT_HEADER,
  telephonyFakeDefaultCredential,
  telephonyFakeHookUrl,
  telephonyFakeSignature,
  telephonyFakeSignedAt,
  telephonyFakeWebhookSecret,
  telephonyFakeWithinReplayWindow,
  verifyTelephonyFakeRequest,
} from '../src/fakes/voice-engine.ts';
import type { VoiceEventInput } from '../src/suites/voice-engine.ts';
import { contractSessionPlan, voiceEngineContract } from '../src/suites/voice-engine.ts';
import { callTokenExpiresAt } from '../src/tokens.ts';
import type { Credential } from '../src/vendors/credentials.ts';
import { credentialRef, Secret } from '../src/vendors/credentials.ts';
import type { FixtureFormat, SessionPlan, TerminationRef, VoiceEvent } from '../src/vendors/voice-engine.ts';
import {
  checkSessionPlan,
  DEFAULT_GREETING_TEMPLATES,
  INBOUND_NOTICE_TEMPLATES,
  inboundGreetingText,
  inboundNotice,
  isInboundNotice,
  OUTBOUND_NAME_QUESTION_TEMPLATES,
  outboundOpening,
  VENDOR_STORES_CONVERSATION_DEFAULT,
} from '../src/vendors/voice-engine.ts';
import {
  answered,
  CALLEE,
  CALLER,
  decoder,
  EDGE,
  engineInstance,
  failureOf,
  fakeEngine,
  incoming,
  ORG_ID,
  ORG_NUMBER,
  present,
  readBytes,
  steppingClock,
  TestCredentials,
  TRANSFER_TO,
} from './telephony-fixtures.ts';

for (const engine of ['gpt-live', 'ultravox', 'elevenlabs'] as const) {
  voiceEngineContract(`FakeVoiceEngine (${engine})`, { create: () => engineInstance(engine) });
}

// An engine with no optional capability, so the suite checks that the optional methods are absent.
voiceEngineContract('FakeVoiceEngine (gpt-live with no optional capability)', {
  create: () =>
    engineInstance('gpt-live', {
      outboundSip: false,
      fixtures: false,
      fixtureFormat: null,
      keypadEvents: false,
      sideband: false,
      clientDelegation: false,
    }),
});

// An engine that renders its clips as MP3, so the suite reads an MPEG frame header as well as a WAV one.
voiceEngineContract('FakeVoiceEngine (elevenlabs with MP3 clips)', {
  create: () =>
    engineInstance('elevenlabs', {
      fixtures: true,
      fixtureFormat: { contentType: 'audio/mpeg', sampleRateHz: 22_050, channels: 1 },
    }),
});

// FakeVoiceEngine's controls -------------------------------------------------------------------------

/** The fake's default clock, and so the time its webhooks are signed at: 2026-01-01T00:00:00Z. */
const FAKE_EPOCH = new Date(Date.UTC(2026, 0, 1));

describe('FakeVoiceEngine controls', () => {
  it('takes its vendor and capabilities from the engine preset, and a test can override some', async () => {
    const gptLive = new FakeVoiceEngine();
    expect(gptLive.id).toBe('gpt-live');
    expect(gptLive.vendor).toBe('openai');
    expect(gptLive.can).toEqual(FAKE_ENGINE_CAPABILITIES['gpt-live']);
    expect(gptLive.placeCall).toBeDefined();
    expect(gptLive.renderClip).toBeDefined();
    const events = { engineCallId: 'call-1', events: [] };
    expect(await gptLive.signedEventsHook({ ...events, routeToken: 'rt_env_openai' })).toBeNull();
    const ultravox = new FakeVoiceEngine({ engine: 'ultravox' });
    expect(ultravox.can).toEqual(FAKE_ENGINE_CAPABILITIES.ultravox);
    expect(ultravox.renderClip).toBeUndefined();
    expect(await ultravox.signedEventsHook({ ...events, routeToken: 'rt_env_ultravox' })).not.toBeNull();
    const elevenLabs = new FakeVoiceEngine({ engine: 'elevenlabs', can: { outboundSip: false } });
    expect(elevenLabs.vendor).toBe('elevenlabs');
    expect(elevenLabs.can).toEqual({ ...FAKE_ENGINE_CAPABILITIES.elevenlabs, outboundSip: false });
    expect(elevenLabs.placeCall).toBeUndefined();
    expect(elevenLabs.bound({ orgId: ORG_ID }).can).toEqual(elevenLabs.can);
  });

  it('has a fixtureFormat exactly with fixtures: the one given, the preset one, or FAKE_ENGINE_FIXTURE_FORMAT; one that contradicts fixtures throws (EngineCapabilities)', () => {
    expect(FAKE_ENGINE_FIXTURE_FORMAT).toEqual({ contentType: 'audio/wav', sampleRateHz: 24_000, channels: 1 });
    expect(FAKE_ENGINE_CAPABILITIES['gpt-live'].fixtureFormat).toEqual(FAKE_ENGINE_FIXTURE_FORMAT);
    const silent = new FakeVoiceEngine({ can: { fixtures: false } });
    expect(silent.can.fixtureFormat).toBeNull();
    expect(silent.renderClip).toBeUndefined();
    expect(silent.bound().can.fixtureFormat).toBeNull();
    const ultravox = new FakeVoiceEngine({ engine: 'ultravox', can: { fixtures: true } });
    expect(ultravox.can.fixtureFormat).toEqual(FAKE_ENGINE_FIXTURE_FORMAT);
    expect(ultravox.renderClip).toBeDefined();
    const mp3: FixtureFormat = { contentType: 'audio/mpeg', sampleRateHz: 44_100, channels: 1 };
    const elevenLabs = new FakeVoiceEngine({ engine: 'elevenlabs', can: { fixtures: true, fixtureFormat: mp3 } });
    expect(elevenLabs.can.fixtureFormat).toEqual(mp3);
    expect(elevenLabs.bound({ orgId: ORG_ID }).can.fixtureFormat).toEqual(mp3);
    expect(() => new FakeVoiceEngine({ can: { fixtures: false, fixtureFormat: mp3 } })).toThrow('has no fixtureFormat');
    expect(() => new FakeVoiceEngine({ can: { fixtureFormat: null } })).toThrow('needs a fixtureFormat');
    expect(() => new FakeVoiceEngine({ engine: 'ultravox', can: { fixtures: true, fixtureFormat: null } })).toThrow(
      'needs a fixtureFormat',
    );
    // Not a FixtureFormat: two channels, or an MP3 rate MPEG doesn't have.
    const stereo = { ...FAKE_ENGINE_FIXTURE_FORMAT, channels: 2 } as unknown as FixtureFormat;
    expect(() => new FakeVoiceEngine({ can: { fixtureFormat: stereo } })).toThrow();
    expect(() => new FakeVoiceEngine({ can: { fixtureFormat: { ...mp3, sampleRateHz: 96_000 } } })).toThrow();
    expect(new FakeVoiceEngine({ can: { fixtureFormat: { ...mp3, sampleRateHz: 8_000 } } }).can.fixtureFormat).toEqual({
      ...mp3,
      sampleRateHz: 8_000,
    });
  });

  it('signs a webhook over the time it signs at, its URL and its body, with the secret of the route token credential (10.1, 12)', async () => {
    const { engine } = fakeEngine();
    const { request, engineCallId } = await engine.signedIncomingCall({
      routeToken: 'rt-openai-default',
      from: ORG_NUMBER,
      to: null,
      taskId: 'task_1',
      eventId: 'evt-given',
    });
    const secret = 'test-openai-default-webhook-secret';
    expect(request.method).toBe('POST');
    expect(request.url).toBe(`${EDGE}/hooks/openai/rt-openai-default`);
    expect(request.headers[TELEPHONY_FAKE_SIGNED_AT_HEADER]).toBe(String(FAKE_EPOCH.getTime() / 1000));
    expect(telephonyFakeSignedAt(request)?.getTime()).toBe(FAKE_EPOCH.getTime());
    expect(request.headers[TELEPHONY_FAKE_SIGNATURE_HEADER]).toBe(
      await telephonyFakeSignature(secret, request.url, request.body, FAKE_EPOCH),
    );
    expect(await verifyTelephonyFakeRequest(secret, request)).toBe(true);
    expect(await verifyTelephonyFakeRequest('test-openai-org-webhook-secret', request)).toBe(false);
    expect(await verifyTelephonyFakeRequest(secret, { ...request, url: `${request.url}/other` })).toBe(false);
    // The signature covers the time: a moved or missing time fails it.
    const moved = String(FAKE_EPOCH.getTime() / 1000 + 1);
    const later = { ...request, headers: { ...request.headers, [TELEPHONY_FAKE_SIGNED_AT_HEADER]: moved } };
    expect(await verifyTelephonyFakeRequest(secret, later)).toBe(false);
    const untimed = Object.fromEntries(
      Object.entries(request.headers).filter(([name]) => name !== TELEPHONY_FAKE_SIGNED_AT_HEADER),
    );
    expect(await verifyTelephonyFakeRequest(secret, { ...request, headers: untimed })).toBe(false);
    const garbled = { ...request, headers: { ...request.headers, [TELEPHONY_FAKE_SIGNED_AT_HEADER]: 'soon' } };
    expect(await verifyTelephonyFakeRequest(secret, garbled)).toBe(false);
    expect(telephonyFakeSignedAt(garbled)).toBeNull();
    // An Out-B bridge reaches the engine's SIP address, with the task in a SIP header (9.2 step 2).
    const body = FakeEngineHookBodySchema.parse(JSON.parse(decoder.decode(request.body)));
    expect(body).toMatchObject({
      id: 'evt-given',
      type: 'live.transport.incoming',
      created_at: FAKE_EPOCH.toISOString(),
      data: {
        call_id: engineCallId,
        from: ORG_NUMBER,
        to: 'sip:proj-test-default@sip.gpt-live.example.test;transport=tls',
        sip_headers: { 'x-dr-task': 'task_1' },
      },
    });
    expect(engine.call(engineCallId)).toMatchObject({ state: 'incoming', direction: 'inbound', account: 'env:openai' });
    // Signed at the time given instead of the clock's (VoiceEngineIncomingCallInput.signedAt).
    const signedAt = new Date(FAKE_EPOCH.getTime() - 240_000);
    const earlier = await engine.signedIncomingCall({
      routeToken: 'rt-openai-default',
      from: CALLER,
      to: ORG_NUMBER,
      signedAt,
    });
    expect(telephonyFakeSignedAt(earlier.request)).toEqual(signedAt);
    expect(earlier.request.headers[TELEPHONY_FAKE_SIGNATURE_HEADER]).toBe(
      await telephonyFakeSignature(secret, earlier.request.url, earlier.request.body, signedAt),
    );
  });

  it('signs its other and events webhooks at the time given, or at the clock, as it signs incoming calls (12; Q2)', async () => {
    const { engine } = fakeEngine({ engine: 'ultravox' });
    const routeToken = 'rt-ultravox-default';
    const secret = 'test-ultravox-default-webhook-secret';
    const events = { routeToken, engineCallId: 'ultravox-call-1', events: [] };
    const signedNow = [
      await engine.signedOtherHook({ routeToken }),
      present(await engine.signedEventsHook(events), 'an events webhook'),
    ];
    for (const request of signedNow) expect(telephonyFakeSignedAt(request)).toEqual(FAKE_EPOCH);
    // Signed at the time given instead of the clock's (VoiceEngineOtherHookInput, VoiceEngineEventsHookInput).
    const signedAt = new Date(FAKE_EPOCH.getTime() - 240_000);
    const earlier = [
      await engine.signedOtherHook({ routeToken, signedAt }),
      present(await engine.signedEventsHook({ ...events, signedAt }), 'an events webhook'),
    ];
    for (const request of earlier) {
      expect(telephonyFakeSignedAt(request)).toEqual(signedAt);
      expect(request.headers[TELEPHONY_FAKE_SIGNATURE_HEADER]).toBe(
        await telephonyFakeSignature(secret, request.url, request.body, signedAt),
      );
      expect((await engine.verifyWebhook(request, routeToken))?.signedAt).toEqual(signedAt);
    }
  });

  it('reads the query of the URL the signature covers into VerifiedHook.query (10.1)', async () => {
    const { engine } = fakeEngine();
    const url = `${telephonyFakeHookUrl('openai', 'rt-openai-default')}?leg=leg_1&attempt=2`;
    const body = new TextEncoder().encode(
      JSON.stringify({ id: 'evt-query', type: 'batch.completed', created_at: '2026-12-04T14:00:00.000Z', data: {} }),
    );
    const secret = 'test-openai-default-webhook-secret';
    const request = await signedTelephonyFakeRequest({
      url,
      contentType: 'application/json',
      body,
      secret,
      signedAt: FAKE_EPOCH,
    });
    const hook = present(await engine.verifyWebhook(request, 'rt-openai-default'), 'a verified webhook');
    expect(hook.query).toEqual({ leg: 'leg_1', attempt: '2' });
    expect(hook.kind).toBeNull();
    expect(engine.parseIncoming(hook)).toBeNull();
    const changed = { ...request, url: url.replace('attempt=2', 'attempt=3') };
    expect(await engine.verifyWebhook(changed, 'rt-openai-default')).toBeNull();
  });

  it('verifies a webhook signed up to INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before or after now, with signedAt and receivedAt, and none beyond or with no signed time (12)', async () => {
    const clock = steppingClock('2026-12-04T19:00:00.000Z');
    const { engine } = fakeEngine({ now: clock.now });
    const window = INBOUND_WEBHOOKS.REPLAY_WINDOW_MS;
    const now = clock.now().getTime();
    const signed = (offset: number) =>
      engine.signedHook({ routeToken: 'rt-openai-default', type: 'batch.completed', signedAt: new Date(now + offset) });
    for (const offset of [0, -window, window]) {
      const hook = present(
        await engine.verifyWebhook(await signed(offset), 'rt-openai-default'),
        `a webhook signed ${offset} ms from now`,
      );
      expect({ signedAt: hook.signedAt?.getTime(), receivedAt: hook.receivedAt.getTime() }).toEqual({
        signedAt: now + offset,
        receivedAt: now,
      });
    }
    for (const offset of [-(window + 1_000), window + 1_000]) {
      expect({ offset, hook: await engine.verifyWebhook(await signed(offset), 'rt-openai-default') }).toEqual({
        offset,
        hook: null,
      });
    }
    // The same webhook, replayed once the window has passed.
    const fresh = await signed(0);
    clock.advance(window + 1_000);
    expect(await engine.verifyWebhook(fresh, 'rt-openai-default')).toBeNull();
    // Correctly signed, but with no time: every engine signs one, so the fake refuses it.
    const untimed = await signedTelephonyFakeRequest({
      url: telephonyFakeHookUrl('openai', 'rt-openai-default'),
      contentType: 'application/json',
      body: new TextEncoder().encode(
        JSON.stringify({
          id: 'evt-untimed',
          type: 'batch.completed',
          created_at: '2026-12-04T19:00:00.000Z',
          data: {},
        }),
      ),
      secret: 'test-openai-default-webhook-secret',
    });
    expect(await verifyTelephonyFakeRequest('test-openai-default-webhook-secret', untimed)).toBe(true);
    expect(await engine.verifyWebhook(untimed, 'rt-openai-default')).toBeNull();
    const at = new Date(now);
    expect(telephonyFakeWithinReplayWindow(new Date(now - window), at)).toBe(true);
    expect(telephonyFakeWithinReplayWindow(new Date(now + window), at)).toBe(true);
    expect(telephonyFakeWithinReplayWindow(new Date(now - window - 1), at)).toBe(false);
    expect(telephonyFakeWithinReplayWindow(new Date(now + window + 1), at)).toBe(false);
  });

  it('verifies no webhook for a credential with no webhook secret, or an empty one, and signs one for it with an empty key, as a forger could (7.5 Webhooks)', async () => {
    const { engine, store } = fakeEngine();
    const noSecret = store.withoutWebhookSecret('openai');
    expect(telephonyFakeWebhookSecret(noSecret)).toBeNull();
    expect(telephonyFakeWebhookSecret(store.current('twilio', 'default'))).toBe('test-twilio-default-webhook-secret');
    const { request } = await engine.signedIncomingCall({
      routeToken: noSecret.routeToken,
      from: CALLER,
      to: ORG_NUMBER,
    });
    expect(request.headers[TELEPHONY_FAKE_SIGNATURE_HEADER]).toBe(
      await telephonyFakeSignature('', request.url, request.body, FAKE_EPOCH),
    );
    expect(await verifyTelephonyFakeRequest('', request)).toBe(false);
    expect(await engine.verifyWebhook(request, noSecret.routeToken)).toBeNull();
    // A webhook secret saved empty is no webhook secret.
    const empty: Credential = {
      id: 'cred-openai-empty-secret',
      source: 'org',
      orgId: ORG_ID,
      routeToken: 'rt-openai-empty-secret',
      version: 1,
      vendor: 'openai',
      projectId: 'proj-test-empty-secret',
      apiKey: new Secret('test-openai-empty-secret-key'),
      webhookSecret: new Secret(''),
    };
    expect(telephonyFakeWebhookSecret(empty)).toBeNull();
    const credentials: TelephonyFakeCredentialLookup = {
      credentialFor: store.credentialFor.bind(store),
      byRouteToken: async (vendor, routeToken) =>
        routeToken === empty.routeToken ? empty : store.byRouteToken(vendor, routeToken),
      byId: store.byId.bind(store),
    };
    const withEmpty = new FakeVoiceEngine({ credentials });
    const signed = await withEmpty.signedIncomingCall({ routeToken: empty.routeToken, from: CALLER, to: ORG_NUMBER });
    expect(await withEmpty.verifyWebhook(signed.request, empty.routeToken)).toBeNull();
  });

  it('refuses to sign for a route token no credential has', async () => {
    const { engine } = fakeEngine();
    await expect(engine.signedIncomingCall({ routeToken: 'rt-nobody', from: CALLER, to: ORG_NUMBER })).rejects.toThrow(
      'no openai credential',
    );
  });

  it("verifies nothing through another vendor's route token, or a hook another adapter verified", async () => {
    const store = new TestCredentials();
    const gptLive = new FakeVoiceEngine({ credentials: store });
    const ultravox = new FakeVoiceEngine({ engine: 'ultravox', credentials: store });
    const { request } = await ultravox.signedIncomingCall({
      routeToken: 'rt-ultravox-default',
      from: CALLER,
      to: ORG_NUMBER,
    });
    expect(await gptLive.verifyWebhook(request, 'rt-ultravox-default')).toBeNull();
    const hook = present(await ultravox.verifyWebhook(request, 'rt-ultravox-default'), 'a verified webhook');
    expect(gptLive.parseIncoming(hook)).toBeNull();
  });

  it('reads an Out-B bridge from its X-DR-Task header, in any case, with no dialled number whatever the To holds; a To with no E.164 number gives none (9.2 step 2)', async () => {
    const { engine } = fakeEngine();
    expect(await incoming(engine, 'default', 'task_1')).toMatchObject({
      from: CALLER,
      to: null,
      taskId: 'task_1',
      sipHeaders: { 'x-dr-task': 'task_1' },
    });
    const parsed = async (data: Record<string, unknown>) => {
      const request = await engine.signedHook({
        routeToken: 'rt-openai-default',
        type: 'live.transport.incoming',
        data,
      });
      const hook = present(await engine.verifyWebhook(request, 'rt-openai-default'), 'a verified webhook');
      return engine.parseIncoming(hook);
    };
    const call = { call_id: 'gpt-live-call-9', from: CALLER, to: ORG_NUMBER };
    expect(await parsed({ ...call, sip_headers: { 'X-DR-Task': 'task_2' } })).toMatchObject({
      to: null,
      taskId: 'task_2',
      sipHeaders: { 'x-dr-task': 'task_2' },
    });
    expect(await parsed({ ...call, sip_headers: { 'x-dr-task': '' } })).toMatchObject({ to: ORG_NUMBER, taskId: null });
    expect(await parsed({ ...call, sip_headers: {} })).toMatchObject({ to: ORG_NUMBER, taskId: null });
    const sipAddress = 'sip:proj-test-default@sip.gpt-live.example.test;transport=tls';
    expect(await parsed({ ...call, to: sipAddress, sip_headers: {} })).toMatchObject({ to: null, taskId: null });
    expect(await parsed({ ...call, to: '5550100', sip_headers: {} })).toMatchObject({ to: null, taskId: null });
    expect(await parsed({ ...call, to: '', sip_headers: {} })).toBeNull();
  });

  it('puts the ElevenLabs webhook kinds in the path, where VerifiedHook.kind reads them (10.1)', async () => {
    const { engine } = fakeEngine({ engine: 'elevenlabs' });
    const { request } = await engine.signedIncomingCall({
      routeToken: 'rt-elevenlabs-default',
      from: CALLER,
      to: ORG_NUMBER,
    });
    expect(request.url).toBe(`${EDGE}/hooks/elevenlabs/rt-elevenlabs-default/conversation-initiation`);
    expect((await engine.verifyWebhook(request, 'rt-elevenlabs-default'))?.kind).toBe('conversation-initiation');
    const other = await engine.signedOtherHook({ routeToken: 'rt-elevenlabs-default' });
    expect((await engine.verifyWebhook(other, 'rt-elevenlabs-default'))?.kind).toBe('post-call-audio');
    const events = present(
      await engine.signedEventsHook({ routeToken: 'rt-elevenlabs-default', engineCallId: 'call-1', events: [] }),
      'an events webhook',
    );
    expect((await engine.verifyWebhook(events, 'rt-elevenlabs-default'))?.kind).toBe('post-call');
  });

  it('carries every VoiceEvent through the events webhook as snake_case JSON and back (10.1, 10.6)', async () => {
    const clock = steppingClock('2026-12-04T14:00:00.000Z');
    const { engine } = fakeEngine({ engine: 'ultravox', now: clock.now });
    const events: VoiceEventInput[] = [
      { type: 'started' },
      { type: 'ringing' },
      { type: 'answered' },
      { type: 'answered', machine: true },
      { type: 'failed', phase: 'ringing', sipCode: 486 },
      { type: 'failed', phase: 'pre_ring', sipCode: null, code: 'trunk_unreachable' },
      { type: 'said', who: 'caller', text: 'Hello?', final: true },
      { type: 'audio-level', who: 'agent', rms: 0.25 },
      { type: 'audio-level', who: 'caller', rms: 0.5, tone1k: true },
      { type: 'key', key: '#' },
      { type: 'question', delegationId: 'delegation-1', text: 'When do you open?' },
      { type: 'usage', billedSeconds: 42 },
      { type: 'ended', reason: 'caller hung up' },
    ];
    const request = present(
      await engine.signedEventsHook({ routeToken: 'rt-ultravox-default', engineCallId: 'ultravox-call-9', events }),
      'an events webhook',
    );
    const body = FakeEngineHookBodySchema.parse(JSON.parse(decoder.decode(request.body)));
    expect(body.type).toBe('call.events');
    const data = FakeEngineEventsDataSchema.parse(body.data);
    const at = '2026-12-04T14:00:00.000Z';
    expect(data.events[4]).toEqual({ id: 'ultravox-event-5', at, type: 'failed', phase: 'ringing', sip_code: 486 });
    expect(data.events[5]).toEqual({
      id: 'ultravox-event-6',
      at,
      type: 'failed',
      phase: 'pre_ring',
      sip_code: null,
      code: 'trunk_unreachable',
    });
    expect(data.events[10]).toEqual({
      id: 'ultravox-event-11',
      at,
      type: 'question',
      delegation_id: 'delegation-1',
      text: 'When do you open?',
    });
    expect(data.events[11]).toEqual({ id: 'ultravox-event-12', at, type: 'usage', billed_seconds: 42 });
    const hook = present(await engine.verifyWebhook(request, 'rt-ultravox-default'), 'a verified webhook');
    const parsed = present(engine.parseEvents(hook), 'the events');
    expect(parsed.engineCallId).toBe('ultravox-call-9');
    expect(parsed.events.map(({ id, at, ...event }) => event)).toEqual(events);
    expect(parsed.events.map((event) => event.id)).toEqual(events.map((_, index) => `ultravox-event-${index + 1}`));
    for (const event of parsed.events) expect(event.at).toBe(Date.parse(at));
    expect(engine.requests()).toEqual([]);
  });

  it('parseEvents returns null for an events webhook with an event that is not a VoiceEvent on the wire (10.1, 10.6)', async () => {
    const { engine } = fakeEngine({ engine: 'ultravox' });
    const stamp = { id: 'evt-wire-1', at: '2026-12-04T14:00:00.000Z' };
    const eventsHook = async (event: Record<string, unknown>) => {
      const data = { call_id: 'ultravox-call-1', events: [event] };
      const request = await engine.signedHook({ routeToken: 'rt-ultravox-default', type: 'call.events', data });
      return present(await engine.verifyWebhook(request, 'rt-ultravox-default'), 'a verified webhook');
    };
    const malformed: Array<Record<string, unknown>> = [
      { ...stamp, type: 'failed', phase: 'ringing' },
      { ...stamp, type: 'failed', phase: 'ringing', sip_code: 200 },
      { ...stamp, type: 'failed', phase: 'ringing', sip_code: 486.5 },
      { ...stamp, type: 'failed', phase: 'ringing', sipCode: 486 },
      { ...stamp, type: 'key', key: '12' },
      { ...stamp, type: 'question', delegation_id: 'delegation-1' },
      { ...stamp, type: 'question', delegation_id: '', text: 'When do you open?' },
      { ...stamp, id: '', type: 'started' },
    ];
    for (const event of malformed) {
      expect({ event, parsed: engine.parseEvents(await eventsHook(event)) }).toEqual({ event, parsed: null });
    }
    const busy = { ...stamp, type: 'failed', phase: 'ringing', sip_code: 486 };
    expect(engine.parseEvents(await eventsHook(busy))).toEqual({
      engineCallId: 'ultravox-call-1',
      events: [{ id: 'evt-wire-1', at: Date.parse(stamp.at), type: 'failed', phase: 'ringing', sipCode: 486 }],
    });
  });

  it('emits and signs only VoiceEvents: an event that is not one once stamped throws and takes no event ID (10.6)', async () => {
    const { engine } = fakeEngine({ engine: 'ultravox' });
    const call = await answered(engine);
    const invalid: VoiceEventInput[] = [
      { type: 'key', key: '12' },
      { type: 'failed', phase: 'ringing', sipCode: 200 },
      { type: 'failed', phase: 'ringing', sipCode: 486.5 },
      { type: 'question', delegationId: '', text: 'When do you open?' },
      { type: 'usage', billedSeconds: -1 },
    ];
    for (const event of invalid) {
      expect(() => engine.emit(call.engineCallId, event)).toThrow('not a VoiceEvent');
      const input = { routeToken: 'rt-ultravox-default', engineCallId: call.engineCallId, events: [event] };
      await expect(engine.signedEventsHook(input)).rejects.toThrow('not a VoiceEvent');
    }
    expect(engine.emit(call.engineCallId, { type: 'key', key: '#' }).id).toBe('ultravox-event-1');
    expect(engine.call(call.engineCallId)?.events).toHaveLength(1);
  });

  it('GPT-Live answers with an accept request on the bound credential and an empty 200 (9.1 step 4)', async () => {
    const { engine } = fakeEngine();
    const call = await incoming(engine, 'org');
    const plan = contractSessionPlan();
    expect(await engine.bound({ orgId: ORG_ID }).answer(call, plan)).toEqual({
      ok: true,
      webhookResponse: { status: 200, headers: {}, body: null },
    });
    expect(engine.call(call.engineCallId)).toMatchObject({ state: 'answered', plan, account: 'cred-openai-org' });
    expect(engine.requests()).toEqual([{ method: 'answer', credential: { id: 'cred-openai-org', version: 1 } }]);
    expect(engine.receivedPlan(call.engineCallId, null)?.toolUrls).toEqual([`${EDGE}/mcp`]);
  });

  it('Ultravox and ElevenLabs answer with the plan as the JSON body of the webhook response, making no request (9.1 step 3b)', async () => {
    for (const id of ['ultravox', 'elevenlabs'] as const) {
      const { engine } = fakeEngine({ engine: id });
      const call = await incoming(engine);
      const plan = contractSessionPlan({ tools: { ...contractSessionPlan().tools, edgeUrl: `${EDGE}/` } });
      const result = await engine.answer(call, plan);
      if (!result.ok) throw new Error(`answer failed: ${result.detail}`);
      expect(result.webhookResponse.headers['content-type']).toBe('application/json');
      expect(FakeEnginePlanBodySchema.parse(JSON.parse(result.webhookResponse.body ?? 'null'))).toEqual({
        instructions: plan.instructions,
        first_message: `${plan.greeting.notice} ${plan.greeting.text}`,
        voice: plan.voice,
        language: 'en',
        max_duration_seconds: PLAN_CALL_LIMIT_SECONDS,
        store: false,
        tools: {
          authorization: 'call-token-contract',
          endpoints: [
            { name: 'getOrgHours', url: `${EDGE}/tools/getOrgHours` },
            { name: 'takeMessage', url: `${EDGE}/tools/takeMessage` },
            { name: 'endCall', url: `${EDGE}/tools/endCall` },
          ],
        },
      });
      expect(engine.requests()).toEqual([]);
    }
  });

  it('GPT-Live rejects with a request and an empty 200; Ultravox rejects in the webhook response (IN-7, 9.1)', async () => {
    const { engine } = fakeEngine();
    const call = await incoming(engine);
    expect(await engine.reject(call, 404)).toEqual({ webhookResponse: { status: 200, headers: {}, body: null } });
    expect(engine.rejectedWith(call.engineCallId)).toBe(404);
    expect(engine.requests().map((request) => request.method)).toEqual(['reject']);
    const ultravox = fakeEngine({ engine: 'ultravox' }).engine;
    const rejected = await incoming(ultravox);
    const { webhookResponse } = await ultravox.reject(rejected, 603);
    expect(FakeEngineRejectBodySchema.parse(JSON.parse(webhookResponse.body ?? 'null'))).toEqual({
      reject: { sip_status: 603 },
    });
    expect(ultravox.rejectedWith(rejected.engineCallId, webhookResponse)).toBe(603);
    expect(ultravox.rejectedWith(rejected.engineCallId)).toBeNull();
    expect(ultravox.requests()).toEqual([]);
  });

  it('answers a call once: answering again is refused, and so is rejecting it', async () => {
    const { engine } = fakeEngine();
    const call = await answered(engine);
    expect(await engine.answer(call, contractSessionPlan())).toMatchObject({ ok: false, failure: 'invalid_request' });
    expect((await failureOf(() => engine.reject(call, 503))).kind).toBe('invalid_request');
  });

  it('ends a rejected call for a session following it: an ended event, then closed (IN-7)', async () => {
    const { engine } = fakeEngine();
    const call = await incoming(engine);
    const received: VoiceEvent[] = [];
    const session = await engine.follow(call.engineCallId, (event) => {
      received.push(event);
    });
    await engine.reject(call, 603);
    expect(await session.closed).toEqual({ reason: 'ended' });
    expect(received).toMatchObject([{ type: 'ended', reason: 'rejected with SIP 603' }]);
    expect(engine.call(call.engineCallId)).toMatchObject({ state: 'rejected', rejectedWith: 603, followers: 0 });
    expect(engine.callIsUp(call.engineCallId)).toBe(false);
  });

  it('fails only the next request of a method, from any bound instance; failures queue, and the method then works', async () => {
    const { engine } = fakeEngine();
    const call = await answered(engine);
    expect(engine.failNext('transfer', 'unavailable')).toBe(true);
    engine.bound().failNext('transfer', 'rate_limited', 'too many calls at once');
    const first = await failureOf(() => engine.transfer(call.engineCallId, TRANSFER_TO));
    expect(first.kind).toBe('unavailable');
    expect(first.countsTowardBreaker).toBe(true);
    const second = await failureOf(() => engine.bound().transfer(call.engineCallId, TRANSFER_TO));
    expect(second).toMatchObject({ kind: 'rate_limited', adapter: 'gpt-live', message: 'too many calls at once' });
    expect(second.countsTowardBreaker).toBe(false);
    await engine.transfer(call.engineCallId, TRANSFER_TO);
    expect(engine.transfersOf(call.engineCallId)).toEqual([TRANSFER_TO]);
  });

  it('failNext reports false, and queues nothing, for a method that makes no vendor request here', async () => {
    const { engine: ultravox } = fakeEngine({ engine: 'ultravox' });
    expect(ultravox.failNext('answer', 'unavailable')).toBe(false);
    expect(ultravox.failNext('reject', 'unavailable')).toBe(false);
    expect(ultravox.failNext('sipUri', 'unavailable')).toBe(false);
    expect(ultravox.failNext('playFixture', 'unavailable')).toBe(false);
    expect(ultravox.failNext('renderClip', 'unavailable')).toBe(false);
    expect(ultravox.failNext('answerQuestion', 'unavailable')).toBe(false);
    expect(await ultravox.answer(await incoming(ultravox), contractSessionPlan())).toMatchObject({ ok: true });
    expect(new FakeVoiceEngine({ can: { outboundSip: false } }).failNext('placeCall', 'timeout')).toBe(false);
    expect(new FakeVoiceEngine().failNext('answer', 'timeout')).toBe(true);
    expect(new FakeVoiceEngine().failNext('renderClip', 'timeout')).toBe(true);
  });

  it('answer reports an injected failure of any kind as its failure, not_found included, and leaves the call ringing for reject to pass on (7.3, AnswerResult)', async () => {
    const { engine } = fakeEngine();
    const call = await incoming(engine);
    engine.failNext('answer', 'not_found');
    expect(await engine.answer(call, contractSessionPlan())).toMatchObject({ ok: false, failure: 'not_found' });
    expect(engine.call(call.engineCallId)?.state).toBe('incoming');
    expect(await engine.answer(call, contractSessionPlan())).toMatchObject({ ok: true });
    const passedOn = await incoming(engine);
    engine.failNext('answer', 'unavailable');
    expect(await engine.answer(passedOn, contractSessionPlan())).toMatchObject({ ok: false, failure: 'unavailable' });
    await engine.reject(passedOn, 503);
    expect(engine.rejectedWith(passedOn.engineCallId)).toBe(503);
  });

  it('logs each request with the credential of its binding, resolving an organization binding at each request (Q4, 7.5)', async () => {
    const { engine, store } = fakeEngine();
    const call = await incoming(engine, 'org');
    const forOrg = engine.bound({ orgId: ORG_ID });
    await forOrg.answer(call, contractSessionPlan());
    store.saveNewKey('openai');
    await forOrg.transfer(call.engineCallId, TRANSFER_TO);
    await engine.bound({ credential: call.credential }).hangUp(call.engineCallId);
    expect(engine.requests()).toEqual([
      { method: 'answer', credential: { id: 'cred-openai-org', version: 1 } },
      { method: 'transfer', credential: { id: 'cred-openai-org', version: 2 } },
      { method: 'hangUp', credential: { id: 'cred-openai-org', version: 1 } },
    ]);
  });

  it("refuses a refused credential at that version only, until it is accepted again, and another vendor's credential without a request (7.5)", async () => {
    const { engine, store } = fakeEngine();
    const org = store.current('openai', 'org');
    engine.refuseCredential(org);
    expect((await failureOf(() => engine.check(org))).kind).toBe('auth');
    const saved = store.saveNewKey('openai');
    await engine.check(saved);
    expect((await failureOf(() => engine.check(store.current('twilio', 'default')))).kind).toBe('invalid_request');
    engine.acceptCredential(org);
    await engine.check(org);
    expect(engine.requests().map((request) => [request.method, request.credential.version])).toEqual([
      ['check', 1],
      ['check', 2],
      ['check', 1],
    ]);
  });

  it("answers not_found for a call in another credential's account (7.5)", async () => {
    const { engine, store } = fakeEngine();
    const call = await answered(engine);
    const elsewhere = engine.bound({ credential: store.current('openai', 'org') });
    expect((await failureOf(() => elsewhere.hangUp(call.engineCallId))).kind).toBe('not_found');
    expect((await failureOf(() => elsewhere.follow(call.engineCallId, () => {}))).kind).toBe('not_found');
    expect((await failureOf(() => elsewhere.recording(call.engineCallId))).kind).toBe('not_found');
    expect(engine.callIsUp(call.engineCallId)).toBe(true);
  });

  it("gives a SIP address per account: the OpenAI project, or the credential's ID, with no request (7.1, 7.5)", async () => {
    const { engine, store } = fakeEngine();
    expect(await engine.sipUri(store.current('openai', 'org'))).toBe(
      'sip:proj-test-org@sip.gpt-live.example.test;transport=tls',
    );
    const ultravox = new FakeVoiceEngine({ engine: 'ultravox', credentials: store });
    expect(await ultravox.sipUri(store.current('ultravox', 'default'))).toBe(
      'sip:env%3Aultravox@sip.ultravox.example.test;transport=tls',
    );
    expect((await failureOf(() => engine.sipUri(store.current('twilio', 'default')))).kind).toBe('invalid_request');
    expect(engine.requests()).toEqual([]);
  });

  it('works on the fake defaults when given no credentials (7.5 Default credential)', async () => {
    const engine = new FakeVoiceEngine();
    const fallback = telephonyFakeDefaultCredential('openai');
    expect(fallback).toMatchObject({
      id: 'env:openai',
      source: 'default',
      orgId: null,
      routeToken: 'rt_env_openai',
      version: 1,
    });
    const { request } = await engine.signedIncomingCall({ routeToken: 'rt_env_openai', from: CALLER, to: ORG_NUMBER });
    const call = present(
      engine.parseIncoming(present(await engine.verifyWebhook(request, 'rt_env_openai'), 'a verified webhook')),
      'an incoming call',
    );
    expect(await engine.bound({ orgId: ORG_ID }).answer(call, contractSessionPlan())).toMatchObject({ ok: true });
    expect(engine.requests()).toEqual([{ method: 'answer', credential: { id: 'env:openai', version: 1 } }]);
  });

  it('stamps emitted events with IDs from a counter and times from the clock, and keeps them all', async () => {
    const clock = steppingClock('2026-12-04T14:00:00.000Z');
    const { engine } = fakeEngine({ now: clock.now });
    const call = await answered(engine);
    const before = engine.emit(call.engineCallId, { type: 'started' });
    const received: VoiceEvent[] = [];
    await engine.follow(call.engineCallId, (event) => {
      received.push(event);
    });
    clock.advance(1_500);
    const usage = engine.emit(call.engineCallId, { type: 'usage', billedSeconds: 60 });
    expect(before).toEqual({ id: 'gpt-live-event-1', at: Date.parse('2026-12-04T14:00:00.000Z'), type: 'started' });
    expect(usage).toEqual({
      id: 'gpt-live-event-2',
      at: Date.parse('2026-12-04T14:00:01.500Z'),
      type: 'usage',
      billedSeconds: 60,
    });
    expect(received).toEqual([usage]);
    expect(engine.call(call.engineCallId)?.events).toEqual([before, usage]);
  });

  it('answers recording as pending while the call is up, then ready with the default recording, as audio/wav, for an answered call, and none for one never answered (IN-8)', async () => {
    const { engine } = fakeEngine();
    const call = await answered(engine);
    expect(await engine.recording(call.engineCallId)).toEqual({ status: 'pending', retryAfterMs: null });
    engine.endCall(call.engineCallId);
    const state = await engine.recording(call.engineCallId);
    if (state.status !== 'ready') throw new Error(`expected a ready recording, got ${JSON.stringify(state)}`);
    expect(state.recording.contentType).toBe('audio/wav');
    expect(await readBytes(state.recording.body)).toEqual(Array.from(fakeEngineRecordingBytes()));
    const unanswered = await incoming(engine);
    engine.endCall(unanswered.engineCallId);
    expect(engine.call(unanswered.engineCallId)?.state).toBe('ended');
    expect(await engine.recording(unanswered.engineCallId)).toEqual({ status: 'none' });
  });

  it('holds a recording back as pending, with the retry hint given or none, until released; a call in another account is still not_found (IN-8, Q12)', async () => {
    const { engine, store } = fakeEngine();
    const call = await answered(engine);
    engine.holdRecording(call.engineCallId, 2_500);
    expect(await engine.recording(call.engineCallId)).toEqual({ status: 'pending', retryAfterMs: 2_500 });
    engine.endCall(call.engineCallId);
    expect(await engine.recording(call.engineCallId)).toEqual({ status: 'pending', retryAfterMs: 2_500 });
    engine.holdRecording(call.engineCallId);
    expect(await engine.recording(call.engineCallId)).toEqual({ status: 'pending', retryAfterMs: null });
    const elsewhere = engine.bound({ credential: store.current('openai', 'org') });
    expect((await failureOf(() => elsewhere.recording(call.engineCallId))).kind).toBe('not_found');
    engine.releaseRecording(call.engineCallId);
    expect((await engine.recording(call.engineCallId)).status).toBe('ready');
    const unanswered = await incoming(engine);
    engine.endCall(unanswered.engineCallId);
    engine.holdRecording(unanswered.engineCallId, 0);
    expect(await engine.recording(unanswered.engineCallId)).toEqual({ status: 'pending', retryAfterMs: 0 });
    engine.releaseRecording(unanswered.engineCallId);
    expect(await engine.recording(unanswered.engineCallId)).toEqual({ status: 'none' });
    expect(() => engine.holdRecording(call.engineCallId, -1)).toThrow('not a retry hint');
    expect(() => engine.holdRecording(call.engineCallId, 1.5)).toThrow('not a retry hint');
    expect(() => engine.holdRecording('no-such-call', 1_000)).toThrow('no call no-such-call');
    expect(() => engine.releaseRecording('no-such-call')).toThrow('no call no-such-call');
  });

  it('renders a clip in its fixture format with one request on the bound credential, and keeps it in renderedClips (9.2 Opening, 11.3)', async () => {
    const { engine } = fakeEngine();
    const renderClip = present(engine.bound({ orgId: ORG_ID }).renderClip, 'renderClip');
    const text = 'Hello, this is the automated assistant for Contract Dental.';
    const clip = await renderClip(text, 'contract-voice', 'fr-CA');
    expect(clip.contentType).toBe('audio/wav');
    expect(await readBytes(clip.body)).toEqual(Array.from(fakeEngineClipBytes(FAKE_ENGINE_FIXTURE_FORMAT)));
    const org = { id: 'cred-openai-org', version: 1 };
    expect(engine.renderedClips()).toEqual([{ text, voice: 'contract-voice', language: 'fr-CA', credential: org }]);
    expect(engine.requests()).toEqual([{ method: 'renderClip', credential: org }]);
    const mp3: FixtureFormat = { contentType: 'audio/mpeg', sampleRateHz: 22_050, channels: 1 };
    const elevenLabs = fakeEngine({ engine: 'elevenlabs', can: { fixtures: true, fixtureFormat: mp3 } }).engine;
    const mpeg = await present(elevenLabs.renderClip, 'renderClip')(text, 'contract-voice', 'en');
    expect(mpeg.contentType).toBe('audio/mpeg');
    expect(await readBytes(mpeg.body)).toEqual(Array.from(fakeEngineClipBytes(mp3)));
    expect(elevenLabs.requests()).toEqual([{ method: 'renderClip', credential: { id: 'env:elevenlabs', version: 1 } }]);
  });

  it('refuses a clip with no text or no voice, or a language that is not a tag, as invalid_request, after its request (9.2 Opening)', async () => {
    const { engine } = fakeEngine();
    const renderClip = present(engine.renderClip, 'renderClip');
    const refused = [
      ['', 'contract-voice', 'en'],
      ['   ', 'contract-voice', 'en'],
      ['Hello.', '', 'en'],
      ['Hello.', 'contract-voice', 'English'],
    ] as const;
    for (const [text, voice, language] of refused) {
      const error = await failureOf(() => renderClip(text, voice, language));
      expect({ text, voice, language, kind: error.kind }).toEqual({ text, voice, language, kind: 'invalid_request' });
    }
    expect(engine.renderedClips()).toEqual([]);
    expect(engine.requests().map((request) => request.method)).toEqual(refused.map(() => 'renderClip'));
    engine.failNext('renderClip', 'quota');
    expect((await failureOf(() => renderClip('Hello.', 'contract-voice', 'en'))).kind).toBe('quota');
  });

  it('renders 10 ms of silence as a mono 16-bit WAV, or one mono MPEG Layer III frame at an MP3 rate (fakeEngineClipBytes)', () => {
    const wav = fakeEngineClipBytes({ contentType: 'audio/wav', sampleRateHz: 16_000, channels: 1 });
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(decoder.decode(wav.subarray(0, 4))).toBe('RIFF');
    expect(decoder.decode(wav.subarray(8, 16))).toBe('WAVEfmt ');
    expect({ channels: view.getUint16(22, true), sampleRateHz: view.getUint32(24, true), bytes: wav.length }).toEqual({
      channels: 1,
      sampleRateHz: 16_000,
      bytes: 44 + 160 * 2,
    });
    const frames = [
      { sampleRateHz: 44_100, header: [0xff, 0xfb, 0x90, 0xc0], length: 417 },
      { sampleRateHz: 22_050, header: [0xff, 0xf3, 0x90, 0xc0], length: 261 },
      { sampleRateHz: 8_000, header: [0xff, 0xe3, 0x98, 0xc0], length: 720 },
    ];
    for (const { sampleRateHz, header, length } of frames) {
      const frame = fakeEngineClipBytes({ contentType: 'audio/mpeg', sampleRateHz, channels: 1 });
      expect({ sampleRateHz, header: Array.from(frame.subarray(0, 4)), length: frame.length }).toEqual({
        sampleRateHz,
        header,
        length,
      });
    }
    expect(() => fakeEngineClipBytes({ contentType: 'audio/mpeg', sampleRateHz: 96_000, channels: 1 })).toThrow(
      "MP3 can't be at 96000 Hz",
    );
  });

  it('throws not_found for a call it never had or one that is over; hanging up an ended call does nothing', async () => {
    const { engine } = fakeEngine();
    expect((await failureOf(() => engine.follow('no-such-call', () => {}))).kind).toBe('not_found');
    expect((await failureOf(() => engine.hangUp('no-such-call'))).kind).toBe('not_found');
    const call = await answered(engine);
    await engine.hangUp(call.engineCallId);
    await engine.hangUp(call.engineCallId);
    expect(engine.call(call.engineCallId)).toMatchObject({ state: 'ended', hungUp: true });
    expect((await failureOf(() => engine.transfer(call.engineCallId, TRANSFER_TO))).kind).toBe('not_found');
    expect((await failureOf(() => engine.follow(call.engineCallId, () => {}))).kind).toBe('not_found');
    expect(() => engine.emit(call.engineCallId, { type: 'started' })).toThrow('is ended');
  });

  it('closes a session for good: closed keeps its first reason, and sending on it throws invalid_request', async () => {
    const { engine } = fakeEngine();
    const call = await answered(engine);
    const session = await engine.follow(call.engineCallId, () => {});
    expect(engine.call(call.engineCallId)?.followers).toBe(1);
    engine.loseChannel(call.engineCallId);
    engine.endCall(call.engineCallId);
    expect(await session.closed).toEqual({ reason: 'lost' });
    expect(engine.call(call.engineCallId)?.followers).toBe(0);
    expect((await failureOf(() => session.instruct('Are you there?'))).kind).toBe('invalid_request');
  });

  it('refuses an answer to a question the engine never asked, and logs session messages with the follow credential (10.2)', async () => {
    const { engine } = fakeEngine();
    const call = await answered(engine);
    const session = await engine.follow(call.engineCallId, () => {});
    const answerQuestion = present(session.answerQuestion?.bind(session), 'answerQuestion');
    expect((await failureOf(() => answerQuestion('never-asked', 'Yes.'))).kind).toBe('invalid_request');
    engine.emit(call.engineCallId, { type: 'question', delegationId: 'asked', text: 'Is the clinic open today?' });
    await answerQuestion('asked', 'Yes.');
    expect(engine.sessionInputs(call.engineCallId)).toEqual([{ kind: 'answer', delegationId: 'asked', text: 'Yes.' }]);
    expect(engine.requests().map((request) => request.method)).toEqual([
      'answer',
      'follow',
      'answerQuestion',
      'answerQuestion',
    ]);
  });

  it('records an Out-A call with its trunk and SIP credentials, which an answered event moves to answered (4.2, NF-7)', async () => {
    const { engine } = fakeEngine();
    const placeCall = present(engine.placeCall, 'placeCall');
    const trunk: TerminationRef = {
      carrier: 'twilio',
      uri: 'sips:termination.example.test:5061',
      auth: { username: 'sip-user', password: new Secret('test-sip-password') },
    };
    const plan = contractSessionPlan({ direction: 'outbound' });
    const { engineCallId } = await placeCall({ to: CALLEE, from: ORG_NUMBER, trunk, plan });
    expect(engine.call(engineCallId)).toMatchObject({
      direction: 'outbound',
      state: 'placed',
      account: 'env:openai',
    });
    expect(engine.dialledCall(engineCallId)).toEqual({
      to: CALLEE,
      from: ORG_NUMBER,
      terminationUri: 'sips:termination.example.test:5061',
      auth: { username: 'sip-user', password: 'test-sip-password' },
    });
    expect(engine.receivedPlan(engineCallId, null)?.toolUrls).toEqual([`${EDGE}/mcp`]);
    engine.emit(engineCallId, { type: 'ringing' });
    engine.emit(engineCallId, { type: 'answered', machine: false });
    expect(engine.call(engineCallId)?.state).toBe('answered');
    expect((await failureOf(() => placeCall({ to: '5550143', from: ORG_NUMBER, trunk, plan }))).kind).toBe(
      'invalid_request',
    );
    const noAuth = { ...trunk, auth: { username: '', password: new Secret('test-sip-password') } };
    expect((await failureOf(() => placeCall({ to: CALLEE, from: ORG_NUMBER, trunk: noAuth, plan }))).kind).toBe(
      'invalid_request',
    );
  });

  it("records prepared credentials, with a request each, and refuses another vendor's", async () => {
    const { engine, store } = fakeEngine();
    const org = store.current('openai', 'org');
    await engine.bound({ credential: store.current('openai', 'default') }).prepare(org);
    expect(engine.prepared.map((credential) => credentialRef(credential))).toEqual([
      { id: 'cred-openai-org', version: 1 },
    ]);
    expect(engine.requests()).toEqual([{ method: 'prepare', credential: { id: 'cred-openai-org', version: 1 } }]);
    expect((await failureOf(() => engine.prepare(store.current('twilio', 'org')))).kind).toBe('invalid_request');
  });

  it('makes the same IDs in every fresh instance', async () => {
    const run = async () => {
      const { engine } = fakeEngine();
      const call = await answered(engine);
      return { callId: call.engineCallId, event: engine.emit(call.engineCallId, { type: 'started' }).id };
    };
    expect(await run()).toEqual(await run());
  });
});

describe('contractSessionPlan', () => {
  it("gives the organization's date with its day of the week, the time and the time zone, and they agree (10.3, Q22)", () => {
    // 19:00 UTC on 4 December 2026, as the Toronto organization's clock reads it.
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Toronto',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(Date.UTC(2026, 11, 4, 19, 0, 0)));
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((found) => found.type === type)?.value;
    const local = `${part('weekday')} ${part('day')} ${part('month')} ${part('year')}, ${part('hour')}:${part('minute')}`;
    expect(local).toBe('Friday 4 December 2026, 14:00');
    expect(contractSessionPlan().instructions).toContain(`It is ${local}, in America/Toronto.`);
  });
});

describe('what every call starts with (IN-1, IN-6, 10.2, 12)', () => {
  it("every plan's call limit is PLAN_CALL_LIMIT_SECONDS, 30 minutes, and the call token outlives it by 5 minutes (IN-6, 6.3; Q196)", () => {
    expect(PLAN_CALL_LIMIT_SECONDS).toBe(30 * 60);
    expect(contractSessionPlan().maxDurationSeconds).toBe(PLAN_CALL_LIMIT_SECONDS);
    expect(contractSessionPlan({ direction: 'outbound' }).maxDurationSeconds).toBe(PLAN_CALL_LIMIT_SECONDS);
    const start = new Date('2026-12-04T19:00:00Z');
    expect(callTokenExpiresAt(start, PLAN_CALL_LIMIT_SECONDS).toISOString()).toBe('2026-12-04T19:35:00.000Z');
  });

  it('the inbound notice says it is an automated assistant and that the call is recorded, in English and French, and names the organization (IN-1; Q201)', () => {
    expect(inboundNotice('Contract Dental', 'en')).toBe(
      'Hello, this is the automated assistant for Contract Dental. This call is recorded.',
    );
    expect(inboundNotice(' Clinique $& Tremblay ', 'fr-CA')).toBe(
      "Bonjour, ici l'assistant automatisé de Clinique $& Tremblay. Cet appel est enregistré.",
    );
    expect(inboundNotice('Contract Dental', 'fr')).toContain('enregistré');
    // Another language gets the English notice until it has a wording of its own.
    expect(inboundNotice('Contract Dental', 'es-419')).toBe(inboundNotice('Contract Dental', 'en'));
    expect(inboundNotice('Contract Dental', 'fro')).toBe(inboundNotice('Contract Dental', 'en'));
    // A language tag's letter case carries no meaning.
    expect(inboundNotice('Contract Dental', 'FR')).toBe(inboundNotice('Contract Dental', 'fr'));
    expect(inboundNotice('Contract Dental', 'Fr-ca')).toBe(inboundNotice('Contract Dental', 'fr'));
    for (const template of Object.values(INBOUND_NOTICE_TEMPLATES)) expect(template).toContain('{organization}');
    expect(() => inboundNotice('  ', 'en')).toThrow(TypeError);
  });

  it('the outbound opening is the notice, then asks for the callee by the first word of their name, which is left out without one (9.2 "Opening"; Q264)', () => {
    expect(outboundOpening('Contract Dental', 'Jane Doe', 'en')).toBe(
      'Hello, this is the automated assistant for Contract Dental. This call is recorded. Am I speaking with Jane?',
    );
    expect(outboundOpening(' Clinique $& Tremblay ', '  Marie-Ève  Tremblay ', 'fr-CA')).toBe(
      "Bonjour, ici l'assistant automatisé de Clinique $& Tremblay. Cet appel est enregistré. Est-ce que je parle à Marie-Ève?",
    );
    for (const name of [null, '', '   ']) {
      expect(outboundOpening('Contract Dental', name, 'en')).toBe(inboundNotice('Contract Dental', 'en'));
      expect(outboundOpening('Contract Dental', name, 'FR')).toBe(inboundNotice('Contract Dental', 'fr'));
    }
    // Another language gets the English opening until it has a wording of its own.
    expect(outboundOpening('Contract Dental', 'Jane', 'es-419')).toBe(outboundOpening('Contract Dental', 'Jane', 'en'));
    expect(outboundOpening('Contract Dental', '$1 $&', 'en')).toContain('Am I speaking with $1?');
    for (const template of Object.values(OUTBOUND_NAME_QUESTION_TEMPLATES)) expect(template).toContain('{first name}');
    expect(() => outboundOpening('  ', 'Jane', 'en')).toThrow(TypeError);
    // The suite's outbound plan opens with it.
    expect(contractSessionPlan({ direction: 'outbound' }).greeting.text).toBe(
      outboundOpening('Contract Dental', 'Jane Doe', 'en'),
    );
  });

  it("an agent with no greeting says the fixed default after the notice, in the agent's language, and one with a greeting says its own (Q262)", () => {
    expect(inboundGreetingText('Thanks for calling Contract Dental.', 'en')).toBe(
      'Thanks for calling Contract Dental.',
    );
    expect(inboundGreetingText('  Merci d’avoir appelé.  ', 'fr')).toBe('Merci d’avoir appelé.');
    expect(inboundGreetingText(null, 'en')).toBe(DEFAULT_GREETING_TEMPLATES.en);
    expect(inboundGreetingText('   ', 'en-CA')).toBe(DEFAULT_GREETING_TEMPLATES.en);
    expect(inboundGreetingText(null, 'fr-CA')).toBe(DEFAULT_GREETING_TEMPLATES.fr);
    expect(inboundGreetingText(null, 'FR')).toBe(DEFAULT_GREETING_TEMPLATES.fr);
    expect(inboundGreetingText(null, 'es-419')).toBe(DEFAULT_GREETING_TEMPLATES.en);
    for (const template of Object.values(DEFAULT_GREETING_TEMPLATES)) {
      expect(template.trim()).not.toBe('');
      // The default says neither of the notice's statements again.
      expect(template).not.toMatch(/record|enregistr|automat/i);
    }
    const plan = contractSessionPlan();
    expect(() =>
      checkSessionPlan({ ...plan, greeting: { ...plan.greeting, text: inboundGreetingText(null, plan.language) } }),
    ).not.toThrow();
  });

  it("the suite's inbound plan carries the notice beside a greeting that says neither statement, and its outbound plan the fixed opening without one (IN-1, 9.2)", () => {
    const inbound = contractSessionPlan();
    expect(inbound.greeting.notice).toBe(inboundNotice('Contract Dental', 'en'));
    expect(inbound.greeting.text).not.toContain('recorded');
    expect(inbound.greeting.text).not.toContain('automated');
    const outbound = contractSessionPlan({ direction: 'outbound' });
    expect(outbound.greeting.notice).toBeNull();
    expect(outbound.greeting.text).toContain('automated assistant');
    expect(outbound.greeting.text).toContain('This call is recorded.');
  });

  it('checkSessionPlan refuses an inbound plan without the notice and any greeting without a text, with a TypeError (IN-1, 10.4)', () => {
    const inbound = contractSessionPlan();
    const outbound = contractSessionPlan({ direction: 'outbound' });
    expect(() => checkSessionPlan(inbound)).not.toThrow();
    expect(() => checkSessionPlan(outbound)).not.toThrow();
    const broken: SessionPlan[] = [
      { ...inbound, greeting: { ...inbound.greeting, notice: null } },
      { ...inbound, greeting: { ...inbound.greeting, notice: '' } },
      { ...inbound, greeting: { ...inbound.greeting, text: '', fixtureUrl: 'https://edge.example.test/greeting.wav' } },
      { ...outbound, greeting: { ...outbound.greeting, text: ' ' } },
    ];
    for (const plan of broken) expect(() => checkSessionPlan(plan)).toThrow(TypeError);
  });

  it('checkSessionPlan accepts only a notice in the wording of INBOUND_NOTICE_TEMPLATES around a name (IN-1)', () => {
    const inbound = contractSessionPlan();
    const withNotice = (notice: string): SessionPlan => ({ ...inbound, greeting: { ...inbound.greeting, notice } });
    for (const language of ['en', 'fr', 'fr-CA', 'FR', 'es-419']) {
      const notice = inboundNotice('Clinique $& Tremblay', language);
      expect(isInboundNotice(notice)).toBe(true);
      expect(() => checkSessionPlan(withNotice(notice))).not.toThrow();
    }
    const english = inboundNotice('Contract Dental', 'en');
    const refused = [
      'Hi.',
      'Hello, this is Contract Dental.',
      english.replace(' This call is recorded.', ''),
      english.replace('automated assistant', 'assistant'),
      `${english} Or maybe not.`,
      `Well. ${english}`,
      english.toUpperCase(),
      INBOUND_NOTICE_TEMPLATES.en.replace('{organization}', ''),
      INBOUND_NOTICE_TEMPLATES.fr.replace('{organization}', '  '),
    ];
    for (const notice of refused) {
      expect(isInboundNotice(notice)).toBe(false);
      expect(() => checkSessionPlan(withNotice(notice))).toThrow(TypeError);
    }
  });

  it('FakeVoiceEngine refuses such a plan before any request, on every engine, and the call can still be answered (IN-1)', async () => {
    for (const id of ['gpt-live', 'ultravox', 'elevenlabs'] as const) {
      const { engine } = fakeEngine({ engine: id });
      const call = await incoming(engine);
      const plan = contractSessionPlan();
      const withoutNotice = { ...plan, greeting: { ...plan.greeting, notice: null } };
      let error: unknown = null;
      try {
        await engine.answer(call, withoutNotice);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect(engine.requests()).toEqual([]);
      expect(engine.call(call.engineCallId)).toMatchObject({ state: 'incoming' });
      expect(await engine.answer(call, plan)).toMatchObject({ ok: true });
    }
  });

  it('FakeVoiceEngine records whether the vendor may keep the conversation: false by default, true only when the plan says so (10.2 store: false; 12; 20.1 row 10)', async () => {
    expect(VENDOR_STORES_CONVERSATION_DEFAULT).toBe(false);
    for (const id of ['gpt-live', 'ultravox'] as const) {
      const { engine } = fakeEngine({ engine: id });
      for (const vendorStoresConversation of [false, true]) {
        const call = await incoming(engine);
        const plan = contractSessionPlan({ vendorStoresConversation });
        const result = await engine.answer(call, plan);
        if (!result.ok) throw new Error(`answer failed: ${result.detail}`);
        expect(engine.receivedPlan(call.engineCallId, result.webhookResponse)?.store).toBe(vendorStoresConversation);
      }
      const defaultCall = await incoming(engine);
      const answeredByDefault = await engine.answer(defaultCall, contractSessionPlan());
      if (!answeredByDefault.ok) throw new Error(`answer failed: ${answeredByDefault.detail}`);
      expect(engine.receivedPlan(defaultCall.engineCallId, answeredByDefault.webhookResponse)?.store).toBe(false);
    }
  });
});
