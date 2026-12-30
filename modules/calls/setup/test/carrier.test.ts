// Carrier webhooks (10.1 `sms`, `call-status`, `amd`; briefs QUESTIONS.md Q18): an Out-B leg's
// statuses go to the dialer, the AMD reply comes back from the adapter, and texts (statuses and texts
// received) go to the sms module, which applies them in the organization their number names.

import type { WebhookResponse } from '@devresponse/voice-contracts';
import type { FakeCarrier } from '@devresponse/voice-contracts/fakes';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { legProgressOf } from '../src/carrier.ts';
import {
  AGENT_A,
  asCalls,
  CALLER,
  clearCalls,
  EDGE,
  ensureTask,
  NUMBER_A,
  NUMBER_B,
  newSetup,
  ORG_A,
  ORG_B,
  type Setup,
  seedOrgs,
} from './harness.ts';

const database = useTestDatabase();
const CALL = 'call_carrier_1';
const HOOKS = `${EDGE}/hooks/twilio/rt_env_twilio`;

beforeAll(async () => {
  await seedOrgs(database);
});

let setup: Setup;

beforeEach(async () => {
  await clearCalls(database);
  await ensureTask(database, ORG_A, 'task_carrier_1');
  await asCalls(database.db, ORG_A, async (db) => {
    await db
      .insertInto('calls.calls')
      .values({
        id: CALL,
        org_id: ORG_A,
        agent_id: AGENT_A,
        direction: 'outbound',
        from_number: NUMBER_A,
        to_number: CALLER,
        phone_number_id: `num_${ORG_A}`,
        engine: 'gpt-live',
        route: 'B-tw-oa',
        credential_id: 'env:openai',
        credential_version: 1,
        task_id: 'task_carrier_1',
        status: 'ringing',
      })
      .execute();
    await db
      .insertInto('calls.legs')
      .values({
        id: 'leg_carrier_1',
        org_id: ORG_A,
        call_id: CALL,
        seq: 1,
        route: 'B-tw-oa',
        credential_id: 'env:twilio',
        credential_version: 1,
      })
      .execute();
  });
  setup = newSetup(database);
  await setup.carrier.holdNumber(NUMBER_A, `${HOOKS}/sms`);
  await setup.carrier.holdNumber(NUMBER_B, `${HOOKS}/sms`);
});

/** Dials the callee for the call, as the dialer does, with the call's ID on the status URL. */
async function dial(carrier: FakeCarrier = setup.carrier, callId = CALL): Promise<string> {
  const { carrierCallId } = await carrier.dialAndBridge({
    to: CALLER,
    from: NUMBER_A,
    sipUri: 'sip:engine.example.test',
    headers: { 'X-DR-Task': 'task_carrier_1' },
    amd: true,
    statusUrl: `${HOOKS}/call-status?call=${callId}`,
    amdUrl: `${HOOKS}/amd`,
    voicemailAudioUrl: 'https://media.example.test/voicemail.mp3',
  });
  return carrierCallId;
}

async function responseOf(response: Response): Promise<WebhookResponse> {
  const body = await response.text();
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: body.length === 0 ? null : body,
  };
}

async function countersOf(orgId: string) {
  return withOrg(database.db, orgId, (tx) => setup.limits.counters(tx));
}

function logged(): string {
  return JSON.stringify(setup.lines);
}

