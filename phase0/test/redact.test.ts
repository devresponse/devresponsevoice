// The redactor is the only thing between a real call and a committed fixture, so these tests look for
// leaks: every way a secret or a phone number can be spelled in what the vendors send.

import { describe, expect, it } from '@devresponse/voice-testing';
import { maskText, PLACEHOLDER_ORIGIN, REDACTED, Redactor } from '../src/redact.ts';

// Made-up values in the vendors' formats. None was ever issued.
const KEY = 'sk-test-Zx9+Qw/7 Lm=3&pT!v*(a)~b';
const TOKEN = 'f00dfacef00dfacef00dfacef00dface';
const PASSWORD = 'Tr0ub4dor&3-"horse"\\staple';
const ACCOUNT = `AC${'0123456789abcdef'.repeat(2)}`;
const CALL = `CA${'fedcba9876543210'.repeat(2)}`;
const KEY_SID = `SK${'00ff'.repeat(8)}`;
const ORIGIN = 'https://tunnel-7f3a.example.net';
const FICTIONAL = /^\+1415555 ?01[0-9]{2}$/;

function redactor(keepTranscripts = false): Redactor {
  return new Redactor({
    secrets: { OPENAI_API_KEY: KEY, TWILIO_AUTH_TOKEN: TOKEN, P0_TRUNK_PASSWORD: PASSWORD, SHORT: 'abc' },
    publicOrigin: ORIGIN,
    keepTranscripts,
  });
}

function expectNoSecret(text: string): void {
  for (const secret of [KEY, TOKEN, PASSWORD]) {
    expect(text).not.toContain(secret);
    expect(text).not.toContain(encodeURIComponent(secret));
    expect(text).not.toContain(new URLSearchParams({ v: secret }).toString().slice(2));
    expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
  }
}

