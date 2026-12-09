// The carrier fake against its contract suite (Carrier, 10.6), and tests of the fake's own controls.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { E164 } from '../src/common.ts';
import { INBOUND_WEBHOOKS } from '../src/constants.ts';
import {
  FAKE_CARRIER_NUMBERS,
  FakeCarrier,
  FakeCarrierAmdReplySchema,
  FakeCarrierJsonHookBodySchema,
} from '../src/fakes/carrier.ts';
import { TELEPHONY_FAKE_SIGNATURE_HEADER, telephonyFakeSignature } from '../src/fakes/voice-engine.ts';
import { carrierContract } from '../src/suites/carrier.ts';
import type { CarrierId, DialAndBridgeInput, TrunkSpec } from '../src/vendors/carrier.ts';
import { Secret } from '../src/vendors/credentials.ts';
import type { RawRequest, VerifiedHook } from '../src/vendors/http.ts';
import {
  CALLER,
  carrierInstance,
  decoder,
  EDGE,
  failureOf,
  ORG_ID,
  ORG_NUMBER,
  present,
  steppingClock,
  TestCredentials,
} from './telephony-fixtures.ts';

for (const carrier of ['twilio', 'telnyx'] as const) {
  carrierContract(`FakeCarrier (${carrier})`, { create: () => carrierInstance(carrier) });
}

const TRUNK_SPEC: TrunkSpec = { name: 'org-trunk', origination: [{ uri: 'sip:engine.example.test', priority: 10 }] };
const SAFETY_NET = 'https://safety-net.example.test/inbound';

function hookUrl(carrier: CarrierId, routeToken: string, kind: string): string {
  return `${EDGE}/hooks/${carrier}/${routeToken}/${kind}`;
}

function dialInput(carrier: CarrierId, routeToken: string): DialAndBridgeInput {
  return {
    to: CALLER,
    from: ORG_NUMBER,
    sipUri: 'sip:engine.example.test',
    headers: { 'X-DR-Task': 'task_1' },
    amd: true,
    // With the call's ID, as the dialer adds it (DialAndBridgeInput.statusUrl; Q174).
    statusUrl: `${hookUrl(carrier, routeToken, 'call-status')}?call=call_1`,
    amdUrl: hookUrl(carrier, routeToken, 'amd'),
    voicemailAudioUrl: `${EDGE}/audio/voicemail.wav`,
  };
}

function termination(n: number): NonNullable<TrunkSpec['termination']> {
  return {
    credentialRef: 'termination',
    username: `sip-user-${n}`,
    password: new Secret(`test-sip-password-${n}`),
    geo: ['CA'],
  };
}

async function verified(carrier: FakeCarrier, request: RawRequest, routeToken: string): Promise<VerifiedHook> {
  return present(await carrier.verifyWebhook(request, routeToken), 'a verified webhook');
}