describe('carrier webhooks: signatures and routes', () => {
  it('answers 404 for a route token no credential has', async () => {
    const request = await setup.carrier.signedCallStatus({ carrierCallId: await dial(), status: 'ringing' });
    const response = await setup.send({ ...request, url: request.url.replace('rt_env_twilio', 'rt_nobody') });
    expect(response.status).toBe(404);
    expect(setup.dialer.reportsOf(ORG_A)).toEqual([]);
  });

  it("answers 401 when the signature doesn't match", async () => {
    const request = await setup.carrier.signedCallStatus({ carrierCallId: await dial(), status: 'ringing' });
    const body = new TextEncoder().encode(new TextDecoder().decode(request.body).replace('ringing', 'in-progress'));
    const response = await setup.send({ ...request, body });
    expect(response.status).toBe(401);
    expect(setup.dialer.reportsOf(ORG_A)).toEqual([]);
  });

  it('answers 404 on a carrier with no adapter yet', async () => {
    const request = await setup.carrier.signedCallStatus({ carrierCallId: await dial(), status: 'ringing' });
    const response = await setup.send({
      ...request,
      url: request.url
        .replace('/hooks/twilio/', '/hooks/telnyx/')
        .replace('rt_env_twilio', 'rt_env_telnyx')
        .replace('/call-status', '/call-control'),
    });
    expect(response.status).toBe(404);
  });
});

describe('carrier webhooks: Out-B leg statuses', () => {
  it("reports each status to the dialer in the call's organization", async () => {
    const carrierCallId = await dial();
    setup.dialer.addLeg(ORG_A, CALL, { carrierCallId });
    for (const status of ['queued', 'ringing', 'busy'] as const) {
      const request = await setup.carrier.signedCallStatus({ carrierCallId, status, sipCode: 486 });
      expect((await setup.send(request)).status).toBe(200);
    }
    const reports = setup.dialer.reportsOf(ORG_A);
    expect(reports.map((report) => report.progress)).toEqual([
      { kind: 'ringing' },
      { kind: 'failed', phase: 'ringing', sipCode: 486, failure: null },
    ]);
    expect(reports[0]).toMatchObject({ callId: CALL, leg: { carrierCallId } });
    expect(setup.dialer.progressOf(ORG_A, CALL, { carrierCallId })).toMatchObject({ kind: 'failed' });
    expect(setup.dialer.reportsOf(ORG_B)).toEqual([]);
  });

  it('passes a repeated status on with its event ID, which the dialer counts once', async () => {
    const carrierCallId = await dial();
    setup.dialer.addLeg(ORG_A, CALL, { carrierCallId });
    const request = await setup.carrier.signedCallStatus({ carrierCallId, status: 'ringing' });
    await setup.send(request);
    await setup.send(request);
    const reports = setup.dialer.reportsOf(ORG_A);
    expect(reports).toHaveLength(2);
    expect(reports[0]?.eventId).toBe(reports[1]?.eventId);
  });

  it('drops a status with no call, or naming a call that is not outbound or unknown', async () => {
    const plain = await setup.carrier.dialAndBridge({
      to: CALLER,
      from: NUMBER_A,
      sipUri: 'sip:engine.example.test',
      headers: {},
      amd: true,
      statusUrl: `${HOOKS}/call-status`,
      amdUrl: `${HOOKS}/amd`,
      voicemailAudioUrl: 'https://media.example.test/voicemail.mp3',
    });
    for (const carrierCallId of [plain.carrierCallId, await dial(setup.carrier, 'call_unknown')]) {
      const request = await setup.carrier.signedCallStatus({ carrierCallId, status: 'ringing' });
      expect((await setup.send(request)).status).toBe(200);
    }
    expect(setup.dialer.reportsOf(ORG_A)).toEqual([]);
  });

  it("drops a status signed by an account the call's legs weren't placed with (contracts Q174)", async () => {
    const own = setup.credentials.save({
      orgId: ORG_B,
      vendor: 'twilio',
      accountSid: ['AC', 'b'.repeat(8)].join(''),
      apiKeySid: ['SK', 'b'.repeat(8)].join(''),
      apiKeySecret: ['s', 'b'].join('-'),
      authToken: ['t', 'b'].join('-'),
    });
    const theirs = setup.carrier.bound({ credential: own });
    await theirs.holdNumber(NUMBER_A);
    const carrierCallId = await theirs.dialAndBridge({
      to: CALLER,
      from: NUMBER_A,
      sipUri: 'sip:engine.example.test',
      headers: {},
      amd: true,
      statusUrl: `${EDGE}/hooks/twilio/${own.routeToken}/call-status?call=${CALL}`,
      amdUrl: `${EDGE}/hooks/twilio/${own.routeToken}/amd`,
      voicemailAudioUrl: 'https://media.example.test/voicemail.mp3',
    });
    const request = await theirs.signedCallStatus({ carrierCallId: carrierCallId.carrierCallId, status: 'answered' });
    expect((await setup.send(request)).status).toBe(200);
    expect(setup.dialer.reportsOf(ORG_A)).toEqual([]);
    expect(setup.dialer.reportsOf(ORG_B)).toEqual([]);
    expect(setup.lines.some((line) => line.msg === 'call_setup.status_not_ours')).toBe(true);
  });

  it('drops a status while the dialer is not wired', async () => {
    setup = newSetup(database, { omit: ['dialer'] });
    await setup.carrier.holdNumber(NUMBER_A);
    const request = await setup.carrier.signedCallStatus({ carrierCallId: await dial(), status: 'ringing' });
    expect((await setup.send(request)).status).toBe(200);
    expect(setup.lines.some((line) => line.msg === 'call_setup.dialer_not_wired')).toBe(true);
  });

  it('maps every carrier status to the leg progress it reports', () => {
    const of = (status: Parameters<typeof legProgressOf>[0]['status']) =>
      legProgressOf({ type: 'call.status', carrierCallId: 'c', status, durationSeconds: null, sipCode: null });
    expect(of('queued')).toBeNull();
    expect(of('canceled')).toBeNull();
    expect(of('ringing')).toEqual({ kind: 'ringing' });
    expect(of('answered')).toEqual({ kind: 'answered' });
    expect(of('completed')).toEqual({ kind: 'answered' });
    expect(of('no_answer')).toEqual({ kind: 'failed', phase: 'ringing', sipCode: null, failure: null });
    expect(of('failed')).toEqual({ kind: 'failed', phase: 'pre_ring', sipCode: null, failure: null });
  });
});