describe('Redactor: secrets', () => {
  it('removes a secret from plain text, also inside a longer string', () => {
    const out = redactor().text(`key=${KEY}; token:${TOKEN}xyz and prefix${PASSWORD}suffix`);
    expectNoSecret(out);
    expect(out).toContain('<redacted:OPENAI_API_KEY>');
    expect(out).toContain('<redacted:TWILIO_AUTH_TOKEN>xyz');
    expect(out).toContain('prefix<redacted:P0_TRUNK_PASSWORD>suffix');
  });

  it('ignores secrets shorter than 6 characters, which would shred ordinary text', () => {
    expect(redactor().text('abc alphabet abcabc')).toBe('abc alphabet abcabc');
  });

  it('removes a secret that was percent-encoded, by any encoder', () => {
    const r = redactor();
    const spellings = [
      encodeURIComponent(KEY),
      new URLSearchParams({ v: KEY }).toString().slice(2),
      encodeURIComponent(KEY).replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
      // Every character encoded, as some proxies do.
      [...KEY].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''),
      // Only some characters encoded.
      KEY.replace(/ /g, '%20').replace(/\+/g, '%2b'),
    ];
    for (const spelling of spellings) {
      const out = r.text(`https://api.example.com/x?key=${spelling}&next=1`);
      expect(out).toBe('https://api.example.com/x?key=<redacted:OPENAI_API_KEY>&next=1');
    }
  });

  it('removes a secret that was JSON-escaped inside text that is not parsed as JSON', () => {
    const out = redactor().text(`log line {"password":${JSON.stringify(PASSWORD)}} trailing`);
    expectNoSecret(out);
    expect(out).not.toContain('horse');
  });

  it('removes a secret hidden in base64, at each of the three alignments', () => {
    const r = redactor();
    for (const user of ['', 'u', 'us', 'user', `${KEY_SID}`]) {
      const basic = Buffer.from(`${user}:${TOKEN}`).toString('base64');
      const out = r.text(`blob=${basic};`);
      expect(out).not.toContain(basic);
      // What is left must not decode to anything holding the secret.
      expect(Buffer.from(out, 'base64').toString('latin1')).not.toContain(TOKEN.slice(0, 12));
      expect(out).toContain('<redacted:TWILIO_AUTH_TOKEN>');
    }
  });

  it('removes Basic and Bearer credentials wherever they are quoted, known secret or not', () => {
    const r = redactor();
    const unknown = Buffer.from('someone:a-password-the-redactor-was-never-told').toString('base64');
    const body = JSON.stringify({
      note: `sent Authorization: Basic ${unknown}`,
      nested: { headers: { Authorization: `Basic ${unknown}` }, list: [`Bearer ${'t0k3n'.repeat(8)}`] },
    });
    const out = r.body(body, 'application/json');
    expect(out).not.toContain(unknown);
    expect(out).not.toContain('t0k3n');
    expect(JSON.parse(out).nested.headers.Authorization).toBe(REDACTED);
    expect(JSON.parse(out).note).toBe(`sent Authorization: Basic ${REDACTED}`);
  });

  it('leaves ordinary sentences with the words basic and bearer alone', () => {
    const text = 'Basic authentication is required; the bearer of this note said so.';
    expect(redactor().text(text)).toBe(text);
  });

  it('drops secret headers whatever their case, and redacts the others as text', () => {
    const out = redactor().headers({
      Authorization: `Bearer ${KEY}`,
      'X-Twilio-Signature': 'c2lnbmF0dXJl',
      'Webhook-Signature': 'v1,c2ln',
      Cookie: 'a=b',
      'Set-Cookie': 'a=b',
      'Proxy-Authorization': 'Basic eA==',
      'I-Twilio-Idempotency-Token': 'idem',
      'X-Custom': `value ${TOKEN}`,
      'Webhook-Id': 'msg_2abc',
    });
    expect(out.authorization).toBe(REDACTED);
    expect(out['x-twilio-signature']).toBe(REDACTED);
    expect(out['webhook-signature']).toBe(REDACTED);
    expect(out.cookie).toBe(REDACTED);
    expect(out['set-cookie']).toBe(REDACTED);
    expect(out['proxy-authorization']).toBe(REDACTED);
    expect(out['i-twilio-idempotency-token']).toBe(REDACTED);
    expect(out['x-custom']).toBe('value <redacted:TWILIO_AUTH_TOKEN>');
    expect(out['webhook-id']).toBe('msg_2abc');
    expect(Object.keys(out).every((name) => name === name.toLowerCase())).toBe(true);
  });

  it('drops the values of secret-named keys in JSON, at any depth and in any case', () => {
    const input = {
      transport: {
        trunk: { auth: { type: 'digest', username: 'p0user', password: 'never-registered-with-redactor' } },
      },
      Password: 'x1',
      auth_token: 'x2',
      authToken: 'x3',
      api_key: 'x4',
      apiKey: 'x5',
      client_secret: 'x6',
      webhook_secret: 'x7',
      signingSecret: 'x8',
      secret: 'x9',
      access_token: 'x10',
      SipAuthPassword: 'x11',
      Authorization: 'x12',
      list: [{ token: 'x13' }],
      password_is_null: null,
    };
    const out = redactor().value(input) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text).not.toContain('never-registered');
    expect(text).not.toMatch(/"x[0-9]+"/);
    expect(out.transport).toEqual({ trunk: { auth: { type: 'digest', username: 'p0user', password: REDACTED } } });
    expect(out.password_is_null).toBeNull();
  });

  it('keeps fields that only look like secret names: token counts and usage', () => {
    const input = { usage: { input_tokens: 12, output_tokens: 7, seconds: 3.5 }, max_output_tokens: 100 };
    expect(redactor().value(input)).toEqual(input);
  });

  it('drops the value of a secret header quoted as a name and value pair', () => {
    const out = redactor().value({
      sip_headers: [
        { name: 'Authorization', value: 'Digest username="u", response="abcdef0123"' },
        { name: 'X-DR-Task', value: 'task_1' },
      ],
    });
    expect(out).toEqual({
      sip_headers: [
        { name: 'Authorization', value: REDACTED },
        { name: 'X-DR-Task', value: 'task_1' },
      ],
    });
  });

  it('redacts form bodies: secret-named fields, secrets in values, and the encoding survives', () => {
    const r = redactor();
    const form = new URLSearchParams({
      Username: 'p0user',
      Password: 'not-known-to-the-redactor-1A',
      FriendlyName: `named ${KEY}`,
      Url: `${ORIGIN}/twiml/x?k=${encodeURIComponent(TOKEN)}`,
    }).toString();
    const out = r.body(form, 'application/x-www-form-urlencoded; charset=UTF-8');
    expectNoSecret(out);
    const params = new URLSearchParams(out);
    expect(params.get('Username')).toBe('p0user');
    expect(params.get('Password')).toBe(REDACTED);
    expect(params.get('FriendlyName')).toBe('named <redacted:OPENAI_API_KEY>');
    expect(params.get('Url')).toBe(`${PLACEHOLDER_ORIGIN}/twiml/x?k=<redacted:TWILIO_AUTH_TOKEN>`);
  });

  it('treats a body that is JSON as JSON even when the content type is missing or wrong', () => {
    const r = redactor();
    const body = JSON.stringify({ password: 'unregistered-secret-value', ok: true });
    for (const type of [undefined, 'text/plain', 'Application/JSON']) {
      const out = r.body(body, type);
      expect(out).not.toContain('unregistered-secret-value');
      expect(JSON.parse(out)).toEqual({ password: REDACTED, ok: true });
    }
  });

  it('falls back to text for a JSON content type whose body is not JSON', () => {
    expect(redactor().body(`{oops ${TOKEN}`, 'application/json')).toBe('{oops <redacted:TWILIO_AUTH_TOKEN>');
  });
});

