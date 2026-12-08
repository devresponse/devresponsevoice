// What the check of the review fixes found: the regressions those fixes brought, and the leaks and
// the over-redaction that were only partly gone. One test for each. Every phone number here is
// fictional (+1 NPA 555 01xx), and every key, ID and name is made up.

import { describe, expect, it } from '@devresponse/voice-testing';
import { REDACTED, Redactor } from '../src/redact.ts';

const TRUNK_DOMAIN = 'phase0-ab12cd34.pstn.twilio.com';
const WEBHOOK_KEY = 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const PASSWORD = 'Tr"unk\\Passw0rd12';
const OURS = '+14155550190';

function redactor(options: { keepTranscripts?: boolean } = {}): Redactor {
  return new Redactor({
    secrets: { OPENAI_WEBHOOK_SECRET: `whsec_${WEBHOOK_KEY}`, P0_TRUNK_PASSWORD: PASSWORD },
    phoneNumbers: [OURS],
    identifiers: { P0_TRUNK_DOMAIN: TRUNK_DOMAIN, P0_TRUNK_USERNAME: 'phase0user' },
    keepTranscripts: options.keepTranscripts ?? false,
  });
}

/** How long `run` takes, in milliseconds. */
function timed(run: () => unknown): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe('Redactor: time in step with the size of the input (regression 1)', () => {
  // With the pattern that took n squared steps, 60,000 spaces took 4 s and these 200,000 would take
  // most of a minute. In step with the size they take a few milliseconds, so the limit is far away.
  const LIMIT_MS = 2_000;
  const N = 200_000;

  it('reads a SIP header of nothing but spaces', () => {
    const r = redactor();
    const spaces = ' '.repeat(N);
    expect(timed(() => r.value({ name: 'From', value: spaces }))).toBeLessThan(LIMIT_MS);
    expect(timed(() => r.value({ name: 'From', value: `${spaces}a${spaces}` }))).toBeLessThan(LIMIT_MS);
    expect(timed(() => r.body(`SipHeader_From=${'+'.repeat(N)}`, 'application/x-www-form-urlencoded'))).toBeLessThan(
      LIMIT_MS,
    );
    expect(timed(() => r.url(`/twiml/x?DialSipHeader_To=${'+'.repeat(N)}`))).toBeLessThan(LIMIT_MS);
    expect(timed(() => r.message({ type: 'x', sip_headers: [{ name: 'To', value: spaces }] }))).toBeLessThan(LIMIT_MS);
  });

  it('reads a string that starts like a URL with a query and is nothing but equals signs', () => {
    const r = redactor();
    expect(timed(() => r.value(`/?${'='.repeat(N)} x`))).toBeLessThan(LIMIT_MS);
  });

  it('still masks a display name written without quotes, with or without spaces around it', () => {
    const r = redactor();
    expect(r.value({ name: 'From', value: 'JOHN SMITH <sip:+14165550191@h>;tag=1' })).toEqual({
      name: 'From',
      value: `xxxx xxxxx <sip:${r.text('+14165550191')}@h>;tag=1`,
    });
    expect(r.value({ name: 'To', value: '  J <sip:x@h>' })).toEqual({ name: 'To', value: '  x <sip:x@h>' });
  });

  it('drops a query or a form of more parameters than any webhook carries, and does not read each one', () => {
    const r = redactor();
    const many = 'a=1&'.repeat(2_001);
    expect(r.url(`/hooks/twilio/x?${many}`)).toBe(`/hooks/twilio/x?${REDACTED}`);
    expect(r.body(many, 'application/x-www-form-urlencoded')).toBe(
      new URLSearchParams({ [REDACTED]: '2001 parameters' }).toString(),
    );
    expect(r.url('/hooks/twilio/x?a=1&b=2')).toBe('/hooks/twilio/x?a=1&b=2');
  });
});

