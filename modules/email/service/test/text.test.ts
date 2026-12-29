// The mail text helpers (src/text.ts): addresses, subjects, Message-IDs, References, previews and the
// text of an HTML body.

import { describe, expect, it } from '@devresponse/voice-testing';
import {
  addressesOf,
  formatMailbox,
  htmlToText,
  localPartOf,
  messageIdsOf,
  normalizeAddress,
  normalizeMessageId,
  normalizeSubject,
  parseMailbox,
  preview,
  REFERENCES_MAX,
  referencesAfter,
  replySubject,
} from '../src/text.ts';

describe('addresses', () => {
  it('reads addresses and display names, in lower case', () => {
    expect(normalizeAddress(' Ana@Example.COM ')).toBe('ana@example.com');
    expect(normalizeAddress('ana@example')).toBeNull();
    expect(normalizeAddress('a b@example.com')).toBeNull();
    expect(parseMailbox('"Silva, Ana" <Ana@Example.com>')).toEqual({ address: 'ana@example.com', name: 'Silva, Ana' });
    expect(parseMailbox('Bo <bo@example.com>')).toEqual({ address: 'bo@example.com', name: 'Bo' });
    expect(parseMailbox('bo@example.com')).toEqual({ address: 'bo@example.com', name: null });
    expect(parseMailbox('Bo <not an address>')).toBeNull();
    expect(addressesOf(['a@x.com', 'A <A@x.com>', 'junk', 'b@x.com'])).toEqual(['a@x.com', 'b@x.com']);
  });

  it('writes a sender, quoting a name that needs it', () => {
    expect(formatMailbox('hello@x.com', 'Maple Dental')).toBe('Maple Dental <hello@x.com>');
    expect(formatMailbox('hello@x.com', 'Silva, Ana')).toBe('"Silva, Ana" <hello@x.com>');
    expect(formatMailbox('hello@x.com', 'Bad\r\nHeader: x')).toBe('"Bad Header: x" <hello@x.com>');
    expect(formatMailbox('hello@x.com', null)).toBe('hello@x.com');
  });
});

describe('subjects', () => {
  it('matches a thread by its subject without reply prefixes, and answers with one Re:', () => {
    expect(normalizeSubject('Re: RE: Fwd:  Your   Visit')).toBe('your visit');
    expect(normalizeSubject('AW: Termin')).toBe('termin');
    expect(normalizeSubject('Re[2]: Invoice')).toBe('invoice');
    expect(normalizeSubject(null)).toBe('');
    expect(replySubject('Re: Your visit')).toBe('Re: Your visit');
    expect(replySubject('Your visit')).toBe('Re: Your visit');
    expect(replySubject(null)).toBe('Re:');
  });
});

describe('Message-IDs', () => {
  it('reads Message-IDs from headers, each once', () => {
    expect(normalizeMessageId(' abc@x.com ')).toBe('<abc@x.com>');
    expect(normalizeMessageId('<a<b@x>')).toBeNull();
    expect(messageIdsOf('<a@x> <b@x>\r\n <a@x>')).toEqual(['<a@x>', '<b@x>']);
    expect(messageIdsOf(['<a@x>', 'c@x'])).toEqual(['<a@x>', '<c@x>']);
    expect(messageIdsOf(null)).toEqual([]);
    expect(localPartOf('<0100018c-abc@email.amazonses.com>')).toBe('0100018c-abc');
  });

  it('writes References as the parent’s then its Message-ID, keeping the first and the latest', () => {
    expect(referencesAfter({ references: ['<r@x>'], messageId: '<p@x>' })).toEqual(['<r@x>', '<p@x>']);
    const long = Array.from({ length: 30 }, (_, i) => `<${i}@x>`);
    const out = referencesAfter({ references: long, messageId: '<p@x>' });
    expect(out).toHaveLength(REFERENCES_MAX);
    expect(out[0]).toBe('<0@x>');
    expect(out.at(-1)).toBe('<p@x>');
  });
});

describe('text', () => {
  it('previews the first characters, whole code points', () => {
    expect(preview('  a\n\nb  ')).toBe('a b');
    expect(preview('😀'.repeat(300))).toBe('😀'.repeat(280));
  });

  it('reads the text of an HTML body', () => {
    expect(
      htmlToText(
        '<html><head><title>T</title></head><style>p{}</style><p>Hi &amp; welcome</p><div>Line&nbsp;2<br>3 &#8364; &#x41;</div><script>x()</script>',
      ),
    ).toBe('Hi & welcome\nLine 2\n3 € A');
  });

  it('keeps no tag from broken or nested markup, and stays fast on any text (CodeQL)', () => {
    expect(htmlToText('<scr<script>x()</script>ipt>alert(1)')).not.toContain('<');
    expect(htmlToText('a &lt; b, <SCRIPT type="x">bad()</Script >ok')).toBe('a < b, ok');
    expect(htmlToText('<<b>script>x')).toBe('scriptx');
    expect(htmlToText('<head>never closed')).toBe('');
    const started = performance.now();
    htmlToText('<head'.repeat(50_000));
    htmlToText(`re${'\t'.repeat(50_000)}`);
    normalizeSubject(`re${'\t'.repeat(50_000)}x`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
