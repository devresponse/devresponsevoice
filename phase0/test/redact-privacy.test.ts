// The leaks and the over-redaction the privacy review of P0-1 found, one test for each. Every phone
// number here is fictional (+1 NPA 555 01xx), and every key, SID and name is made up.

import { describe, expect, it } from '@devresponse/voice-testing';
import { maskText, PLACEHOLDER_ORIGIN, REDACTED, Redactor } from '../src/redact.ts';

const TOKEN = 'f00dfacef00dfacef00dfacef00dface';
const ACCOUNT = `AC${'0123456789abcdef'.repeat(2)}`;
const CALL = `CA${'fedcba9876543210'.repeat(2)}`;
const RECORDING = `RE${'aaaabbbbccccdddd'.repeat(2)}`;
const PROJECT = 'proj_abc123DEF456';
const ORIGIN = 'https://tunnel-7f3a.example.net';
const TRUNK_DOMAIN = 'phase0-ab12cd34.pstn.twilio.com';
const TRUNK_USER = 'phase0user';
const OURS = '+14155550123';
const CALLEE = '+16045550177';
/** One 20 ms G.711 frame: 216 characters, well under the old 256-character floor. */
const FRAME = Buffer.alloc(160, 0x7f).toString('base64');

function redactor(options: { keepTranscripts?: boolean; known?: boolean } = {}): Redactor {
  return new Redactor({
    secrets: { TWILIO_AUTH_TOKEN: TOKEN },
    publicOrigin: ORIGIN,
    keepTranscripts: options.keepTranscripts ?? false,
    ...(options.known === false
      ? {}
      : {
          phoneNumbers: [OURS, CALLEE],
          identifiers: { P0_TRUNK_DOMAIN: TRUNK_DOMAIN, P0_TRUNK_USERNAME: TRUNK_USER, SHORT: 'abc' },
        }),
  });
}