describe('Redactor: OpenAI IDs without a digit (regression 5)', () => {
  it('replaces an ID after proj_, sess_, live_, rtc_, resp_ and evt_ whatever its tail is', () => {
    const r = redactor();
    const real = [
      'proj_AbCdEfGhIjKlMnOpQrStUvWx',
      'sess_AbCdEfGhIj',
      'live_AbCdEfGh',
      'rtc_abcdefgh',
      'resp_ABCDEF',
      'evt_abcdef',
    ];
    for (const id of real) {
      const prefix = id.slice(0, id.indexOf('_'));
      expect(r.text(id)).toMatch(new RegExp(`^${prefix}_p0x[0-9]{4}$`));
    }
    const sip = r.text(`sip:${real[0]}@sip.api.openai.com`);
    expect(sip).toBe(`sip:${r.text(real[0] ?? '')}@sip.api.openai.com`);
    expect(sip).not.toContain('AbCd');
    // A stand-in is its own stand-in.
    expect(r.text(sip)).toBe(sip);
  });

  it('leaves ordinary words and plain numbers after a prefix alone', () => {
    const r = redactor();
    const keep = [
      'key_expired',
      'text/event-stream',
      'live-delegation',
      'org-chart2024',
      'event_20261208',
      'wh_1234567',
      'user_agent',
      'evt_1',
      'live_ab',
    ];
    for (const text of keep) expect(r.text(text)).toBe(text);
    // IDs after the same prefixes still go.
    expect(r.text('wh_3f9a1c2b4d5e org-AbCd1234 user_9f8e7d6c')).toMatch(
      /^wh_p0x[0-9]{4} org_p0x[0-9]{4} user_p0x[0-9]{4}$/,
    );
  });
});

describe('Redactor: sideband IDs and what was keyed in (regression 6, privacy item 2)', () => {
  it('keeps two long event IDs apart, so a replay does not take two events for one', () => {
    const r = redactor();
    const first = r.message({ type: 'session.usage.updated', event_id: 'A'.repeat(70), usage: { seconds: 5 } });
    const second = r.message({ type: 'session.usage.updated', event_id: 'B'.repeat(70), usage: { seconds: 5 } });
    expect(first).toEqual({ type: 'session.usage.updated', event_id: 'A'.repeat(70), usage: { seconds: 5 } });
    expect(second).not.toEqual(first);
    // Under any other key the same string is still taken for audio.
    expect(r.message({ type: 'x', chunk: 'A'.repeat(70) })).toEqual({ type: 'x', chunk: '<base64:70 characters>' });
  });

  it('masks every string and number of a DTMF message, whatever its key, except the type and event IDs', () => {
    for (const keepTranscripts of [false, true]) {
      const r = redactor({ keepTranscripts });
      const out = r.message({
        type: 'transport.dtmf.received',
        event_id: 'evt_fake_7',
        code: '987654',
        id: '4111111111111111',
        key: 5,
        value: 7,
        signal: '#',
        nested: { status: '98', type: '9876' },
      });
      expect(out).toEqual({
        type: 'transport.dtmf.received',
        event_id: 'evt_fake_7',
        code: 'xxxxxx',
        id: 'xxxxxxxxxxxxxxxx',
        key: 'x',
        value: 'x',
        signal: 'x',
        nested: { status: 'xx', type: 'xxxx' },
      });
    }
  });

  it('masks a one-token string under a structural key when it has the shape of a phone number', () => {
    const r = redactor({ keepTranscripts: true });
    expect(
      r.message({ type: 'session.x', id: '2025550147', target: '+1-202-555-0147', code: '603', reason: 'hangup' }),
    ).toEqual({ type: 'session.x', id: 'xxxxxxxxxx', target: '+x-xxx-xxx-xxxx', code: '603', reason: 'hangup' });
    // Six digits are a code, and an ID with letters is an ID.
    expect(r.message({ type: 'x', code: '123456', id: 'item_0000001a' })).toEqual({
      type: 'x',
      code: '123456',
      id: 'item_0000001a',
    });
  });
});