describe('Redactor: identifiers', () => {
  it('gives Twilio SIDs stable stand-ins that keep their prefix', () => {
    const r = redactor();
    const sids = ['AC', 'CA', 'TK', 'CL', 'PN', 'SK', 'OU', 'CR'].map((p, i) => `${p}${String(i).repeat(32)}`);
    const first = r.text(sids.join(' ')).split(' ');
    const second = r
      .text([...sids].reverse().join(','))
      .split(',')
      .reverse();
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(sids.length);
    first.forEach((fake, i) => {
      expect(fake).toMatch(/^[A-Z]{2}[0-9]{32}$/);
      expect(fake.slice(0, 2)).toBe((sids[i] as string).slice(0, 2));
      expect(fake).not.toBe(sids[i]);
    });
  });

  it('finds SIDs inside URLs, JSON and form values', () => {
    const r = redactor();
    const url = r.text(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Calls/${CALL}.json`);
    expect(url).not.toContain(ACCOUNT);
    expect(url).not.toContain(CALL);
    const json = r.body(
      JSON.stringify({ sid: CALL, account_sid: ACCOUNT, uri: `/Accounts/${ACCOUNT}` }),
      'application/json',
    );
    const form = r.body(`CallSid=${CALL}&AccountSid=${ACCOUNT}`, 'application/x-www-form-urlencoded');
    for (const out of [json, form]) {
      expect(out).not.toContain(ACCOUNT);
      expect(out).not.toContain(CALL);
    }
    // The same SID is the same stand-in in all three.
    const fakeAccount = /Accounts\/([A-Z0-9]+)\//.exec(url)?.[1] as string;
    expect(JSON.parse(json).account_sid).toBe(fakeAccount);
    expect(new URLSearchParams(form).get('AccountSid')).toBe(fakeAccount);
  });

  it('gives OpenAI IDs stable stand-ins that keep their prefix', () => {
    const r = redactor();
    const out = r.text(
      'sip:proj_AbC123xyz@sip.api.openai.com /live/sessions/live_9f8e7d6c5b/attach proj_AbC123xyz live_other123',
    );
    expect(out).not.toContain('AbC123xyz');
    expect(out).not.toContain('9f8e7d6c5b');
    const [project, session, projectAgain, other] = out.match(/(proj|live)_p0x[0-9]+/g) as string[];
    expect(projectAgain).toBe(project);
    expect(session).not.toBe(other);
    expect(project).toMatch(/^proj_p0x/);
    expect(session).toMatch(/^live_p0x/);
  });

  it('replaces the tunnel origin, its encoded form and its bare host', () => {
    const r = redactor();
    const out = r.text(
      `${ORIGIN}/hooks/openai Url=${encodeURIComponent(`${ORIGIN}/twiml/a`)} Host: tunnel-7f3a.example.net`,
    );
    expect(out).not.toContain('tunnel-7f3a');
    expect(out).toBe(
      `${PLACEHOLDER_ORIGIN}/hooks/openai Url=${encodeURIComponent(`${PLACEHOLDER_ORIGIN}/twiml/a`)} Host: phase0.example`,
    );
  });

  it('does not throw when the origin is not a URL', () => {
    expect(new Redactor({ publicOrigin: 'not a url' }).text('x not a url y')).toBe(`x ${PLACEHOLDER_ORIGIN} y`);
  });
});

describe('Redactor: phone numbers', () => {
  it('maps a North American number to +1 NPA 555 01xx with the same area code, consistently', () => {
    const r = redactor();
    const a = r.text('+16045550199 called +14165550188');
    const [first, second] = a.split(' called ') as [string, string];
    expect(first).toMatch(/^\+1604555 ?01[0-9]{2}$/);
    expect(second).toMatch(/^\+1416555 ?01[0-9]{2}$/);
    expect(r.text('+14165550188')).toBe(second);
    expect(r.text('+16045550199')).toBe(first);
    expect(first.slice(-4)).not.toBe(second.slice(-4));
  });

  it('maps a number that is already fictional consistently too', () => {
    const r = redactor();
    const first = r.text('+14155550142');
    const second = r.text('+14155550177');
    expect(first).toMatch(FICTIONAL);
    expect(second).toMatch(FICTIONAL);
    expect(second).not.toBe(first);
    expect(r.text('+14155550142 +14155550177')).toBe(`${first} ${second}`);
  });

  it('never gives a number the run knows as the stand-in of another', () => {
    // Test numbers are fictional already, so a stand-in could be one of them: the known ones are skipped.
    const known = ['+14155550100', '+14155550101', '+14155550102'];
    const r = new Redactor({ phoneNumbers: known });
    const fakes = known.map((number) => r.text(number));
    expect(new Set(fakes).size).toBe(3);
    for (const fake of fakes) {
      expect(fake).toMatch(FICTIONAL);
      expect(known).not.toContain(fake);
    }
    // In one pass a number is replaced once, never by the stand-in of its stand-in.
    expect(r.text(known.join(' '))).toBe(fakes.join(' '));
  });

  it('finds a number in every spelling the vendors use, and maps them all to one stand-in', () => {
    const r = redactor();
    const fake = r.text('+14155550142');
    expect(fake).toMatch(FICTIONAL);
    const digits = fake.slice(1);
    const cases: Array<[string, string]> = [
      ['To=%2B14155550142&x=1', `To=%2B${digits}&x=1`],
      ['To=%2b14155550142', `To=%2b${digits}`],
      [
        'Url=https%3A%2F%2Fx.example%2Ft%3FTo%3D%252B14155550142',
        `Url=https%3A%2F%2Fx.example%2Ft%3FTo%3D%252B${digits}`,
      ],
      ['sip:+14155550142@sip.example.com', `sip:${fake}@sip.example.com`],
      ['sips:+14155550142@sip.example.com;transport=tls', `sips:${fake}@sip.example.com;transport=tls`],
      ['tel:+14155550142', `tel:${fake}`],
      ['tel:14155550142', `tel:${digits}`],
      ['sip:14155550142@example.pstn.twilio.com', `sip:${digits}@example.pstn.twilio.com`],
      ['sip:4155550142@example.pstn.twilio.com', `sip:${digits.slice(1)}@example.pstn.twilio.com`],
      ['"+14155550142" <sip:+14155550142@x.example>;tag=1', `"${fake}" <sip:${fake}@x.example>;tag=1`],
      ['{"to":"+14155550142"}', `{"to":"${fake}"}`],
      ['+1 415 555 0142', fake],
      ['+1 (415) 555-0142', fake],
      ['+1-415-555-0142', fake],
      ['+1.415.555.0142', fake],
      ['1-415-555-0142', digits],
      ['(415) 555-0142', digits.slice(1)],
      ['(415)555-0142', digits.slice(1)],
      ['415-555-0142', digits.slice(1)],
      ['415.555.0142', digits.slice(1)],
      ['415 555 0142', digits.slice(1)],
      ['"(415) 555-0142" <sip:4155550142@x.example>', `"${digits.slice(1)}" <sip:${digits.slice(1)}@x.example>`],
      ['https://h.example/twiml/x?From=4155550142&n=1', `https://h.example/twiml/x?From=${digits.slice(1)}&n=1`],
      ['Called=4155550142', `Called=${digits.slice(1)}`],
    ];
    for (const [input, expected] of cases) {
      const out = r.text(`<${input}>`);
      expect(out).not.toContain('0142');
      expect(out).toBe(`<${expected}>`);
    }
  });

  it('finds national numbers under phone-named keys in forms and JSON', () => {
    const r = redactor();
    const fake = r.text('+14155550142').slice(2);
    const form = r.body(
      'Called=4155550142&Caller=14155550142&ForwardedFrom=4155550142&CalledVia=4155550142&To=4155550142&From=%2B14155550142&CallDuration=4165550142',
      'application/x-www-form-urlencoded',
    );
    const params = new URLSearchParams(form);
    for (const name of ['Called', 'ForwardedFrom', 'CalledVia', 'To']) expect(params.get(name)).toBe(fake);
    expect(params.get('Caller')).toBe(`1${fake}`);
    expect(params.get('From')).toBe(`+1${fake}`);
    // Not a phone-named field and not a number seen before: bare digits stay, because they are
    // usually a time or a count.
    expect(params.get('CallDuration')).toBe('4165550142');
    const json = r.value({
      to: '4155550142',
      from: '14155550142',
      phone_number: '4155550142',
      caller_number: '4155550142',
      forwarded_from: '4155550142',
      destination: '4155550142',
    });
    expect(json).toEqual({
      to: fake,
      from: `1${fake}`,
      phone_number: fake,
      caller_number: fake,
      forwarded_from: fake,
      destination: fake,
    });
  });

  it('gives numbers outside North America a stand-in that keeps only the country digits', () => {
    const r = redactor();
    // +999 is a country code nobody holds, so these are no one's numbers.
    const out = r.text('+999812345678 and +999 81 2345 678 and +999 7 65 43 21 09');
    expect(out).not.toMatch(/2345|678|65 43/);
    const [a, b] = out.split(' and ') as [string, string, string];
    expect(a).toMatch(/^\+990+[0-9]{2}$/);
    expect(b).toBe(a);
  });

  it('never leaves a real number in a recorded Twilio callback', () => {
    const r = redactor();
    const real = ['6045550177', '4165550188'];
    const body = new URLSearchParams({
      Called: '+16045550177',
      Caller: '+14165550188',
      To: 'sip:+16045550177@example.sip.twilio.com',
      From: '"(416) 555-0188" <sip:4165550188@198.51.100.7>',
      ForwardedFrom: '6045550177',
      CallerName: '+1 416-555-0188',
      SipHeader_Diversion: '<sip:+16045550177@example.com>;reason=unconditional',
    }).toString();
    const out = decodeURIComponent(r.body(body, 'application/x-www-form-urlencoded').replace(/\+/g, ' '));
    for (const number of real) {
      expect(out.replace(/[^0-9]/g, '')).not.toContain(number);
      expect(out).not.toContain(number.slice(3));
    }
    expect(out).toContain('198.51.100.7');
  });

  it('does not mangle things that are not phone numbers', () => {
    const r = redactor();
    const keep = [
      '2026-12-08T06:31:08Z',
      '2026-12-08T06:31:08.123+00:00',
      '2026-12-08T06:31:08-07:00',
      'Tue, 08 Dec 2026 06:31:08 +0000',
      '1765175468',
      '1765175468123',
      'webhook-timestamp: 1765175468',
      'CallDuration=42&Timestamp=1765175468&SequenceNumber=3',
      'duration 12.345 s, 1500 ms, PT1M30S',
      '$0.0085 per minute, -0.01400 USD, 1 299,00 $',
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'da39a3ee5e6b4b0d3255bfef95601890afd80709',
      '550e8400-e29b-41d4-a716-446655440000',
      '7f3a2b1c-415-555-0142-aaaa',
      'p0_main_12',
      'fake-event-1234567890',
      'msg_2abcDEF',
      '198.51.100.7:5061',
      'version 1.4.4 on port 8787',
      'usage_ratio 0.125',
      'start_ms 120340 end_ms 121880',
    ];
    for (const text of keep) expect(r.text(text)).toBe(text);
    const value = { created_at: 1765175468, start_ms: 120340, price: -0.014, ok: true, none: null, id: 'p0_main_12' };
    expect(r.value(value)).toEqual(value);
  });

  it('keeps event IDs distinct and stable, so duplicates can still be told apart', () => {
    const r = redactor();
    const out = r.value([
      { event_id: 'evt_AAAAAA111' },
      { event_id: 'evt_BBBBBB222' },
      { event_id: 'evt_AAAAAA111' },
    ]) as Array<{ event_id: string }>;
    expect(out[0]?.event_id).toBe(out[2]?.event_id);
    expect(out[0]?.event_id).not.toBe(out[1]?.event_id);
  });
});