describe('FakeCarrier controls', () => {
  it('offers FAKE_CARRIER_NUMBERS by default; a bought number leaves the sale and belongs to its account', async () => {
    const carrier = new FakeCarrier({ credentials: new TestCredentials() });
    expect(carrier.vendor).toBe('twilio');
    expect(carrier.available).toEqual([...FAKE_CARRIER_NUMBERS]);
    expect(await carrier.searchNumbers({ country: 'US', areaCode: '212' })).toEqual(['+12125550101', '+12125550102']);
    const trunk = await carrier.ensureTrunk(TRUNK_SPEC);
    expect(trunk).toEqual({
      carrier: 'twilio',
      carrierTrunkId: 'twilio-trunk-1',
      terminationUri: null,
      credentialId: 'env:twilio',
    });
    const smsUrl = hookUrl('twilio', 'rt-twilio-default', 'sms');
    const { numberId } = await carrier.buyNumber('+12125550101', trunk, smsUrl);
    expect(await carrier.searchNumbers({ country: 'US', areaCode: '212' })).toEqual(['+12125550102']);
    expect(carrier.numbers).toEqual([
      { numberId, account: 'env:twilio', e164: '+12125550101', carrierTrunkId: 'twilio-trunk-1', smsUrl },
    ]);
    await carrier.releaseNumber(numberId);
    expect(carrier.numbers).toEqual([]);
    expect(await carrier.searchNumbers({ country: 'US', areaCode: '212' })).toEqual(['+12125550102']);
  });

  it('patches the trunk of the same account and name: a field left out keeps its value, null removes it, and termination rotates (7.3; TrunkSpec)', async () => {
    const carrier = new FakeCarrier({ credentials: new TestCredentials() });
    const full = await carrier.ensureTrunk({
      ...TRUNK_SPEC,
      termination: termination(1),
      disasterRecoveryUrl: SAFETY_NET,
    });
    expect(full.terminationUri).toBe('sips:twilio-trunk-1.pstn.twilio.example.test:5061');
    expect(await carrier.ensureTrunk({ name: 'org-trunk', termination: termination(2) })).toEqual(full);
    const failover = [
      { uri: 'sip:engine.example.test', priority: 20 },
      { uri: 'sip:fallback.example.test', priority: 10 },
    ];
    expect(await carrier.ensureTrunk({ name: 'org-trunk', origination: failover })).toEqual(full);
    expect(carrier.trunk('twilio-trunk-1')).toEqual({
      carrierTrunkId: 'twilio-trunk-1',
      account: 'env:twilio',
      name: 'org-trunk',
      origination: [
        { uri: 'sip:fallback.example.test', priority: 10 },
        { uri: 'sip:engine.example.test', priority: 20 },
      ],
      termination: {
        credentialRef: 'termination',
        username: 'sip-user-2',
        password: 'test-sip-password-2',
        geo: ['CA'],
      },
      terminationUri: 'sips:twilio-trunk-1.pstn.twilio.example.test:5061',
      disasterRecoveryUrl: SAFETY_NET,
    });
    const plain = await carrier.ensureTrunk({ name: 'org-trunk', termination: null, disasterRecoveryUrl: null });
    expect(plain).toEqual({ ...full, terminationUri: null });
    expect(carrier.trunks).toEqual([
      {
        carrierTrunkId: 'twilio-trunk-1',
        account: 'env:twilio',
        name: 'org-trunk',
        origination: [
          { uri: 'sip:fallback.example.test', priority: 10 },
          { uri: 'sip:engine.example.test', priority: 20 },
        ],
        termination: null,
        terminationUri: null,
        disasterRecoveryUrl: null,
      },
    ]);
    const another = await carrier.bound({ orgId: ORG_ID }).ensureTrunk(TRUNK_SPEC);
    expect(another).toMatchObject({ carrierTrunkId: 'twilio-trunk-2', credentialId: 'cred-twilio-org' });
  });

  it('refuses to create a trunk without origination, and a spec with a blank name, a non-SIP address, a bad URL or an empty termination', async () => {
    const carrier = new FakeCarrier({ credentials: new TestCredentials() });
    const refused = async (spec: TrunkSpec) => (await failureOf(() => carrier.ensureTrunk(spec))).kind;
    expect(await refused({ name: 'org-trunk', termination: termination(1), disasterRecoveryUrl: SAFETY_NET })).toBe(
      'invalid_request',
    );
    expect(carrier.trunks).toEqual([]);
    await carrier.ensureTrunk(TRUNK_SPEC);
    expect(await refused({ ...TRUNK_SPEC, name: ' ' })).toBe('invalid_request');
    expect(
      await refused({ name: 'org-trunk', origination: [{ uri: 'https://engine.example.test', priority: 1 }] }),
    ).toBe('invalid_request');
    expect(await refused({ name: 'org-trunk', disasterRecoveryUrl: 'not a url' })).toBe('invalid_request');
    expect(await refused({ name: 'org-trunk', termination: { ...termination(1), username: '' } })).toBe(
      'invalid_request',
    );
    expect(carrier.trunk('twilio-trunk-1')).toMatchObject({ termination: null, disasterRecoveryUrl: null });
  });

  it("refuses a number not for sale, another account's or carrier's trunk, and a number it doesn't hold", async () => {
    const carrier = new FakeCarrier({ credentials: new TestCredentials() });
    const trunk = await carrier.ensureTrunk(TRUNK_SPEC);
    const sms = hookUrl('twilio', 'rt-twilio-default', 'sms');
    expect((await failureOf(() => carrier.buyNumber('+15145550199', trunk, sms))).kind).toBe('invalid_request');
    const forOrg = carrier.bound({ orgId: ORG_ID });
    expect((await failureOf(() => forOrg.buyNumber('+15145550101', trunk, sms))).kind).toBe('not_found');
    const unknown = { ...trunk, carrierTrunkId: 'twilio-trunk-99' };
    expect((await failureOf(() => carrier.buyNumber('+15145550101', unknown, sms))).kind).toBe('not_found');
    const telnyx = { ...trunk, carrier: 'telnyx' as const };
    expect((await failureOf(() => carrier.buyNumber('+15145550101', telnyx, sms))).kind).toBe('invalid_request');
    expect((await failureOf(() => carrier.releaseNumber('twilio-number-99'))).kind).toBe('not_found');
    expect(carrier.available.map((offer) => offer.e164)).toContain('+15145550101');
  });

  it('verifies caller IDs: held numbers are verified; others pend with a code shown (twilio) or sent (telnyx) (11.3)', async () => {
    const twilio = new FakeCarrier();
    const trunk = await twilio.ensureTrunk(TRUNK_SPEC);
    await twilio.buyNumber('+15145550101', trunk, hookUrl('twilio', 'rt_env_twilio', 'sms'));
    expect(await twilio.verifyCallerId('+15145550101')).toEqual({ status: 'verified' });
    expect(await twilio.verifyCallerId('+15145550188')).toEqual({ status: 'pending', code: '100001' });
    expect(twilio.sentCode('+15145550188')).toBeNull();
    expect(await twilio.confirmCallerId('+15145550188', null)).toBe('pending');
    twilio.ownerEntersCode('+15145550188', '100001');
    expect(await twilio.confirmCallerId('+15145550188', null)).toBe('verified');
    expect(await twilio.verifyCallerId('+15145550188')).toEqual({ status: 'verified' });
    twilio.setCallerIdStatus('+15145550189', 'unsupported');
    expect(await twilio.verifyCallerId('+15145550189')).toEqual({ status: 'unsupported' });
    const telnyx = new FakeCarrier({ carrier: 'telnyx' });
    expect(await telnyx.verifyCallerId('+15145550188')).toEqual({ status: 'pending', code: null });
    expect(telnyx.sentCode('+15145550188')).toBe('100001');
    expect(await telnyx.confirmCallerId('+15145550188', null)).toBe('pending');
    expect(await telnyx.confirmCallerId('+15145550188', '999999')).toBe('failed');
    expect(await telnyx.confirmCallerId('+15145550188', '100001')).toBe('failed');
    expect(await telnyx.verifyCallerId('+15145550188')).toEqual({ status: 'pending', code: null });
    expect(await telnyx.confirmCallerId('+15145550188', present(telnyx.sentCode('+15145550188'), 'a code'))).toBe(
      'verified',
    );
  });

  it('registers held numbers for outbound caller ID: at once, or pending under review until approved; release drops it (11.3, 12)', async () => {
    const carrier = new FakeCarrier({ credentials: new TestCredentials() });
    const trunk = await carrier.ensureTrunk(TRUNK_SPEC);
    const { numberId } = await carrier.buyNumber('+15145550101', trunk, hookUrl('twilio', 'rt-twilio-default', 'sms'));
    expect(await carrier.registerOutboundNumber('+15145550101', 'Contract Dental')).toBe('registered');
    expect(carrier.registrations).toEqual([
      { e164: '+15145550101', account: 'env:twilio', callerName: 'Contract Dental', status: 'registered' },
    ]);
    carrier.holdRegistration('+15145550101');
    expect(await carrier.registerOutboundNumber('+15145550101', 'Contract Dental Care')).toBe('pending');
    expect(carrier.registration('+15145550101')).toEqual({
      e164: '+15145550101',
      account: 'env:twilio',
      callerName: 'Contract Dental Care',
      status: 'pending',
    });
    carrier.approveRegistration('+15145550101');
    expect(carrier.registration('+15145550101')?.status).toBe('registered');
    const register = (e164: E164, callerName: string, on = carrier) =>
      failureOf(() => on.registerOutboundNumber(e164, callerName));
    expect((await register('+15145550101', ' ')).kind).toBe('invalid_request');
    expect((await register('555-0101', 'Contract Dental')).kind).toBe('invalid_request');
    expect((await register('+15145550101', 'Contract Dental', carrier.bound({ orgId: ORG_ID }))).kind).toBe(
      'not_found',
    );
    expect(carrier.requests().at(-1)).toEqual({
      method: 'registerOutboundNumber',
      credential: { id: 'cred-twilio-org', version: 1 },
    });
    await carrier.releaseNumber(numberId);
    expect(carrier.registrations).toEqual([]);
    expect(carrier.registration('+15145550101')).toBeNull();
    const withoutEquivalent = new FakeCarrier({ carrier: 'telnyx', outboundRegistration: false });
    expect(await withoutEquivalent.registerOutboundNumber('+15145550101', 'Contract Dental')).toBe('unsupported');
    expect(withoutEquivalent.bound().failNext('registerOutboundNumber', 'unavailable')).toBe(true);
    expect(await withoutEquivalent.registerOutboundNumber('+15145550101', 'Contract Dental')).toBe('unsupported');
    expect(withoutEquivalent.requests()).toEqual([]);
  });

  it('counts text segments as GSM-7 or UCS-2 (14.4), and keeps each text with its account and status URL', async () => {
    const carrier = new FakeCarrier({ carrier: 'telnyx' });
    const statusUrl = hookUrl('telnyx', 'rt_env_telnyx', 'sms');
    await carrier.holdNumber(ORG_NUMBER);
    const segments = async (body: string) => (await carrier.sendText({ from: ORG_NUMBER, to: CALLER, body })).segments;
    expect(await carrier.sendText({ from: ORG_NUMBER, to: CALLER, body: 'Your code is 4321.', statusUrl })).toEqual({
      id: 'telnyx-text-1',
      segments: 1,
    });
    expect(await segments('a'.repeat(160))).toBe(1);
    expect(await segments('a'.repeat(161))).toBe(2);
    expect(await segments('a'.repeat(306))).toBe(2);
    expect(await segments('a'.repeat(307))).toBe(3);
    expect(await segments('{'.repeat(80))).toBe(1);
    expect(await segments('{'.repeat(81))).toBe(2);
    expect(await segments('é'.repeat(160))).toBe(1);
    expect(await segments('ç'.repeat(70))).toBe(1);
    expect(await segments('ç'.repeat(71))).toBe(2);
    expect(await segments('ç'.repeat(134))).toBe(2);
    expect(await segments('ç'.repeat(135))).toBe(3);
    expect(carrier.outbox()[0]).toEqual({
      id: 'telnyx-text-1',
      account: 'env:telnyx',
      from: ORG_NUMBER,
      to: CALLER,
      body: 'Your code is 4321.',
      statusUrl,
      segments: 1,
    });
    const send = (message: { to: E164; body: string; statusUrl?: string }) =>
      failureOf(() => carrier.sendText({ from: ORG_NUMBER, ...message }));
    expect((await send({ to: CALLER, body: ' ' })).kind).toBe('invalid_request');
    expect((await send({ to: '555-0142', body: 'Hi' })).kind).toBe('invalid_request');
    expect((await send({ to: CALLER, body: 'Hi', statusUrl: 'not a url' })).kind).toBe('invalid_request');
  });

  it('refuses a text from a number the sending account does not hold, in either direction between an organization and the operator (7.1, 11.3; Q199; review items 64 and 65)', async () => {
    const carrier = new FakeCarrier({ credentials: new TestCredentials() });
    const forOrg = carrier.bound({ orgId: ORG_ID });
    const numberId = await forOrg.holdNumber(ORG_NUMBER);
    expect(await forOrg.holdNumber(ORG_NUMBER)).toBe(numberId);
    expect(carrier.requests()).toEqual([]);
    expect(carrier.number(numberId)).toMatchObject({ e164: ORG_NUMBER, account: 'cred-twilio-org' });
    // The operator's account, which `credentialFor` answers when the organization's own credential fails (7.5).
    const viaDefault = await failureOf(() =>
      carrier.sendText({ from: ORG_NUMBER, to: CALLER, body: 'Your code is 4321.' }),
    );
    expect(viaDefault.kind).toBe('invalid_request');
    await carrier.holdNumber('+15145550101');
    const viaOrg = await failureOf(() =>
      forOrg.sendText({ from: '+15145550101', to: CALLER, body: 'Your code is 4321.' }),
    );
    expect(viaOrg.kind).toBe('invalid_request');
    expect(carrier.outbox()).toEqual([]);
    await forOrg.sendText({ from: ORG_NUMBER, to: CALLER, body: 'Your code is 4321.' });
    await carrier.sendText({ from: '+15145550101', to: CALLER, body: 'Your code is 4321.' });
    expect(carrier.outbox().map((text) => [text.account, text.from])).toEqual([
      ['cred-twilio-org', ORG_NUMBER],
      ['env:twilio', '+15145550101'],
    ]);
    // A number given up can no longer send.
    await forOrg.releaseNumber(numberId);
    expect((await failureOf(() => forOrg.sendText({ from: ORG_NUMBER, to: CALLER, body: 'Hi' }))).kind).toBe(
      'invalid_request',
    );
  });

  it('refuses a dial showing a caller ID the dialling account neither holds nor has verified (11.3; Q199)', async () => {
    const carrier = new FakeCarrier({ credentials: new TestCredentials() });
    const forOrg = carrier.bound({ orgId: ORG_ID });
    await forOrg.holdNumber(ORG_NUMBER);
    const input = dialInput('twilio', 'rt_env_twilio');
    expect((await failureOf(() => carrier.dialAndBridge(input))).kind).toBe('invalid_request');
    expect(carrier.dials()).toEqual([]);
    await forOrg.dialAndBridge(dialInput('twilio', 'rt-twilio-org'));
    // A number held elsewhere that the account verified as caller ID may be shown (11.3).
    const elsewhere = '+15145550102';
    const pending = await carrier.verifyCallerId(elsewhere);
    expect(pending.status).toBe('pending');
    expect((await failureOf(() => carrier.dialAndBridge({ ...input, from: elsewhere }))).kind).toBe('invalid_request');
    if (pending.status === 'pending' && pending.code !== null) carrier.ownerEntersCode(elsewhere, pending.code);
    expect(await carrier.confirmCallerId(elsewhere, null)).toBe('verified');
    await carrier.dialAndBridge({ ...input, from: elsewhere });
    expect(carrier.dials().map((dial) => [dial.account, dial.from])).toEqual([
      ['cred-twilio-org', ORG_NUMBER],
      ['env:twilio', elsewhere],
    ]);
  });

  it('records dials with their scripted outcome, the status URL as given, query included, and an AMD URL that carries the bridge in its query (9.2; Q174)', async () => {
    const carrier = new FakeCarrier();
    carrier.scriptDialOutcome({ answeredBy: 'machine' }, { status: 'busy' });
    await carrier.holdNumber(ORG_NUMBER);
    const input = dialInput('twilio', 'rt_env_twilio');
    for (let i = 0; i < 3; i++) await carrier.dialAndBridge(input);
    expect(carrier.dials().map((dial) => [dial.carrierCallId, dial.outcome])).toEqual([
      ['twilio-call-1', { answeredBy: 'machine' }],
      ['twilio-call-2', { status: 'busy' }],
      ['twilio-call-3', { answeredBy: 'human' }],
    ]);
    const [first] = carrier.dials();
    expect(first).toMatchObject({
      carrierCallId: 'twilio-call-1',
      account: 'env:twilio',
      to: CALLER,
      from: ORG_NUMBER,
      amd: true,
      statusUrl: input.statusUrl,
      up: true,
    });
    const amdUrl = new URL(present(first, 'the first dial').amdUrl);
    expect(`${amdUrl.origin}${amdUrl.pathname}`).toBe(input.amdUrl);
    expect(Object.fromEntries(amdUrl.searchParams)).toEqual({
      dr_sip: input.sipUri,
      dr_headers: JSON.stringify(input.headers),
      dr_voicemail: input.voicemailAudioUrl,
    });
  });

  it('signs dial outcomes and incoming texts as the account that holds them, and reads them back (9.2, 10.1)', async () => {
    const carrier = new FakeCarrier({ credentials: new TestCredentials() });
    carrier.scriptDialOutcome({ status: 'no_answer' });
    const forOrg = carrier.bound({ orgId: ORG_ID });
    await forOrg.holdNumber(ORG_NUMBER);
    const input = dialInput('twilio', 'rt-twilio-org');
    const { carrierCallId } = await forOrg.dialAndBridge(input);
    const status = await carrier.signedDialOutcome(carrierCallId);
    expect(status.url).toBe(input.statusUrl);
    expect(new URLSearchParams(decoder.decode(status.body)).get('CallStatus')).toBe('no-answer');
    expect(await carrier.verifyWebhook(status, 'rt-twilio-default')).toBeNull();
    const statusHook = await verified(carrier, status, 'rt-twilio-org');
    expect(statusHook.kind).toBe('call-status');
    expect(statusHook.query).toEqual({ call: 'call_1' });
    expect((await carrier.handleWebhook(statusHook)).event).toEqual({
      type: 'call.status',
      carrierCallId,
      status: 'no_answer',
      durationSeconds: null,
      sipCode: null,
    });
    expect(carrier.callIsUp(carrierCallId)).toBe(false);
    const trunk = await forOrg.ensureTrunk(TRUNK_SPEC);
    const smsUrl = hookUrl('twilio', 'rt-twilio-org', 'sms');
    await forOrg.buyNumber('+15145550101', trunk, smsUrl);
    const text = await carrier.signedIncomingText({ to: '+15145550101', from: CALLER, body: 'STOP' });
    expect(text.url).toBe(smsUrl);
    const textHook = await verified(carrier, text, 'rt-twilio-org');
    expect((await carrier.handleWebhook(textHook)).event).toEqual({
      type: 'sms.received',
      messageId: 'twilio-inbound-text-1',
      from: CALLER,
      to: '+15145550101',
      body: 'STOP',
    });
  });

  it("answers the AMD webhook with a reply on twilio, and with a command on the webhook's credential on telnyx (9.2)", async () => {
    const twilio = new FakeCarrier();
    await twilio.holdNumber(ORG_NUMBER);
    const input = dialInput('twilio', 'rt_env_twilio');
    const human = await twilio.dialAndBridge(input);
    const humanHook = await verified(
      twilio,
      await twilio.signedAmd({ carrierCallId: human.carrierCallId, result: 'human' }),
      'rt_env_twilio',
    );
    const reply = await twilio.handleWebhook(humanHook);
    expect(FakeCarrierAmdReplySchema.parse(JSON.parse(reply.response.body ?? 'null'))).toEqual({
      action: 'bridge',
      sip_uri: input.sipUri,
      headers: input.headers,
    });
    expect(twilio.requests().map((request) => request.method)).toEqual(['dialAndBridge']);
    const unsure = await twilio.dialAndBridge(input);
    const unsureHook = await verified(
      twilio,
      await twilio.signedAmd({ carrierCallId: unsure.carrierCallId, result: 'unknown' }),
      'rt_env_twilio',
    );
    const unsureReply = await twilio.handleWebhook(unsureHook);
    expect(twilio.afterAmd(unsure.carrierCallId, unsureReply.response)).toEqual({
      action: 'voicemail',
      audioUrl: input.voicemailAudioUrl,
    });

    const telnyx = new FakeCarrier({ carrier: 'telnyx', credentials: new TestCredentials() });
    await telnyx.bound({ orgId: ORG_ID }).holdNumber(ORG_NUMBER);
    const machine = await telnyx.bound({ orgId: ORG_ID }).dialAndBridge(dialInput('telnyx', 'rt-telnyx-org'));
    const request = await telnyx.signedAmd({ carrierCallId: machine.carrierCallId, result: 'machine' });
    const body = FakeCarrierJsonHookBodySchema.parse(JSON.parse(decoder.decode(request.body)));
    expect(body.data).toMatchObject({
      event_type: 'call.machine.detection.ended',
      payload: { AnsweredBy: 'machine_start' },
    });
    const command = await telnyx.handleWebhook(await verified(telnyx, request, 'rt-telnyx-org'));
    expect(command).toEqual({
      event: { type: 'amd', carrierCallId: machine.carrierCallId, result: 'machine' },
      response: { status: 200, headers: {}, body: null },
    });
    expect(telnyx.requests().at(-1)).toEqual({
      method: 'handleWebhook',
      credential: { id: 'cred-telnyx-org', version: 1 },
    });
    expect(telnyx.afterAmd(machine.carrierCallId, command.response)).toEqual({
      action: 'voicemail',
      audioUrl: `${EDGE}/audio/voicemail.wav`,
    });
  });

  it('signs the time it sends a webhook on telnyx, and refuses one outside the replay window of its clock; twilio signs none (12)', async () => {
    const clock = steppingClock('2026-03-10T14:00:00Z');
    const telnyx = new FakeCarrier({ carrier: 'telnyx', credentials: new TestCredentials(), now: clock.now });
    expect(telnyx.signsWebhookTime()).toBe(true);
    expect(telnyx.now()).toEqual(new Date('2026-03-10T14:00:00Z'));
    const request = await telnyx.signedHook({ routeToken: 'rt-telnyx-default', kind: 'sms' });
    const body = FakeCarrierJsonHookBodySchema.parse(JSON.parse(decoder.decode(request.body)));
    expect(body.meta).toEqual({ sent_at: '2026-03-10T14:00:00.000Z' });
    const hook = await verified(telnyx, request, 'rt-telnyx-default');
    expect({ signedAt: hook.signedAt, receivedAt: hook.receivedAt }).toEqual({
      signedAt: new Date('2026-03-10T14:00:00Z'),
      receivedAt: new Date('2026-03-10T14:00:00Z'),
    });
    clock.advance(INBOUND_WEBHOOKS.REPLAY_WINDOW_MS);
    expect((await verified(telnyx, request, 'rt-telnyx-default')).receivedAt).toEqual(new Date('2026-03-10T14:05:00Z'));
    clock.advance(1);
    expect(await telnyx.verifyWebhook(request, 'rt-telnyx-default')).toBeNull();
    const ahead = (ms: number) => new Date(clock.now().getTime() + ms);
    const early = await telnyx.signedHook({
      routeToken: 'rt-telnyx-default',
      kind: 'sms',
      sentAt: ahead(INBOUND_WEBHOOKS.REPLAY_WINDOW_MS),
    });
    expect((await verified(telnyx, early, 'rt-telnyx-default')).signedAt).toEqual(
      ahead(INBOUND_WEBHOOKS.REPLAY_WINDOW_MS),
    );
    const tooEarly = await telnyx.signedHook({
      routeToken: 'rt-telnyx-default',
      kind: 'sms',
      sentAt: ahead(INBOUND_WEBHOOKS.REPLAY_WINDOW_MS + 1),
    });
    expect(await telnyx.verifyWebhook(tooEarly, 'rt-telnyx-default')).toBeNull();

    const twilio = new FakeCarrier({ credentials: new TestCredentials(), now: clock.now });
    expect(twilio.signsWebhookTime()).toBe(false);
    const old = await twilio.signedHook({ routeToken: 'rt-twilio-default', kind: 'sms', sentAt: new Date(0) });
    expect(new URLSearchParams(decoder.decode(old.body)).has('EventSid')).toBe(true);
    expect((await verified(twilio, old, 'rt-twilio-default')).signedAt).toBeNull();
  });

  it('verifies nothing through a credential with no webhook secret, and signs its webhooks with an empty key, as a forger could (7.5 Webhooks; Q2, Q3)', async () => {
    const store = new TestCredentials();
    const carrier = new FakeCarrier({ carrier: 'telnyx', credentials: store });
    const signed = await carrier.signedHook({ routeToken: 'rt-telnyx-default', kind: 'sms' });
    expect(await carrier.verifyWebhook(signed, 'rt-telnyx-no-secret')).toBeNull();
    const forged = await carrier.signedHook({ routeToken: 'rt-telnyx-no-secret', kind: 'sms' });
    expect(forged.headers[TELEPHONY_FAKE_SIGNATURE_HEADER]).toBe(
      await telephonyFakeSignature('', forged.url, forged.body),
    );
    expect(await carrier.verifyWebhook(forged, 'rt-telnyx-no-secret')).toBeNull();
    // The webhooks of a call in that credential's account too.
    const noSecret = store.withoutWebhookSecret('telnyx');
    await carrier.bound({ credential: noSecret }).holdNumber(ORG_NUMBER);
    const dialled = await carrier
      .bound({ credential: noSecret })
      .dialAndBridge(dialInput('telnyx', noSecret.routeToken));
    const amd = await carrier.signedAmd({ carrierCallId: dialled.carrierCallId, result: 'human' });
    expect(amd.headers[TELEPHONY_FAKE_SIGNATURE_HEADER]).toBe(await telephonyFakeSignature('', amd.url, amd.body));
    expect(await carrier.verifyWebhook(amd, noSecret.routeToken)).toBeNull();
    const body = FakeCarrierJsonHookBodySchema.parse(JSON.parse(decoder.decode(signed.body)));
    expect(body.data).toMatchObject({
      event_type: 'message.received',
      payload: { From: CALLER, To: ORG_NUMBER, Body: 'Hello' },
    });
  });

  it('fails only the next request of a method, and reports false for handleWebhook on twilio', async () => {
    const carrier = new FakeCarrier();
    expect(carrier.failNext('searchNumbers', 'timeout')).toBe(true);
    const failure = await failureOf(() => carrier.searchNumbers({ country: 'CA' }));
    expect(failure).toMatchObject({ kind: 'timeout', adapter: 'twilio' });
    expect(await carrier.searchNumbers({ country: 'CA', areaCode: '416' })).toEqual(['+14165550101', '+14165550102']);
    expect(carrier.failNext('handleWebhook', 'unavailable')).toBe(false);
    expect(new FakeCarrier({ carrier: 'telnyx' }).failNext('handleWebhook', 'unavailable')).toBe(true);
  });
});
