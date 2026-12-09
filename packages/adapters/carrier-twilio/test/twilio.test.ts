// The Twilio carrier against an HTTP-level fake of Twilio (test/fake-twilio.ts), with the contracts'
// FakeCredentialResolver standing in for W1-CRED's: carrierContract, and what the suite doesn't cover,
// trunk changes being idempotent at the request level first. Keys are made-up test values.

import {
  type Carrier,
  ORG_CREDENTIALS,
  OwnCarrierUnavailableError,
  Secret,
  type TrunkSpec,
  VendorError,
} from '@devresponse/voice-contracts';
import { carrierContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createTwilioCarrier, twilioSignature } from '../src/index.ts';
import { EDGE, ORG_ID, setup } from './driver.ts';
import type { FakeHttpRequest } from './fake-twilio.ts';

carrierContract('twilio (HTTP fake)', {
  // Trust Hub registration is not built in Wave 1 (QUESTIONS.md Q9): the carrier has no
  // registerOutboundNumber yet.
  skip: ['outbound-registration'],
  create: async () => {
    const { driver, bound } = await setup();
    return { subject: bound(), driver };
  },
});

const PRIMARY = 'sip:primary.example.test;transport=tls';
const FALLBACK = 'sip:fallback.example.test;transport=tls';
const SAFETY_NET = 'https://safety-net.example.test/inbound';

function spec(overrides: Partial<TrunkSpec> = {}): TrunkSpec {
  return {
    name: 'org-trunk',
    origination: [
      { uri: PRIMARY, priority: 10 },
      { uri: FALLBACK, priority: 20 },
    ],
    ...overrides,
  };
}

function termination(username: string, password: string): NonNullable<TrunkSpec['termination']> {
  return { credentialRef: 'org-termination', username, password: new Secret(password), geo: ['CA', 'US'] };
}

const writes = (requests: readonly FakeHttpRequest[]) => requests.filter((request) => request.method !== 'GET');

async function failure(run: () => Promise<unknown>): Promise<VendorError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof VendorError) return error;
    throw error;
  }
  throw new Error('expected a VendorError');
}

async function since<T>(
  vendor: { httpRequests: readonly FakeHttpRequest[] },
  work: () => Promise<T>,
): Promise<{ result: T; requests: FakeHttpRequest[] }> {
  const start = vendor.httpRequests.length;
  const result = await work();
  return { result, requests: vendor.httpRequests.slice(start) };
}

