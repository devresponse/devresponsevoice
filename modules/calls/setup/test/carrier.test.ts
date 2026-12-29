// Carrier webhooks (10.1 `sms`, `call-status`, `amd`; briefs QUESTIONS.md Q18): an Out-B leg's
// statuses go to the dialer, the AMD reply comes back from the adapter, a text's segments go to the
// limits and an opt-out goes to consent, each in the organization the event's call or number names.

import type { WebhookResponse } from '@devresponse/voice-contracts';
import type { FakeCarrier } from '@devresponse/voice-contracts/fakes';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { isOptOut, legProgressOf } from '../src/carrier.ts';
import {
  AGENT_A,
  asCalls,
  asCore,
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

describe('carrier webhooks: text statuses', () => {
  it('counts the settled segments in the organization of the number that sent the text', async () => {
    const sent = await setup.carrier.sendText({
      from: NUMBER_A,
      to: CALLER,
      body: 'Your appointment is confirmed.',
      statusUrl: `${HOOKS}/sms?number=${encodeURIComponent(NUMBER_A)}`,
    });
    const request = await setup.carrier.signedTextStatus({ messageId: sent.id, status: 'delivered' });
    expect((await setup.send(request)).status).toBe(200);
    expect((await countersOf(ORG_A)).textSegments).toBe(1);
    expect((await countersOf(ORG_B)).textSegments).toBe(0);
  });

  it('counts nothing for a status with no number, or a number no organization holds', async () => {
    for (const statusUrl of [`${HOOKS}/sms`, `${HOOKS}/sms?number=${encodeURIComponent('+15145550199')}`]) {
      const sent = await setup.carrier.sendText({ from: NUMBER_A, to: CALLER, body: 'Hello', statusUrl });
      const request = await setup.carrier.signedTextStatus({ messageId: sent.id, status: 'delivered' });
      expect((await setup.send(request)).status).toBe(200);
    }
    expect((await countersOf(ORG_A)).textSegments).toBe(0);
    expect(setup.lines.filter((line) => line.msg === 'call_setup.text_status_not_ours')).toHaveLength(2);
  });

  it("counts nothing when the status's account doesn't hold the number", async () => {
    await asCore(database.db, ORG_A, (db) =>
      db
        .updateTable('core.phone_numbers')
        .set({ credential_id: 'cred_elsewhere' })
        .where('e164', '=', NUMBER_A)
        .execute(),
    );
    try {
      const sent = await setup.carrier.sendText({
        from: NUMBER_A,
        to: CALLER,
        body: 'Hello',
        statusUrl: `${HOOKS}/sms?number=${encodeURIComponent(NUMBER_A)}`,
      });
      await setup.send(await setup.carrier.signedTextStatus({ messageId: sent.id, status: 'delivered' }));
      expect((await countersOf(ORG_A)).textSegments).toBe(0);
    } finally {
      await asCore(database.db, ORG_A, (db) =>
        db
          .updateTable('core.phone_numbers')
          .set({ credential_id: 'env:twilio' })
          .where('e164', '=', NUMBER_A)
          .execute(),
      );
    }
  });
});

describe('carrier webhooks: texts received', () => {
  it('withdraws consent to texts on an opt-out word, in the organization of the number it was sent to', async () => {
    const request = await setup.carrier.signedIncomingText({ to: NUMBER_B, from: CALLER, body: ' stop ' });
    expect((await setup.send(request)).status).toBe(200);
    const records = setup.consent.recordsOf(ORG_B);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      phone: CALLER,
      channel: 'sms',
      purpose: 'any',
      status: 'withdrawn',
      source: { kind: 'message' },
      wording: 'stop',
    });
    expect(setup.consent.recordsOf(ORG_A)).toEqual([]);
    expect(logged()).not.toContain(CALLER);
  });

  it('drops any other text, logged without its body or number', async () => {
    const request = await setup.carrier.signedIncomingText({ to: NUMBER_A, from: CALLER, body: 'Can I come at 3?' });
    expect((await setup.send(request)).status).toBe(200);
    expect(setup.consent.recordsOf(ORG_A)).toEqual([]);
    expect(logged()).not.toContain('come at');
    expect(logged()).not.toContain(CALLER);
  });

  it('keeps nothing and logs an error while consent is not wired', async () => {
    setup = newSetup(database, { omit: ['consent'] });
    await setup.carrier.holdNumber(NUMBER_A, `${HOOKS}/sms`);
    const request = await setup.carrier.signedIncomingText({ to: NUMBER_A, from: CALLER, body: 'STOP' });
    expect((await setup.send(request)).status).toBe(200);
    expect(setup.lines.some((line) => line.msg === 'call_setup.consent_not_wired')).toBe(true);
  });

  it('knows the opt-out words in English and French, in any case', () => {
    for (const word of ['STOP', 'stop', ' Unsubscribe ', 'arrêt', 'ARRET', 'quit']) expect(isOptOut(word)).toBe(true);
    for (const text of ['stop calling me', 'STOP!', 'hello', '']) expect(isOptOut(text)).toBe(false);
  });
});