describe('carrier webhooks: answering machine detection', () => {
  it("answers with the adapter's reply: a human is bridged, a machine gets the voicemail", async () => {
    const human = await dial();
    const bridged = await setup.send(await setup.carrier.signedAmd({ carrierCallId: human, result: 'human' }));
    expect(bridged.status).toBe(200);
    expect(setup.carrier.afterAmd(human, await responseOf(bridged))).toEqual({
      action: 'bridge',
      sipUri: 'sip:engine.example.test',
      headers: { 'X-DR-Task': 'task_carrier_1' },
    });
    const machine = await dial();
    const voicemail = await setup.send(await setup.carrier.signedAmd({ carrierCallId: machine, result: 'machine' }));
    expect(setup.carrier.afterAmd(machine, await responseOf(voicemail))).toEqual({
      action: 'voicemail',
      audioUrl: 'https://media.example.test/voicemail.mp3',
    });
  });
});

describe('carrier webhooks: texts, passed to the sms module', () => {
  it("passes a text's status on, with the verified webhook, once its signature is checked", async () => {
    const sent = await setup.carrier.sendText({
      from: NUMBER_A,
      to: CALLER,
      body: 'Your appointment is confirmed.',
      statusUrl: `${HOOKS}/sms?number=${encodeURIComponent(NUMBER_A)}`,
    });
    const request = await setup.carrier.signedTextStatus({ messageId: sent.id, status: 'delivered' });
    expect((await setup.send(request)).status).toBe(200);
    const passed = setup.sms.events();
    expect(passed).toHaveLength(1);
    expect(passed[0]?.carrier).toBe('twilio');
    expect(passed[0]?.event).toEqual({ type: 'sms.status', messageId: sent.id, status: 'delivered', segments: 1 });
    expect(passed[0]?.hook.credential.id).toBe('env:twilio');
    expect(passed[0]?.hook.query).toEqual({ number: NUMBER_A });
    // Call setup counts nothing itself: the sms module does (modules/sms/service).
    expect((await countersOf(ORG_A)).textSegments).toBe(0);
  });

  it('passes a text received on, and keeps nothing itself', async () => {
    const request = await setup.carrier.signedIncomingText({ to: NUMBER_B, from: CALLER, body: ' stop ' });
    expect((await setup.send(request)).status).toBe(200);
    const passed = setup.sms.events();
    expect(passed).toHaveLength(1);
    expect(passed[0]?.event).toMatchObject({ type: 'sms.received', from: CALLER, to: NUMBER_B, body: ' stop ' });
    expect(setup.consent.recordsOf(ORG_B)).toEqual([]);
    expect(logged()).not.toContain(CALLER);
  });

  it("passes nothing on when the signature doesn't match", async () => {
    const request = await setup.carrier.signedIncomingText({ to: NUMBER_A, from: CALLER, body: 'Can I come at 3?' });
    const body = new TextEncoder().encode(new TextDecoder().decode(request.body).replace('come', 'go'));
    expect((await setup.send({ ...request, body })).status).toBe(401);
    expect(setup.sms.events()).toEqual([]);
  });

  it('drops the event with an error line while the sms module is not wired', async () => {
    setup = newSetup(database, { omit: ['sms'] });
    await setup.carrier.holdNumber(NUMBER_A, `${HOOKS}/sms`);
    const request = await setup.carrier.signedIncomingText({ to: NUMBER_A, from: CALLER, body: 'STOP' });
    expect((await setup.send(request)).status).toBe(200);
    expect(setup.lines.some((line) => line.msg === 'call_setup.sms_not_wired')).toBe(true);
    expect(logged()).not.toContain(CALLER);
  });
});