describe('Redactor: sideband messages', () => {
  const audio = Buffer.alloc(900, 7).toString('base64');

  it('replaces the audio of audio events by its size', () => {
    const r = redactor();
    const input = r.message({ type: 'session.input_audio.append', audio });
    const output = r.message({ type: 'session.output_audio.delta', delta: audio, start_ms: 10, end_ms: 30 });
    expect(JSON.stringify([input, output])).not.toContain(audio.slice(0, 40));
    expect(input).toEqual({ type: 'session.input_audio.append', audio: `<audio:${audio.length} base64 characters>` });
    expect(output).toMatchObject({ start_ms: 10, end_ms: 30, delta: `<audio:${audio.length} base64 characters>` });
  });

  it('never lets long base64 through, whatever the event or field is called', () => {
    const r = redactor();
    const out = JSON.stringify([
      r.message({ type: 'session.some_new_audio.event', chunk: audio }),
      r.message({ type: 'response.event', event: { type: 'response.audio.delta', data: { bytes: audio } } }),
      r.value({ nested: [{ payload: audio.replace(/\+/g, '-').replace(/\//g, '_') }] }),
      r.body(JSON.stringify({ media: { payload: audio } }), 'application/json'),
    ]);
    expect(out).not.toContain(audio.slice(0, 40));
    expect(out).toContain(`<base64:${audio.length} characters>`);
  });

  it('masks what was said unless transcripts are kept', () => {
    const said = 'My number is 604 555 0177, Zoé here!';
    const types = ['session.input_transcript.delta', 'session.output_transcript.delta'];
    for (const type of types) {
      const masked = redactor().message({ type, event_id: 'e1', delta: said, start_ms: 1, end_ms: 2 }) as Record<
        string,
        unknown
      >;
      expect(masked.delta).toBe('xx xxxxxx xx xxx xxx xxxx, xxx xxxx!');
      expect(masked.start_ms).toBe(1);
      expect(masked.type).toBe(type);
    }
    const kept = redactor(true).message({ type: types[0], delta: 'Hello there, Zoé' }) as Record<string, unknown>;
    expect(kept.delta).toBe('Hello there, Zoé');
  });

  it('still removes phone numbers and secrets from a transcript that is kept', () => {
    const kept = redactor(true).message({
      type: 'session.input_transcript.delta',
      delta: `call me at +1 604 555 0177 or (604) 555-0177, the code is ${TOKEN}`,
    }) as Record<string, string>;
    expect(kept.delta).not.toContain('0177');
    expect(kept.delta).not.toContain(TOKEN);
  });

  it('masks appended instructions and delegated answers, as text or as parts', () => {
    const r = redactor();
    const text = r.message({
      type: 'session.commentary.append',
      event_id: 'p0_main_1',
      delegation_id: 'd1',
      content: 'We open at 9',
    }) as Record<string, unknown>;
    expect(text.content).toBe('xx xxxx xx x');
    expect(text.event_id).toBe('p0_main_1');
    const parts = r.message({
      type: 'session.instructions.append',
      content: [{ type: 'input_text', text: 'The caller is Ana' }],
    });
    expect(parts).toEqual({
      type: 'session.instructions.append',
      content: [{ type: 'input_text', text: 'xxx xxxxxx xx xxx' }],
    });
    const response = r.message({
      type: 'response.event',
      delegation_id: 'd1',
      event: {
        type: 'response.output_item.done',
        item: { type: 'message', content: [{ type: 'output_text', text: 'Open 9 to 5' }] },
      },
    });
    expect(JSON.stringify(response)).not.toContain('Open 9');
    expect(JSON.stringify(response)).toContain('response.output_item.done');
  });

  it('keeps the code and type of an error and masks its message, which can quote the caller', () => {
    const failed = {
      type: 'transport.failed',
      event_id: 'e9',
      error: { type: 'sip_error', code: 486, message: `Busy here: +16045550177 via ${ORIGIN}` },
    };
    const out = redactor().message(failed) as { error: { type: string; code: number; message: string } };
    expect(out.error.code).toBe(486);
    expect(out.error.type).toBe('sip_error');
    expect(out.error.message).toBe(maskText(failed.error.message));
    // Kept transcripts keep the message, redacted as any text is.
    const kept = redactor(true).message(failed) as { error: { message: string } };
    expect(kept.error.message).toMatch(/^Busy here: \+1604555 ?01[0-9]{2} via https:\/\/phase0\.example$/);
  });

  it('passes through what holds no text, and masks text that stands alone', () => {
    const r = redactor();
    expect(r.message(null)).toBeNull();
    expect(r.message(7)).toBe(7);
    expect(r.message(true)).toBe(true);
    expect(r.message([`${TOKEN}`, 'hello'])).toEqual([maskText(TOKEN), 'xxxxx']);
    expect(redactor(true).message([`${TOKEN}`])).toEqual(['<redacted:TWILIO_AUTH_TOKEN>']);
  });
});

describe('maskText', () => {
  it('masks letters and digits in any script and keeps the shape', () => {
    expect(maskText('Zoé: 12 h, ça va? 你好')).toBe('xxx: xx x, xx xx? xx');
  });
});