describe('Redactor: numbers the run knows (privacy items 1 and 4)', () => {
  it('replaces every spelling of a known number, wherever it stands between non-digits', () => {
    const r = redactor();
    const fake = r.text(OURS);
    expect(fake).toMatch(/^\+141555501[0-9]{2}$/);
    expect(fake).not.toBe(OURS);
    const e164 = fake.slice(1);
    const national = fake.slice(2);
    const cases: Array<[string, string]> = [
      ['4155550123', national],
      ['14155550123', e164],
      ['415 5550123', national],
      ['415-5550123', national],
      ['415 555 0123', national],
      ['415.555.0123', national],
      ['(415) 555-0123', national],
      ['1 415 555 0123', e164],
      ['+1 (415) 555.0123', fake],
      ['%2B14155550123', `%2B${e164}`],
      ['the phone displayed "4155550123", which is ours', `the phone displayed "${national}", which is ours`],
      ['{"national":"4155550123"}', `{"national":"${national}"}`],
      ['<Dial callerId="4155550123"><Number>4155550123</Number></Dial>', ''],
      ['to=4155550123&from=14155550123', `to=${national}&from=${e164}`],
      ['X=sip%3A4155550123%40h&Y=tel%3A4155550123', `X=sip%3A${national}%40h&Y=tel%3A${national}`],
      ['DialSipHeader_X-Num=14155550123', `DialSipHeader_X-Num=${e164}`],
      ['id-4155550123-x', `id-${national}-x`],
    ];
    for (const [input, expected] of cases) {
      const out = r.text(input);
      expect(out).not.toContain('0123');
      if (expected !== '') expect(out).toBe(expected);
    }
    // A longer run of digits that merely contains the number is something else: left alone.
    expect(r.text('1765415555012399 and 41555501234')).toBe('1765415555012399 and 41555501234');
  });

  it('treats a number mapped on sight as known from then on, also earlier in the same text', () => {
    const r = redactor({ known: false });
    expect(r.text('4165550188')).toBe('4165550188');
    const out = r.text('displayed 4165550188, called +14165550188, shown as 416 5550188');
    const fake = /\+1416555(01[0-9]{2})/.exec(out)?.[0] as string;
    expect(out).toBe(`displayed ${fake.slice(2)}, called ${fake}, shown as ${fake.slice(2)}`);
    expect(r.text('4165550188')).toBe(fake.slice(2));
  });

  it('replaces a national number in the TwiML served after the request that named it', () => {
    const r = redactor({ known: false });
    const request = r.body('From=4165550188&CallStatus=ringing', 'application/x-www-form-urlencoded');
    const fake = new URLSearchParams(request).get('From') as string;
    expect(fake).toMatch(/^416555 ?01[0-9]{2}$/);
    expect(r.body('<Response><Dial callerId="4165550188">+14155550199</Dial></Response>', 'text/xml')).toContain(
      `callerId="${fake}"`,
    );
  });

  it('reads the phone parameters of a query in any letter case, and sip: or tel: with an encoded colon', () => {
    const r = redactor({ known: false });
    const out = r.text('to=4165550188&FROM=4165550189 sip%3A4165550190%40h tel%3A4165550191');
    for (const digits of ['0188', '0189', '0190', '0191']) expect(out).not.toContain(`416555${digits}`);
    expect(out).toMatch(
      /^to=41655501[0-9]{2}&FROM=41655501[0-9]{2} sip%3A41655501[0-9]{2}%40h tel%3A41655501[0-9]{2}$/,
    );
  });

  it('finds a bare number in a SIP header quoted by name, and in its display name', () => {
    const r = redactor({ known: false });
    const out = r.value({
      sip_headers: [
        { name: 'From', value: '4165550188' },
        { name: 'P-Asserted-Identity', value: '"4165550189" <sip:4165550189@10.0.0.1>' },
        { name: 'X-DR-Task', value: 'task_1' },
      ],
    }) as { sip_headers: Array<{ name: string; value: string }> };
    const text = JSON.stringify(out);
    expect(text).not.toContain('4165550188');
    expect(text).not.toContain('4165550189');
    expect(out.sip_headers[1]?.value).toMatch(/^"(41655501[0-9]{2})" <sip:\1@10\.0\.0\.1>$/);
    expect(out.sip_headers[2]).toEqual({ name: 'X-DR-Task', value: 'task_1' });
  });
});