describe("carrier webhooks: a code call's key and status", () => {
  const CODE = 'cdm_carrier_1';

  async function codeCall(): Promise<string> {
    const { carrierCallId } = await setup.carrier.placeCodeCall({
      from: NUMBER_A,
      to: CALLER,
      prompt: [{ text: 'Press 1 to hear the code.', language: 'en' }],
      keyUrl: `${HOOKS}/code-key?code=${CODE}`,
      statusUrl: `${HOOKS}/call-status?code=${CODE}`,
    });
    return carrierCallId;
  }

  it('answers a key with what the code messages say next', async () => {
    const carrierCallId = await codeCall();
    const said = { lines: [{ text: 'The code is 1, 2, 3, 4.', language: 'en' as const }], keyUrl: null };
    setup.codes.answer = setup.carrier.codeCallReply(said);
    const response = await setup.send(await setup.carrier.signedCodeKey({ carrierCallId, key: '1' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ lines: said.lines, key_url: null });
    expect(setup.codes.events).toEqual([
      { carrier: 'twilio', code: CODE, event: { type: 'code.key', carrierCallId, key: '1' } },
    ]);
  });

  it('passes on its status, and nothing of it to the dialer', async () => {
    const carrierCallId = await codeCall();
    const response = await setup.send(await setup.carrier.signedCallStatus({ carrierCallId, status: 'completed' }));
    expect(response.status).toBe(200);
    expect(setup.codes.events).toMatchObject([
      { carrier: 'twilio', code: CODE, event: { type: 'call.status', carrierCallId, status: 'completed' } },
    ]);
    expect(setup.dialer.reportsOf(ORG_A)).toEqual([]);
  });

  it('refuses a key whose signature does not match', async () => {
    const request = await setup.carrier.signedCodeKey({ carrierCallId: await codeCall(), key: '9' });
    const response = await setup.send({ ...request, url: request.url.replace(CODE, 'cdm_other') });
    expect(response.status).toBe(401);
    expect(setup.codes.events).toEqual([]);
  });

  it('drops it with a log line when the code messages are not wired', async () => {
    setup = newSetup(database, { omit: ['codeMessages'] });
    await setup.carrier.holdNumber(NUMBER_A, `${HOOKS}/sms`);
    const request = await setup.carrier.signedCodeKey({ carrierCallId: await codeCall(), key: '1' });
    expect((await setup.send(request)).status).toBe(200);
    expect(logged()).toContain('call_setup.code_messages_not_wired');
  });
});
