import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { FixtureWriter, readFixture, TRAFFIC_FILE } from '../src/fixture.ts';
import type { Fetch } from '../src/http.ts';
import { Redactor } from '../src/redact.ts';
import {
  encodeParams,
  escapeXml,
  sipUriWithHeaders,
  TWILIO_API,
  TWILIO_TRUNKING,
  TWILIO_WEBHOOKS,
  TwilioApi,
} from '../src/twilio.ts';

const ACCOUNT = `AC${'9f'.repeat(16)}`;
const KEY_SID = `SK${'8e'.repeat(16)}`;
const KEY_SECRET = 'twilio-test-key-secret-000001';
const CALL = `CA${'7d'.repeat(16)}`;

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function setup(answer: () => Response = () => Response.json({ sid: CALL, status: 'queued' }, { status: 201 })) {
  const dir = mkdtempSync(join(tmpdir(), 'phase0-twilio-'));
  const redactor = new Redactor({ secrets: { TWILIO_API_KEY_SECRET: KEY_SECRET } });
  const writer = new FixtureWriter(dir, redactor);
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    seen.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return answer();
  }) as Fetch;
  const file = join(dir, TRAFFIC_FILE);
  return { api: new TwilioApi(writer, ACCOUNT, KEY_SID, KEY_SECRET, fetchImpl), seen, file };
}

describe('encodeParams', () => {
  it('repeats the name once per value of an array, in order', () => {
    const encoded = encodeParams({
      To: '+14155550100',
      StatusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      Timeout: 20,
    });
    expect(encoded).toBe(
      'To=%2B14155550100&StatusCallbackEvent=initiated&StatusCallbackEvent=ringing&StatusCallbackEvent=answered&StatusCallbackEvent=completed&Timeout=20',
    );
  });

  it('skips undefined, keeps false, zero and empty strings, and sends nothing for an empty array', () => {
    expect(encodeParams({ A: undefined, B: false, C: 0, D: '', E: [], F: true })).toBe('B=false&C=0&D=&F=true');
    expect(encodeParams({})).toBe('');
  });

  it('encodes what a URL or TwiML value contains so that it decodes to the same text', () => {
    const twiml =
      '<Response><Dial callerId="+14155550100"><Sip>sip:a@b.example;transport=tls?X-DR-Task=t&amp;x=1</Sip></Dial></Response>';
    const url = 'https://phase0.example/hooks/twilio/amd?task=1&n=a b';
    const decoded = new URLSearchParams(
      encodeParams({ Twiml: twiml, Url: url, 'StartTime>': '2026-12-08', Name: 'é ✓ 100%' }),
    );
    expect(decoded.get('Twiml')).toBe(twiml);
    expect(decoded.get('Url')).toBe(url);
    expect(decoded.get('StartTime>')).toBe('2026-12-08');
    expect(decoded.get('Name')).toBe('é ✓ 100%');
  });
});

describe('escapeXml', () => {
  it('escapes the apostrophe, which would end a single-quoted attribute', () => {
    expect(escapeXml("it's <Say voice='x'>")).toBe('it&apos;s &lt;Say voice=&apos;x&apos;&gt;');
  });

  it('escapes what would end text or a double-quoted attribute, ampersands first', () => {
    expect(escapeXml('a & b < c > d "e"')).toBe('a &amp; b &lt; c &gt; d &quot;e&quot;');
    expect(escapeXml('&amp; &lt;')).toBe('&amp;amp; &amp;lt;');
    expect(escapeXml('sip:a@b.example?X-A=1&X-B=2')).toBe('sip:a@b.example?X-A=1&amp;X-B=2');
    expect(escapeXml('')).toBe('');
    expect(escapeXml('plain +14155550100')).toBe('plain +14155550100');
  });
});

describe('sipUriWithHeaders', () => {
  it('appends the headers as a query, encoded', () => {
    expect(
      sipUriWithHeaders('sip:proj_x@sip.example.com;transport=tls', { 'X-DR-Task': 'task 1&2=é', 'X-Other': 'b' }),
    ).toBe('sip:proj_x@sip.example.com;transport=tls?X-DR-Task=task%201%262%3D%C3%A9&X-Other=b');
  });

  it('returns the URI unchanged when there are no headers', () => {
    expect(sipUriWithHeaders('sip:a@b.example;transport=tls', {})).toBe('sip:a@b.example;transport=tls');
  });
});