describe('Redactor: the trunk, names and SIP headers (privacy item 5)', () => {
  it('replaces the localized trunk domain and the bare trunk label, and no longer word', () => {
    const r = redactor();
    expect(r.text('sips:phase0-ab12cd34.pstn.ashburn.twilio.com:5061')).toBe('sips:<P0_TRUNK_DOMAIN>:5061');
    expect(r.text('PHASE0-AB12CD34.PSTN.UMATILLA.TWILIO.COM')).toBe('<P0_TRUNK_DOMAIN>');
    expect(r.text('{"friendly_name":"phase0-ab12cd34"}')).toBe('{"friendly_name":"<P0_TRUNK_DOMAIN>"}');
    expect(r.text(TRUNK_DOMAIN)).toBe('<P0_TRUNK_DOMAIN>');
    for (const other of ['phase0-ab12cd345', 'xphase0-ab12cd34', 'my-phase0-ab12cd34'])
      expect(r.text(other)).toBe(other);
    const once = r.text('phase0-ab12cd34 at phase0-ab12cd34.pstn.dublin.twilio.com');
    expect(once).toBe('<P0_TRUNK_DOMAIN> at <P0_TRUNK_DOMAIN>');
    expect(r.text(once)).toBe(once);
  });

  it('masks a name under any spelling of its key', () => {
    const r = redactor();
    expect(
      r.value({ callerName: 'SMITH JOHN', CALLER_NAME: 'SMITH JOHN', first_name: 'John', lastName: 'Smith' }),
    ).toEqual({ callerName: 'xxxxx xxxx', CALLER_NAME: 'xxxxx xxxx', first_name: 'xxxx', lastName: 'xxxxx' });
    expect(r.body('callername=SMITH+JOHN&friendly_name=phase0', 'application/x-www-form-urlencoded')).toBe(
      'callername=xxxxx+xxxx&friendly_name=phase0',
    );
    // What was keyed in: `#` and `*` are keys too.
    expect(r.body('Digits=12%23*', 'application/x-www-form-urlencoded')).toBe('Digits=xxxx');
  });

  it('masks the value of a SIP header it does not know, and keeps the structural ones', () => {
    const r = redactor();
    const out = r.value({
      sip_headers: [
        { name: 'X-Caller', value: 'John Smith' },
        { name: 'User-to-User', value: '6505550194' },
        { name: 'X-Anything', value: 'abc 123' },
        { name: 'Call-ID', value: 'abc123@10.0.0.1' },
        { name: 'CSeq', value: '1 INVITE' },
        { name: 'X-DR-Task', value: 'task_phase0_1a2b3c4d' },
        { name: 'x-twilio-callsid', value: 'CAffffffffffffffffffffffffffffffff' },
        { name: 'Content-Length', value: '4155550190' },
        { name: 'Authorization', value: 'Digest abc' },
      ],
    }) as { sip_headers: Array<{ name: string; value: string }> };
    expect(out.sip_headers.map((header) => header.value)).toEqual([
      'xxxx xxxxx',
      'xxxxxxxxxx',
      'xxx xxx',
      'abc123@10.0.0.1',
      '1 INVITE',
      'task_phase0_1a2b3c4d',
      r.text('CAffffffffffffffffffffffffffffffff'),
      '4155550190',
      REDACTED,
    ]);
    expect(out.sip_headers.map((header) => header.name)).toContain('User-to-User');
  });

  it('keeps the shape of an address header, with the number and the display name replaced', () => {
    const r = redactor();
    const headers = [
      { name: 'From', value: 'JOHN SMITH <sip:6505550195@h>;tag=1' },
      { name: 'Contact', value: '<sip:6505550196@192.0.2.4:5060>' },
      { name: 'P-Asserted-Identity', value: '6505550197' },
      { name: 'Remote-Party-ID', value: '"JANE" <sip:+16505550198@h>;party=calling' },
      { name: 'Diversion', value: '<sip:x@h>;reason=unconditional;n=6505550199' },
    ];
    const out = JSON.stringify(r.value({ sip_headers: headers }));
    for (const real of ['6505550195', '6505550196', '6505550197', '6505550198', '6505550199', 'JOHN', 'JANE'])
      expect(out.includes(real)).toBe(false);
    expect(out).toMatch(/"xxxx xxxxx <sip:65055501[0-9]{2}@h>;tag=1"/);
    expect(out).toMatch(/"<sip:65055501[0-9]{2}@192\.0\.2\.4:5060>"/);
    expect(out).toMatch(/;reason=unconditional;n=65055501[0-9]{2}"/);
    // With transcripts kept the sideband treats a header the same way; without, it masks the lot.
    const kept = redactor({ keepTranscripts: true }).message({
      type: 'x',
      sip_headers: [
        { name: 'X-Caller', value: 'John Smith' },
        { name: 'X-DR-Task', value: 'task_phase0_1a2b3c4d' },
      ],
    });
    expect(kept).toEqual({
      type: 'x',
      sip_headers: [
        { name: 'X-Caller', value: 'xxxx xxxxx' },
        { name: 'X-DR-Task', value: 'task_phase0_1a2b3c4d' },
      ],
    });
  });
});

describe('Redactor: national numbers nobody has seen in another form (privacy item 4)', () => {
  it('replaces a standalone run of 10 digits, or 11 that start with 1, in a Twilio SIP header parameter', () => {
    const r = redactor();
    const out = r.body(
      'DialSipHeader_Diversion=16505550193&SipHeader_Call-ID=6505550192&SipHeader_User-to-User=6505550194&SipHeader_Via=z9hG4bK6505550191&Timestamp=1765175468',
      'application/x-www-form-urlencoded',
    );
    const params = new URLSearchParams(out);
    expect(params.get('DialSipHeader_Diversion')).toMatch(/^165055501[0-9]{2}$/);
    expect(params.get('DialSipHeader_Diversion')).not.toBe('16505550193');
    expect(params.get('SipHeader_Call-ID')).toMatch(/^65055501[0-9]{2}$/);
    expect(params.get('SipHeader_Call-ID')).not.toBe('6505550192');
    // A header this file does not know is masked whole.
    expect(params.get('SipHeader_User-to-User')).toBe('xxxxxxxxxx');
    // Inside a token the same digits are not a number, and neither are 10 digits under any other name.
    expect(params.get('SipHeader_Via')).toBe('z9hG4bK6505550191');
    expect(params.get('Timestamp')).toBe('1765175468');
    expect(r.body(out, 'application/x-www-form-urlencoded')).toBe(out);
  });

  it('replaces the bare digits in TwiML <Number>, <Dial> and callerId, and no other digits there', () => {
    const r = redactor();
    const twiml =
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>1765175468</Say>' +
      '<Dial callerId="6505550196" timeLimit="60"><Number statusCallback="https://x.example/s"> 6505550197 </Number></Dial>' +
      '<Dial timeout="15">16505550198</Dial></Response>';
    const out = r.body(twiml, 'text/xml');
    for (const real of ['6505550196', '6505550197', '6505550198']) expect(out.includes(real)).toBe(false);
    expect(out).toMatch(/<Dial callerId="65055501[0-9]{2}" timeLimit="60">/);
    expect(out).toMatch(/<Number statusCallback="https:\/\/x\.example\/s"> 65055501[0-9]{2} <\/Number>/);
    expect(out).toMatch(/<Dial timeout="15">165055501[0-9]{2}<\/Dial>/);
    expect(out).toContain('<Say>1765175468</Say>');
    expect(out).toContain('timeLimit="60"');
    // Read as TwiML by its first tag when the content type does not say XML.
    expect(r.body('<Response><Dial>6505550197</Dial></Response>', undefined)).not.toContain('6505550197');
    expect(r.body(out, 'text/xml')).toBe(out);
  });

  it('leaves a standalone run of 10 digits anywhere else alone, because epoch seconds are 10 digits too', () => {
    const r = redactor();
    for (const text of ['at 1765175468', '{"created_at":"1765175468","national":"6505550192"}', 'x=6505550192'])
      expect(r.text(text)).toBe(text);
  });
});

describe('Redactor: a known number inside a longer token (privacy item 9)', () => {
  it('leaves the digits of a known number alone inside a run of letters and digits', () => {
    const r = redactor();
    const keep = [
      'sha 4155550190abcdef',
      'branch=z9hG4bK4155550190',
      'content-length: 4155550190',
      'Content-Length=4155550190',
      'x4155550190',
      '04155550190',
    ];
    for (const text of keep) expect(r.text(text)).toBe(text);
    expect(r.headers({ 'Content-Length': '4155550190' })).toEqual({ 'content-length': '4155550190' });
  });

  it('still replaces it between characters that are not letters or digits', () => {
    const r = redactor();
    const national = r.text(OURS).slice(2);
    expect(national).not.toBe('4155550190');
    const cases: Array<[string, string]> = [
      ['4155550190', national],
      ['"4155550190"', `"${national}"`],
      ['%224155550190%22', `%22${national}%22`],
      ['_4155550190_', `_${national}_`],
      ['id-4155550190-x', `id-${national}-x`],
      ['x 4155550190.', `x ${national}.`],
      ['(415) 555-0190', national],
      ['sip%253A4155550190%2540h', `sip%253A${national}%2540h`],
    ];
    for (const [text, expected] of cases) expect(r.text(text)).toBe(expected);
  });
});

describe('Redactor: secrets in other forms (privacy items 8 and 10)', () => {
  it('removes a webhook secret written without its whsec_ prefix', () => {
    const r = redactor();
    expect(r.text(`key ${WEBHOOK_KEY} end`)).toBe('key <redacted:OPENAI_WEBHOOK_SECRET> end');
    expect(r.text(`whsec_${WEBHOOK_KEY}`)).toBe('<redacted:OPENAI_WEBHOOK_SECRET>');
    expect(r.secretsOnly().text(`key ${WEBHOOK_KEY}`)).toBe('key <redacted:OPENAI_WEBHOOK_SECRET>');
    expect(r.value({ note: WEBHOOK_KEY })).toEqual({ note: '<redacted:OPENAI_WEBHOOK_SECRET>' });
  });

  it('removes a password that was JSON-escaped twice', () => {
    const r = redactor();
    const twice = JSON.stringify(JSON.stringify({ p: PASSWORD }));
    expect(r.text(twice)).not.toContain('Passw0rd');
    expect(r.text(twice)).toContain('<redacted:P0_TRUNK_PASSWORD>');
    expect(r.secretsOnly().text(twice)).not.toContain('Passw0rd');
  });
});