describe('twilio trunks', () => {
  it('writes nothing at Twilio when the same spec, or a name alone, is ensured again (trunk changes are idempotent)', async () => {
    const { vendor, bound } = await setup();
    const carrier = bound();
    const full = spec({
      termination: termination('org-sip-user', 'Org-sip-Pass-0001'),
      disasterRecoveryUrl: SAFETY_NET,
    });
    const first = await carrier.ensureTrunk(full);
    for (const again of [full, { name: 'org-trunk' }, spec(), { name: 'org-trunk', disasterRecoveryUrl: SAFETY_NET }]) {
      const { result, requests } = await since(vendor, () => carrier.ensureTrunk(again));
      expect(result).toEqual(first);
      expect(writes(requests)).toEqual([]);
    }
  });

  it('a failover writes only the origination changes, and keeps termination and the safety net (7.3)', async () => {
    const { vendor, bound } = await setup();
    const carrier = bound();
    await carrier.ensureTrunk(
      spec({ termination: termination('org-sip-user', 'Org-sip-Pass-0001'), disasterRecoveryUrl: SAFETY_NET }),
    );
    const { requests } = await since(vendor, () =>
      carrier.ensureTrunk({
        name: 'org-trunk',
        origination: [
          { uri: PRIMARY, priority: 20 },
          { uri: FALLBACK, priority: 10 },
        ],
      }),
    );
    const written = writes(requests);
    expect(written.length).toBe(2);
    for (const request of written) expect(request.path).toMatch(/\/OriginationUrls\/OU\w+$/);
  });

  it('a rotation writes the new password and the list name, on the same credential, and nothing else (7.3; 12)', async () => {
    const { vendor, bound } = await setup();
    const carrier = bound();
    const ref = await carrier.ensureTrunk(spec({ termination: termination('org-sip-user', 'Org-sip-Pass-0001') }));
    const { requests } = await since(vendor, () =>
      carrier.ensureTrunk({ name: 'org-trunk', termination: termination('org-sip-user', 'Org-sip-Pass-0002') }),
    );
    const paths = writes(requests).map((request) => request.path);
    expect(paths.length).toBe(2);
    expect(paths[0]).toMatch(/\/SIP\/CredentialLists\/CL\w+\/Credentials\/CR\w+\.json$/);
    expect(paths[1]).toMatch(/\/SIP\/CredentialLists\/CL\w+\.json$/);
    expect(vendor.trunk(ref.carrierTrunkId)?.credentialLists.length).toBe(1);
  });

  it('a new username replaces the old one in the list, which is never empty', async () => {
    const { vendor, bound } = await setup();
    const carrier = bound();
    const ref = await carrier.ensureTrunk(spec({ termination: termination('org-sip-user', 'Org-sip-Pass-0001') }));
    await carrier.ensureTrunk({ name: 'org-trunk', termination: termination('org-sip-user-2', 'Org-sip-Pass-0002') });
    const trunk = vendor.trunk(ref.carrierTrunkId);
    const list = vendor.credentialList(trunk?.accountSid ?? '', trunk?.credentialLists[0] ?? '');
    expect([...(list?.credentials.values() ?? [])].map((item) => item.username)).toEqual(['org-sip-user-2']);
  });

  it('sets the termination domain from the trunk SID, enables CA and US dialing, and reports sips:<domain>:5061', async () => {
    const { vendor, bound } = await setup();
    const ref = await bound().ensureTrunk(spec({ termination: termination('org-sip-user', 'Org-sip-Pass-0001') }));
    const trunk = vendor.trunk(ref.carrierTrunkId);
    expect(trunk?.domainName).toBe(`${ref.carrierTrunkId.toLowerCase()}.pstn.twilio.com`);
    expect(ref.terminationUri).toBe(`sips:${trunk?.domainName}:5061`);
    expect(vendor.dialingCountries(trunk?.accountSid ?? '')).toEqual(['CA', 'US']);
  });

  it(`refuses a new trunk past Twilio's ${ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT} an account, and still patches an existing one`, async () => {
    const { bound } = await setup();
    const carrier = bound();
    for (let i = 0; i < ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT; i++)
      await carrier.ensureTrunk(spec({ name: `trunk-${i}` }));
    const refused = await failure(() => carrier.ensureTrunk(spec({ name: 'one-too-many' })));
    expect(refused.kind).toBe('invalid_request');
    await carrier.ensureTrunk({ name: 'trunk-0', disasterRecoveryUrl: SAFETY_NET });
  });

  it('refuses a bad spec before any request', async () => {
    const { vendor, bound } = await setup();
    const carrier = bound();
    const bad: TrunkSpec[] = [
      spec({ name: ' ' }),
      spec({ origination: [{ uri: 'https://engine.example.test', priority: 1 }] }),
      spec({ origination: [{ uri: PRIMARY, priority: 1.5 }] }),
      spec({ disasterRecoveryUrl: 'not a url' }),
      spec({ termination: { ...termination('u', 'p'), credentialRef: 'has space' } }),
      spec({ termination: { ...termination('u', 'p'), geo: [] } }),
    ];
    for (const candidate of bad)
      expect((await failure(() => carrier.ensureTrunk(candidate))).kind).toBe('invalid_request');
    expect(vendor.httpRequests).toEqual([]);
  });
});