describe('TwilioApi', () => {
  it('uses the documented hosts', () => {
    expect(TWILIO_API).toBe('https://api.twilio.com/2010-04-01');
    expect(TWILIO_TRUNKING).toBe('https://trunking.twilio.com/v1');
    expect(TWILIO_WEBHOOKS).toBe('https://webhooks.twilio.com/v1/Webhooks');
    expect(setup().api.account).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}`);
  });

  it('authenticates with HTTP Basic from the API key, and never writes it', async () => {
    const t = setup();
    await t.api.createCall({
      To: '+14155550100',
      From: '+14155550101',
      Twiml: '<Response/>',
      StatusCallbackEvent: ['ringing', 'answered'],
    });
    const [call] = t.seen;
    expect(call?.method).toBe('POST');
    expect(call?.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Calls.json`);
    const basic = Buffer.from(`${KEY_SID}:${KEY_SECRET}`).toString('base64');
    expect(call?.headers.authorization).toBe(`Basic ${basic}`);
    expect(call?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(call?.body).toBe(
      'To=%2B14155550100&From=%2B14155550101&Twiml=%3CResponse%2F%3E&StatusCallbackEvent=ringing&StatusCallbackEvent=answered',
    );
    const raw = readFileSync(t.file, 'utf8');
    expect(raw).not.toContain(KEY_SECRET);
    expect(raw).not.toContain(basic);
    expect(raw).not.toContain(basic.slice(-24));
    expect(raw).not.toContain(ACCOUNT);
    expect(raw.toLowerCase()).not.toContain('authorization');
    const [record] = readFixture(t.file);
    expect(record?.kind === 'rest' && record.vendor).toBe('twilio');
  });

  it('places a call with one request, even when Twilio refuses it', async () => {
    const t = setup(() => Response.json({ code: 21215, message: 'Geo permission' }, { status: 400 }));
    const res = await t.api.createCall({
      To: '+14155550100',
      From: '+14155550101',
      Url: 'https://phase0.example/twiml/x',
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    expect(t.seen).toHaveLength(1);
  });

  it('ends a call by posting Status=completed to it', async () => {
    const t = setup();
    await t.api.endCall(CALL);
    expect(t.seen[0]).toMatchObject({
      method: 'POST',
      url: `${t.api.account}/Calls/${CALL}.json`,
      body: 'Status=completed',
    });
  });

  it('reads a call, and lists calls, numbers and caller IDs with the query encoded', async () => {
    const t = setup(() => Response.json({ calls: [] }));
    await t.api.call(CALL);
    await t.api.callsTo('+14155550100', new Date('2026-12-08T23:59:59Z'));
    await t.api.incomingNumber('+14155550100');
    await t.api.verifiedCallerIds('+14155550101');
    await t.api.verifiedCallerIds();
    expect(t.seen.map((s) => s.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'GET']);
    expect(t.seen.every((s) => s.body === undefined && s.headers['content-type'] === undefined)).toBe(true);
    expect(t.seen[0]?.url).toBe(`${t.api.account}/Calls/${CALL}.json`);
    const calls = new URL(t.seen[1]?.url ?? '');
    expect(calls.pathname).toBe(`/2010-04-01/Accounts/${ACCOUNT}/Calls.json`);
    expect(calls.searchParams.get('To')).toBe('+14155550100');
    expect(calls.searchParams.get('StartTime>')).toBe('2026-12-08');
    expect(t.seen[2]?.url).toBe(`${t.api.account}/IncomingPhoneNumbers.json?PhoneNumber=%2B14155550100`);
    expect(t.seen[3]?.url).toBe(`${t.api.account}/OutgoingCallerIds.json?PhoneNumber=%2B14155550101`);
    expect(t.seen[4]?.url).toBe(`${t.api.account}/OutgoingCallerIds.json`);
  });

  it('sends forms, JSON and deletes as asked', async () => {
    const t = setup(() => new Response(null, { status: 204 }));
    await t.api.post(`${TWILIO_TRUNKING}/Trunks`, { FriendlyName: 'p0', Secure: true });
    await t.api.postJson(`${TWILIO_WEBHOOKS}/SharedKeys`, { friendly_name: 'p0' });
    await t.api.delete(`${TWILIO_TRUNKING}/Trunks/TK1`);
    await t.api.get(`${TWILIO_TRUNKING}/Trunks`, { PageSize: 5 });
    await t.api.post(`${TWILIO_TRUNKING}/Trunks/TK1`);
    expect(t.seen[0]).toMatchObject({ method: 'POST', body: 'FriendlyName=p0&Secure=true' });
    expect(t.seen[1]).toMatchObject({ method: 'POST', body: '{"friendly_name":"p0"}' });
    expect(t.seen[1]?.headers['content-type']).toBe('application/json');
    expect(t.seen[2]).toMatchObject({ method: 'DELETE', url: `${TWILIO_TRUNKING}/Trunks/TK1` });
    expect(t.seen[2]?.body).toBeUndefined();
    expect(t.seen[3]?.url).toBe(`${TWILIO_TRUNKING}/Trunks?PageSize=5`);
    expect(t.seen[4]?.body).toBe('');
    expect(t.seen.every((s) => s.headers.authorization?.startsWith('Basic '))).toBe(true);
  });

  it('records a password sent in a form as redacted', async () => {
    const t = setup();
    await t.api.post(`${t.api.account}/SIP/CredentialLists/CL1/Credentials.json`, {
      Username: 'p0user',
      Password: 'Never-Registered-Passw0rd',
    });
    expect(t.seen[0]?.body).toBe('Username=p0user&Password=Never-Registered-Passw0rd');
    expect(readFileSync(t.file, 'utf8')).not.toContain('Never-Registered');
  });
});