describe('Redactor: the sideband is deny by default (privacy item 2)', () => {
  const said = 'my name is John Smith';

  it('writes no audio and no speech for event shapes it has never seen', () => {
    const r = redactor();
    const messages = [
      { type: 'session.output_audio.done', audio: FRAME },
      { type: 'response.event', event: { type: 'response.output_audio.delta', audio: FRAME } },
      { type: 'response.event', event: { type: 'response.output_audio.delta', delta: 'f39/f38=' } },
      { type: 'session.unknown', payload: { chunk: FRAME.replace(/\+/g, '-').replace(/\//g, '_') } },
      { type: 'session.input_transcript.done', item: { transcript: said }, words: [{ word: 'John' }] },
      { type: 'session.output_transcript.delta', item: { text: 'nested John' } },
      {
        type: 'session.delegation.created',
        delegation: { id: 'dlg_1', request: 'John Smith asks', input: [{ text: 'caller said: I am John' }] },
      },
      {
        type: 'response.event',
        event: { type: 'response.summary', summary: 'John asked about hours', output_text: 'We open at nine' },
      },
      {
        type: 'error',
        error: { type: 'invalid_request_error', code: 'bad', message: 'could not say "hello John Smith"' },
      },
      { type: 'session.closed', reason: 'John Smith hung up' },
      { type: 'response.event', event: { type: 'function_call', name: 'lookup_john', arguments: '{"who":"John"}' } },
    ];
    const out = JSON.stringify(messages.map((message) => r.message(message)));
    expect(out).not.toContain(FRAME.slice(0, 24));
    expect(out).not.toContain('f39/');
    expect(out).not.toMatch(/john|smith|nine|hours|hello/i);
    expect(out).toContain(`<audio:${FRAME.length} base64 characters>`);
    expect(out).toContain('<audio:8 base64 characters>');
    expect(out).toContain(`<base64:${FRAME.length} characters>`);
  });

  it('keeps what a fake needs: types, IDs, timings, usage, and the code and type of an error', () => {
    const r = redactor();
    const structural = {
      type: 'response.event',
      event_id: 'p0_main_7',
      client_event_id: 'p0_main_6',
      delegation_id: 'dlg_7',
      response_id: 'rsp_7',
      item_id: 'item_7',
      call_id: 'call_7',
      object: 'event',
      role: 'assistant',
      status: 'completed',
      reason: 'remote_hangup',
      target: 'client',
      model: 'gpt-live-1.1',
      voice: 'marin',
      start_ms: 120340,
      end_ms: 121880,
      offset_ms: 12.5,
      final: true,
      nothing: null,
      usage: { seconds: 61.2, input_tokens: 12 },
      context_window: { usage_ratio: 0.125 },
      error: { type: 'invalid_request_error', code: 'decision_already_made', param: 'session.voice', message: 'x' },
      delegation: { id: 'dlg_7', type: 'delegation', target: 'responses' },
    };
    expect(r.message(structural)).toEqual(structural);
    // A real session ID under a structural key still gets its stand-in.
    expect(r.message({ type: 'session.started', session_id: 'live_9f8e7d6c5b' })).toEqual({
      type: 'session.started',
      session_id: r.text('live_9f8e7d6c5b'),
    });
    expect(r.text('live_9f8e7d6c5b')).toMatch(/^live_p0x[0-9]{4}$/);
  });

  it('keeps the name of a SIP header and masks any other name', () => {
    const r = redactor();
    expect(
      r.message({ type: 'x', sip_headers: [{ name: 'X-DR-Task', value: 'task one' }], tool: { name: 'John' } }),
    ).toEqual({ type: 'x', sip_headers: [{ name: 'X-DR-Task', value: 'xxxx xxx' }], tool: { name: 'xxxx' } });
  });

  it('masks DTMF digits, whichever way and under whatever setting', () => {
    for (const keepTranscripts of [false, true]) {
      const r = redactor({ keepTranscripts });
      const out = JSON.stringify([
        r.message({ type: 'transport.dtmf.received', event_id: 'e1', digits: '987654' }),
        r.message({ type: 'transport.dtmf.received', digit: 9, duration_ms: 120 }),
        r.message({ type: 'transport.dtmf.send', event_id: 'p0_main_2', tones: '98#' }),
        r.message({ type: 'transport.dtmf.sent', value: '9876' }),
        r.message({ type: 'session.other', digits: '9876' }),
      ]);
      expect(out).not.toMatch(/9/);
      expect(out).toContain('"digits":"xxxxxx"');
      // `#` and `*` are keys too, and in a DTMF message every number is masked, not only the digits.
      expect(out).toContain('"tones":"xxx"');
      expect(out).toContain('"duration_ms":"xxx"');
      expect(out).toContain('"event_id":"p0_main_2"');
    }
  });

  it('with transcripts kept, keeps the words and still writes no audio', () => {
    const r = redactor({ keepTranscripts: true });
    const out = [
      r.message({ type: 'session.input_transcript.done', item: { transcript: said } }),
      r.message({ type: 'session.output_audio.done', audio: FRAME }),
      r.message({ type: 'response.event', event: { type: 'response.output_audio.delta', delta: 'f39/f38=' } }),
      r.message({ type: 'session.unknown', chunk: FRAME, audio_note: 'f39/' }),
      r.message({ type: 'session.said', text: `call ${OURS}`, password: 'hunter2hunter2' }),
    ];
    const text = JSON.stringify(out);
    expect(out[0]).toEqual({ type: 'session.input_transcript.done', item: { transcript: said } });
    expect(text).not.toContain(FRAME.slice(0, 24));
    expect(text).not.toContain('f39/');
    expect(text).not.toContain('0123');
    expect(text).not.toContain('hunter2');
    expect(out[4]).toMatchObject({ password: REDACTED });
  });

  it('does not trust a sentence because its key is structural', () => {
    const out = redactor().message({ type: 'session.closed', reason: said, status: 'ok' });
    expect(out).toEqual({ type: 'session.closed', reason: maskText(said), status: 'ok' });
  });

  it('masks what we send as well as what we receive', () => {
    const out = redactor().message({
      type: 'session.update',
      event_id: 'p0_main_3',
      session: { instructions: 'Greet John Smith', audio: { output: { voice: 'marin' } } },
    });
    expect(out).toEqual({
      type: 'session.update',
      event_id: 'p0_main_3',
      session: { instructions: 'xxxxx xxxx xxxxx', audio: { output: { voice: 'marin' } } },
    });
  });
});

describe('Redactor: SIDs, OpenAI IDs and URL queries (privacy item 3)', () => {
  it('finds a SID or an OpenAI ID whatever stands before or after it', () => {
    const r = redactor();
    const inputs = [
      `https%3A%2F%2Fapi.twilio.com%2F2010-04-01%2FAccounts%2F${ACCOUNT}%2FRecordings%2F${RECORDING}`,
      `To=sip%3A${PROJECT}%40sip.api.openai.com`,
      `X-Twilio-AccountSid_${ACCOUNT}`,
      `x${ACCOUNT}`,
      `${ACCOUNT}_x`,
      `x-${PROJECT}`,
      `${PROJECT}_x`,
      `{"next_page_uri":"/Calls.json?PageToken=PA${CALL}&Page=1"}`,
    ];
    for (const input of inputs) {
      const out = r.text(input);
      for (const real of [ACCOUNT, RECORDING, CALL, 'abc123DEF456']) expect(out).not.toContain(real);
    }
    expect(r.text(`x${ACCOUNT}_x`)).toBe(`x${r.text(ACCOUNT)}_x`);
    expect(r.text(`sip%3A${PROJECT}%40h`)).toBe(`sip%3A${r.text(PROJECT)}%40h`);
    // 33 or more hex digits are a hash, not a SID.
    const hash = `AB${'0123456789abcdef'.repeat(4)}`;
    expect(r.text(hash)).toBe(hash);
  });

  it('redacts a URL query parameter by parameter, after decoding', () => {
    const r = redactor();
    const recording = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Recordings/${RECORDING}`;
    const url = `${ORIGIN}/hooks/twilio/voicemail?task=1&RecordingUrl=${encodeURIComponent(recording)}&To=${encodeURIComponent(
      `sip:${PROJECT}@sip.api.openai.com`,
    )}&From=4165550188&AuthToken=not-known-to-the-redactor&CallerName=SMITH%20JOHN&PageToken=PA${CALL}&flag&Bad=%E0%A4%A`;
    const out = r.url(url);
    for (const real of [ACCOUNT, RECORDING, CALL, 'abc123DEF456', '4165550188', 'not-known', 'SMITH', 'tunnel-7f3a']) {
      expect(out).not.toContain(real);
    }
    const [path, query] = out.split('?') as [string, string];
    expect(path).toBe(`${PLACEHOLDER_ORIGIN}/hooks/twilio/voicemail`);
    const params = query.split('&');
    // What needed no change keeps its spelling; a parameter without a value or with broken encoding stays in place.
    expect(params[0]).toBe('task=1');
    expect(params[7]).toBe('flag');
    expect(params[8]).toBe('Bad=%E0%A4%A');
    const read = new URLSearchParams(query);
    expect(read.get('RecordingUrl')).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${r.text(ACCOUNT)}/Recordings/${r.text(RECORDING)}`,
    );
    expect(read.get('To')).toBe(`sip:${r.text(PROJECT)}@sip.api.openai.com`);
    expect(read.get('From')).toMatch(/^41655501[0-9]{2}$/);
    expect(read.get('AuthToken')).toBe(REDACTED);
    expect(read.get('PageToken')).toBe(REDACTED);
    expect(read.get('CallerName')).toBe('xxxxx xxxx');
    // Without a query it is plain text, and a fragment is kept.
    expect(r.url(`${ORIGIN}/x`)).toBe(`${PLACEHOLDER_ORIGIN}/x`);
    expect(r.url(`${ORIGIN}/x?a=1#top`)).toBe(`${PLACEHOLDER_ORIGIN}/x?a=1#top`);
  });

  it('reads a URL with a query inside a JSON value the same way', () => {
    const r = redactor();
    const out = r.value({
      next_page_uri: `/2010-04-01/Accounts/${ACCOUNT}/Calls.json?To=4165550188&PageToken=PA${CALL}&PageSize=50`,
    }) as { next_page_uri: string };
    expect(out.next_page_uri).toMatch(
      /^\/2010-04-01\/Accounts\/AC0{31}[0-9]\/Calls\.json\?To=41655501[0-9]{2}&PageToken=<redacted>&PageSize=50$/,
    );
  });
});

describe('Redactor: names, e-mail addresses and account identifiers (privacy item 5)', () => {
  it('replaces e-mail addresses, the same one by the same stand-in, and leaves SIP addresses alone', () => {
    const r = redactor();
    const out = r.value({
      friendly_name: "ana@example.com's Account",
      owner: { email: 'Ana@Example.com' },
      other: 'bo.b+tag@mail.example.org',
      encoded: 'email=ana%40example.com',
      sip: `sip:${TRUNK_USER}x@sip.example.com;transport=tls`,
      call_id: 'a84b4c76e66710@10.0.0.1',
    });
    expect(out).toEqual({
      friendly_name: "<email:1>'s Account",
      owner: { email: '<email:1>' },
      other: '<email:2>',
      encoded: 'email=<email:1>',
      sip: 'sip:<P0_TRUNK_USERNAME>x@sip.example.com;transport=tls',
      call_id: 'a84b4c76e66710@10.0.0.1',
    });
  });

  it('masks the display name of a SIP address and keeps the address', () => {
    const r = redactor();
    const fake = r.text(OURS);
    expect(r.text(`From: "JOHN SMITH" <sip:${OURS}@${TRUNK_DOMAIN}>;tag=1`)).toBe(
      `From: "xxxx xxxxx" <sip:${fake}@<P0_TRUNK_DOMAIN>>;tag=1`,
    );
    // Inside JSON that is read as text, the quotes are escaped.
    expect(r.text(String.raw`{"From":"\"Zoe B\" <sips:x@h.example>"}`)).toBe(
      String.raw`{"From":"\"xxx x\" <sips:x@h.example>"}`,
    );
    expect(r.text('"Zoé Ångström" <sip:x@h.example>')).toBe('"xxx xxxxxxxx" <sip:x@h.example>');
    // A display name that is the number keeps the number's stand-in.
    expect(r.text(`"${OURS}" <tel:${OURS}>`)).toBe(`"${fake}" <tel:${fake}>`);
    // Without quotes it is masked where the value is known to be a SIP header.
    const pair = r.value({ name: 'From', value: `John Smith <sip:${OURS}@10.0.0.1>` });
    expect(pair).toEqual({ name: 'From', value: `xxxx xxxxx <sip:${fake}@10.0.0.1>` });
    const form = r.body(
      new URLSearchParams({ SipHeader_From: 'Ana Lee <sip:ana1@10.0.0.1>', Note: 'see <sip:a@10.0.0.1>' }).toString(),
      'application/x-www-form-urlencoded',
    );
    expect(new URLSearchParams(form).get('SipHeader_From')).toBe('xxx xxx <sip:ana1@10.0.0.1>');
    expect(new URLSearchParams(form).get('Note')).toBe('see <sip:a@10.0.0.1>');
  });

  it('masks the Twilio parameters that say who called, from where, and what they said or keyed in', () => {
    const form = new URLSearchParams({
      CallerName: 'SMITH JOHN',
      FromCity: 'SAN FRANCISCO',
      FromState: 'CA',
      FromZip: '94105',
      FromCountry: 'US',
      ToCity: 'VANCOUVER',
      CalledState: 'BC',
      CallerZip: 'V6B 1A1',
      ToCountry: 'CA',
      SpeechResult: 'my card number is four one five',
      TranscriptionText: 'hi this is john call me back',
      Digits: '987654',
      CallStatus: 'in-progress',
    }).toString();
    const out = new URLSearchParams(redactor().body(form, 'application/x-www-form-urlencoded'));
    expect(Object.fromEntries(out)).toEqual({
      CallerName: 'xxxxx xxxx',
      FromCity: 'xxx xxxxxxxxx',
      FromState: 'xx',
      FromZip: 'xxxxx',
      FromCountry: 'US',
      ToCity: 'xxxxxxxxx',
      CalledState: 'xx',
      CallerZip: 'xxx xxx',
      ToCountry: 'CA',
      SpeechResult: 'xx xxxx xxxxxx xx xxxx xxx xxxx',
      TranscriptionText: 'xx xxxx xx xxxx xxxx xx xxxx',
      Digits: 'xxxxxx',
      CallStatus: 'in-progress',
    });
    // Kept transcripts keep what was said, and nothing else of the above.
    const kept = new URLSearchParams(
      redactor({ keepTranscripts: true }).body(form, 'application/x-www-form-urlencoded'),
    );
    expect(kept.get('SpeechResult')).toBe('my card number is four one five');
    expect(kept.get('TranscriptionText')).toBe('hi this is john call me back');
    expect(kept.get('CallerName')).toBe('xxxxx xxxx');
    expect(kept.get('Digits')).toBe('xxxxxx');
    // The same names in JSON, and a `state` that is a status, not a place.
    expect(redactor().value({ caller_name: 'SMITH JOHN', state: 'completed' })).toEqual({
      caller_name: 'xxxxx xxxx',
      state: 'completed',
    });
  });

  it('replaces the identifiers of the account by their names, in any case and encoding', () => {
    const r = redactor();
    const body = JSON.stringify({
      transport: {
        trunk: { provider_url: `sips:${TRUNK_DOMAIN}:5061`, auth: { username: TRUNK_USER, password: 'p' } },
      },
      domain_name: TRUNK_DOMAIN.toUpperCase(),
      short: 'abc',
    });
    expect(JSON.parse(r.body(body, 'application/json'))).toEqual({
      transport: {
        trunk: {
          provider_url: 'sips:<P0_TRUNK_DOMAIN>:5061',
          auth: { username: '<P0_TRUNK_USERNAME>', password: REDACTED },
        },
      },
      domain_name: '<P0_TRUNK_DOMAIN>',
      short: 'abc',
    });
    const spaced = new Redactor({ identifiers: { NAME: 'Acme Clinic & Co' } });
    expect(spaced.text('for Acme Clinic & Co and Acme%20Clinic%20%26%20Co')).toBe('for <NAME> and <NAME>');
    // A value that is part of its own stand-in is not replaced inside it.
    const inner = new Redactor({ identifiers: { TRUNK_DOMAIN: 'trunk' } });
    expect(inner.text(inner.text('the trunk'))).toBe('the <TRUNK_DOMAIN>');
  });
});

describe('Redactor: stand-ins are fixed points (privacy item 6)', () => {
  const mixed = [
    `${OURS} called ${CALLEE} and +1 (416) 555-0188, national 4155550123, +999812345678`,
    `trunk TK${'9f'.repeat(16)} account ${ACCOUNT} call ${CALL}`,
    `sip:${PROJECT}@sip.api.openai.com /live/sessions/live_9f8e7d6c5b org-AbCd1234`,
    `"JOHN SMITH" <sip:${OURS}@${TRUNK_DOMAIN}> user ${TRUNK_USER} mail ana@example.com`,
    `${ORIGIN}/hooks/x?To=%2B14155550123&k=${TOKEN} Authorization: Bearer ${'t0k3n'.repeat(8)}`,
  ].join('\n');

  it('redacting text twice changes nothing', () => {
    const r = redactor();
    const once = r.text(mixed);
    expect(once).not.toBe(mixed);
    expect(r.text(once)).toBe(once);
    expect(r.text(r.text(once))).toBe(once);
    // The review's probe: a number and a trunk SID.
    const probe = r.text(`+14165550189 TK${'9a'.repeat(16)}`);
    expect(r.text(probe)).toBe(probe);
    // A fresh number seen after the second pass still gets a stand-in of its own.
    const all = `${once} ${r.text('+14165550190')}`;
    expect(new Set(all.match(/\+1[0-9]{10}\b/g)).size).toBe(4);
  });

  it('redacting a value, a body, a URL or a sideband message twice changes nothing', () => {
    const r = redactor();
    const input = {
      to: '4165550188',
      note: mixed,
      password: 'p',
      CallerName: 'SMITH JOHN',
      sip_headers: [{ name: 'From', value: `John <sip:${OURS}@10.0.0.1>` }],
      uri: `/Calls.json?To=${encodeURIComponent(OURS)}&PageToken=PA${CALL}`,
    };
    const value = r.value(input);
    expect(r.value(value)).toEqual(value);
    const json = r.body(JSON.stringify(input), 'application/json');
    expect(r.body(json, 'application/json')).toBe(json);
    const form = r.body(
      new URLSearchParams({ To: OURS, Called: '4155550123', Password: 'p', Url: `${ORIGIN}/t?k=${TOKEN}` }).toString(),
      'application/x-www-form-urlencoded',
    );
    expect(r.body(form, 'application/x-www-form-urlencoded')).toBe(form);
    const url = r.url(`${ORIGIN}/hooks?To=${encodeURIComponent(OURS)}&From=4165550188&AuthToken=zzz&k=${TOKEN}`);
    expect(r.url(url)).toBe(url);
    for (const keepTranscripts of [false, true]) {
      const s = redactor({ keepTranscripts });
      const message = s.message({
        type: 'session.output_audio.delta',
        delta: FRAME,
        chunk: FRAME,
        session_id: 'live_9f8e7d6c5b',
        text: `call ${OURS}, John`,
      });
      expect(s.message(message)).toEqual(message);
    }
  });

  it('keeps stand-ins beyond the first hundred numbers fixed in every spelling', () => {
    const r = redactor({ known: false });
    for (let i = 0; i < 120; i += 1) r.phone(`1${201 + i}5550100`);
    const fake = r.phone('14165550188');
    expect(fake).toMatch(/^141655501[0-9]{3}$/);
    const text = `+${fake} To=${fake.slice(1)} sip:${fake.slice(1)}@h tel:${fake} "${fake.slice(1)}" <sip:${fake}@h>`;
    expect(r.text(text)).toBe(text);
    expect(r.value({ to: fake.slice(1), from: fake })).toEqual({ to: fake.slice(1), from: fake });
  });
});

describe('Redactor: what must survive (privacy item 9)', () => {
  it('leaves ordinary words that start like an OpenAI ID alone', () => {
    const r = redactor();
    const keep = [
      'content-type: text/event-stream',
      'key_expired',
      'live-delegation',
      'user_agent',
      'event_stream and event-stream',
      'fake-event-1234567890',
      'live-9f8e7d6c5b',
      'session.delegation.created',
    ];
    for (const text of keep) expect(r.text(text)).toBe(text);
    expect(r.value({ error: { code: 'key_expired' } })).toEqual({ error: { code: 'key_expired' } });
    // An ID still goes: its tail has a digit and a letter and is not a word followed by a number.
    expect(r.text('key_3xpired org-AbCd1234')).toMatch(/^key_p0x[0-9]{4} org_p0x[0-9]{4}$/);
  });

  it('leaves plain numbers that are not phone numbers alone', () => {
    const r = redactor();
    const keep = [
      'usage 250 300 1200',
      '+1 2 3 items',
      '{"to":"1765175468"}',
      'counts 1 250 300 1200 and 12 250 300 1200',
      'From=1765175468&To=1765175468123',
    ];
    for (const text of keep) expect(r.text(text)).toBe(text);
    // Under a phone-named key, digits that start with 1 are a number only at 11 digits: these are times.
    const times = { to: '1765175468', from: '1765175468123', destination: '4165550188' };
    const out = r.value(times) as typeof times;
    expect(out.to).toBe(times.to);
    expect(out.from).toBe(times.from);
    expect(out.destination).toMatch(/^41655501[0-9]{2}$/);
    expect(
      new URLSearchParams(r.body('To=1765175468&From=4165550188', 'application/x-www-form-urlencoded')).get('To'),
    ).toBe('1765175468');
  });

  it('keeps a count under a name that ends in "token", and still drops a token', () => {
    const input = {
      input_token: 12,
      cached_token: 0,
      has_token: false,
      next_page_token: 'abc',
      token: 'x',
      password: 12345,
    };
    expect(redactor().value(input)).toEqual({
      input_token: 12,
      cached_token: 0,
      has_token: false,
      next_page_token: REDACTED,
      token: REDACTED,
      password: REDACTED,
    });
    expect(redactor().message({ type: 'x', input_token: 12, token: 'x' })).toEqual({
      type: 'x',
      input_token: 12,
      token: REDACTED,
    });
  });

  it('gives 150 numbers 150 stand-ins, none shared and each one stable', () => {
    const r = redactor({ known: false });
    const real = Array.from({ length: 150 }, (_, i) => `+1${501 + i}5550199`);
    const fakes = real.map((number) => r.text(number));
    expect(new Set(fakes).size).toBe(150);
    for (const [i, fake] of fakes.entries()) {
      // The area code stays, and the stand-in is fictional (555 01xx) or too long to be a number at all.
      expect(fake).toMatch(new RegExp(`^\\+1${501 + i}55501[0-9]{2,3}$`));
      expect(fake).not.toBe(real[i]);
    }
    expect(real.map((number) => r.text(number))).toEqual(fakes);
    expect(fakes.map((fake) => r.text(fake))).toEqual(fakes);
  });
});

describe('Redactor.secretsOnly', () => {
  it('removes the secrets and nothing else', () => {
    const r = redactor().secretsOnly();
    const line = `P0_TRUNK_SID=TK${'9f'.repeat(16)} for ${OURS} at sip:${PROJECT}@${TRUNK_DOMAIN} via ${ORIGIN}, ana@example.com, "JOHN" <sip:a@h>`;
    expect(r.text(line)).toBe(line);
    expect(r.text(`${line} token ${TOKEN} Authorization: Bearer ${'t0k3n'.repeat(8)}`)).toBe(
      `${line} token <redacted:TWILIO_AUTH_TOKEN> Authorization: Bearer ${REDACTED}`,
    );
    expect(r.text(encodeURIComponent(TOKEN))).toBe('<redacted:TWILIO_AUTH_TOKEN>');
    expect(r.value({ to: '4155550123', CallerName: 'SMITH JOHN', password: 'p', sid: ACCOUNT, note: TOKEN })).toEqual({
      to: '4155550123',
      CallerName: 'SMITH JOHN',
      password: REDACTED,
      sid: ACCOUNT,
      note: '<redacted:TWILIO_AUTH_TOKEN>',
    });
    expect(r.headers({ Authorization: 'Bearer x', 'X-Call': CALL })).toEqual({
      authorization: REDACTED,
      'x-call': CALL,
    });
    expect(r.message({ type: 'x', text: `John ${TOKEN}` })).toEqual({
      type: 'x',
      text: 'John <redacted:TWILIO_AUTH_TOKEN>',
    });
    expect(r.url(`${ORIGIN}/x?To=4155550123&k=${TOKEN}`)).toBe(
      `${ORIGIN}/x?To=4155550123&k=<redacted:TWILIO_AUTH_TOKEN>`,
    );
    expect(r.secretsOnly().text(TOKEN)).toBe('<redacted:TWILIO_AUTH_TOKEN>');
  });

  it('does not change what the full redactor does', () => {
    const full = redactor();
    full.secretsOnly();
    expect(full.text(OURS)).not.toBe(OURS);
    expect(full.text(ACCOUNT)).not.toBe(ACCOUNT);
  });
});