describe('twilio credentials and failures', () => {
  it("lets OwnCarrierUnavailableError pass when the organization's own account can't be used (Q202)", async () => {
    const { resolver, bound, org } = await setup();
    resolver.setStatus(org().id as never, 'invalid');
    const carrier = bound({ orgId: ORG_ID });
    let thrown: unknown;
    try {
      await carrier.searchNumbers({ country: 'CA' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OwnCarrierUnavailableError);
  });

  it('times out a request whose fetch never answers and ignores the abort signal', async () => {
    const { resolver, defaultCredential } = await setup();
    const carrier = createTwilioCarrier({ credentials: resolver, fetch: () => new Promise(() => {}), timeoutMs: 50 });
    expect((await failure(() => carrier.check(defaultCredential))).kind).toBe('timeout');
  });

  it('reads a suspended account as quota and a closed one as auth in check (7.5 Validation; Q194)', async () => {
    const { vendor, bound, defaultCredential } = await setup();
    const carrier: Carrier = bound();
    vendor.setAccountStatus(defaultCredential.accountSid, 'suspended');
    expect((await failure(() => carrier.check(defaultCredential))).kind).toBe('quota');
    vendor.setAccountStatus(defaultCredential.accountSid, 'closed');
    expect((await failure(() => carrier.check(defaultCredential))).kind).toBe('auth');
  });

  it('settles segments on a text status from the message, and keeps the status if that read fails (Q109; QUESTIONS.md Q7)', async () => {
    const { vendor, bound, driver, defaultCredential } = await setup();
    const carrier = bound();
    const trunk = await carrier.ensureTrunk(spec());
    vendor.seedNumbers([{ e164: '+15145550100', country: 'CA' }]);
    const sms = `${EDGE}/hooks/twilio/${defaultCredential.routeToken}/sms`;
    await carrier.buyNumber('+15145550100', trunk, sms);
    const sent = await carrier.sendText({
      from: '+15145550100',
      to: '+15145550142',
      body: 'ж'.repeat(80),
      statusUrl: sms,
    });
    expect(sent.segments).toBe(2);
    const request = await driver.signedTextStatus({ messageId: sent.id, status: 'sent' });
    const hook = await carrier.verifyWebhook(request, defaultCredential.routeToken);
    if (hook === null) throw new Error('expected a verified webhook');
    expect((await carrier.handleWebhook(hook)).event).toEqual({
      type: 'sms.status',
      messageId: sent.id,
      status: 'sent',
      segments: 2,
    });
    vendor.failNext('handleWebhook', 'unavailable');
    expect((await carrier.handleWebhook(hook)).event).toEqual({
      type: 'sms.status',
      messageId: sent.id,
      status: 'sent',
      segments: null,
    });
  });
});

describe('twilio webhooks', () => {
  it('checks the signature over the URL and the sorted form parameters, repeated names included', async () => {
    const { bound, defaultCredential } = await setup();
    const carrier = bound();
    const url = `${EDGE}/hooks/twilio/${defaultCredential.routeToken}/call-status?call=call_1`;
    const params: Array<[string, string]> = [
      ['CallStatus', 'ringing'],
      ['CallSid', `CA${'1'.repeat(32)}`],
      ['StatusCallbackEvent', 'ringing'],
      ['StatusCallbackEvent', 'answered'],
    ];
    const signature = await twilioSignature(defaultCredential.authToken.reveal(), url, params);
    const body = new TextEncoder().encode(new URLSearchParams(params).toString());
    const request = {
      method: 'POST',
      url,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature },
      body,
    };
    const hook = await carrier.verifyWebhook(request, defaultCredential.routeToken);
    expect(hook?.query).toEqual({ call: 'call_1' });
    expect(hook?.signedAt).toBeNull();
    // Another URL, as a proxy that rebuilt it from its Host would give, fails.
    expect(
      await carrier.verifyWebhook(
        { ...request, url: url.replace(EDGE, 'http://internal:8080') },
        defaultCredential.routeToken,
      ),
    ).toBeNull();
    // A JSON body isn't a Twilio form webhook.
    expect(
      await carrier.verifyWebhook(
        { ...request, headers: { ...request.headers, 'content-type': 'application/json' } },
        defaultCredential.routeToken,
      ),
    ).toBeNull();
  });

  it('bridges with only X- headers, and refuses others before dialling', async () => {
    const { vendor, bound, defaultCredential } = await setup();
    const carrier = bound();
    const trunk = await carrier.ensureTrunk(spec());
    vendor.seedNumbers([{ e164: '+15145550100', country: 'CA' }]);
    await carrier.buyNumber('+15145550100', trunk, `${EDGE}/hooks/twilio/${defaultCredential.routeToken}/sms`);
    const refused = await failure(() =>
      carrier.dialAndBridge({
        to: '+15145550142',
        from: '+15145550100',
        sipUri: 'sip:bridge@engine.example.test',
        headers: { Authorization: 'nope' },
        amd: true,
        statusUrl: `${EDGE}/hooks/twilio/${defaultCredential.routeToken}/call-status`,
        amdUrl: `${EDGE}/hooks/twilio/${defaultCredential.routeToken}/amd`,
        voicemailAudioUrl: `${EDGE}/audio/voicemail.wav`,
      }),
    );
    expect(refused.kind).toBe('invalid_request');
    expect(vendor.dials).toEqual([]);
  });
});

describe('twilio probe calls', () => {
  it('sends the script as inline TwiML, escaped, with the French voice, no status callback, and hangUp ends it (13.4; QUESTIONS.md Q14)', async () => {
    const { vendor, bound, defaultCredential } = await setup();
    const carrier = bound();
    const trunk = await carrier.ensureTrunk(spec());
    vendor.seedNumbers([{ e164: '+15145550100', country: 'CA' }]);
    await carrier.buyNumber('+15145550100', trunk, `${EDGE}/hooks/twilio/${defaultCredential.routeToken}/sms`);
    const place = carrier.placeProbeCall?.bind(carrier);
    if (place === undefined) throw new Error('expected placeProbeCall');
    const { carrierCallId } = await place({
      from: '+15145550100',
      to: '+15145550150',
      script: [
        { kind: 'say', text: "C'est l'été", language: 'fr' },
        { kind: 'say', text: 'Hello', language: 'en' },
      ],
      ringSeconds: 20,
      maxDurationSeconds: 60,
    });
    const call = vendor.call(carrierCallId)?.call;
    expect(call?.twiml).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say language="fr-CA" voice="Polly.Gabrielle-Neural">C&apos;est l&apos;été</Say><Say language="en-CA">Hello</Say><Hangup/></Response>',
    );
    expect({ url: call?.url, statusCallback: call?.statusCallback, amd: call?.machineDetection }).toEqual({
      url: null,
      statusCallback: null,
      amd: null,
    });
    await carrier.hangUp(carrierCallId);
    expect(vendor.call(carrierCallId)?.call.status).toBe('canceled');
  });
});
