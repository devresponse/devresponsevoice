// The DOCX shape check (QUESTIONS.md Q23) reads nesting without building a tree. It must never count
// fewer levels than a parser builds, so it reads well-formed XML only and refuses the rest: the
// parsers that read DOCX parts each recover from broken XML their own way.

import { describe, expect, it } from '@devresponse/voice-testing';
import { xmlShape } from '../src/child/docx.ts';
import { XML_MAX_DEPTH } from '../src/limits.ts';

describe('xmlShape (QUESTIONS.md Q23)', () => {
  it('counts open elements and not empty ones', () => {
    expect(xmlShape('<a><b><c/></b></a>', 2)).toBe('ok');
    expect(xmlShape('<a><b><c></c></b></a>', 2)).toBe('too_deep');
    expect(xmlShape('<a/><b/><c/>', 1)).toBe('ok');
    expect(xmlShape('<a><b></b><b></b><b></b></a>', 2)).toBe('ok');
  });

  it('skips comments, CDATA, processing instructions and quoted attribute values', () => {
    const xml =
      '<?xml version="1.0" standalone="yes"?><a x="1>2" y=\'<b><c>\'><!-- <b><c><d> --><![CDATA[<e><f>]]><?pi <g>?></a>';
    expect(xmlShape(xml, 1)).toBe('ok');
    expect(xmlShape(`<r>${xml}</r>`, 1)).toBe('too_deep');
  });

  it('allows a Word document of ordinary depth and refuses one past the limit', () => {
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    const word = (levels: number): string =>
      `<?xml version="1.0"?><w:document ${W}><w:body>${'<w:sdt><w:sdtContent>'.repeat(levels)}<w:p><w:r><w:t xml:space="preserve">a &gt; b</w:t></w:r></w:p>${'</w:sdtContent></w:sdt>'.repeat(levels)}</w:body></w:document>`;
    // document, body, then two per level, then p, r, t.
    const levels = (XML_MAX_DEPTH - 5) / 2;
    expect(xmlShape(word(Math.floor(levels)), XML_MAX_DEPTH)).toBe('ok');
    expect(xmlShape(word(Math.floor(levels) + 1), XML_MAX_DEPTH)).toBe('too_deep');
  });

  it('reads names, attributes and white space as XML allows them', () => {
    expect(xmlShape('<w:p w:rsidR="00A1"\n\tw:rsidRDefault = \'00A1\' ><w:r/></w:p\r\n>', 5)).toBe('ok');
    expect(xmlShape('<ü:straße xmlns:ü="urn:x" ü:größe="1"/>', 5)).toBe('ok');
    expect(xmlShape('<名前><_x-1.y·z>テキスト</_x-1.y·z></名前>', 5)).toBe('ok');
    expect(xmlShape('﻿  <a />  ', 5)).toBe('ok');
  });

  it("refuses end tags that close nothing, which mammoth's xmldom skips and nests on", () => {
    // xmldom 0.8 ignores </zz> and nests the <b>s inside the <a>s: 41 levels, where counting every
    // end tag as a close gave 21.
    const stray = `<r>${'<a>'.repeat(20)}${'</zz>'.repeat(20)}${'<b>'.repeat(20)}${'</b>'.repeat(20)}${'</a>'.repeat(20)}</r>`;
    expect(xmlShape(stray, 30)).toBe('not_well_formed');
    // Rounds of 500 opens and 500 stray closes: as deep as a file likes, the old count never past 501.
    const rounds = `<r>${`${'<a>'.repeat(500)}${'</zz>'.repeat(500)}`.repeat(4)}${'</a>'.repeat(2000)}</r>`;
    expect(xmlShape(rounds, XML_MAX_DEPTH)).toBe('not_well_formed');
    expect(xmlShape('<a><b></a></b>', 5)).toBe('not_well_formed');
    expect(xmlShape('<a></A>', 5)).toBe('not_well_formed');
    expect(xmlShape('</a><a/>', 5)).toBe('not_well_formed');
    expect(xmlShape('<a></a b>', 5)).toBe('not_well_formed');
    expect(xmlShape('<a></>', 5)).toBe('not_well_formed');
    expect(xmlShape('<ab></a>', 5)).toBe('not_well_formed');
  });

  it('ends a processing instruction at ?>, where every parser ends it', () => {
    // Each <a> stays open: its end tag is the instruction's data. Ending at the first '>' counted 1.
    const hidden = `<r>${'<a><?x > </a> ?>'.repeat(20)}${'</a>'.repeat(20)}</r>`;
    expect(xmlShape(hidden, 10)).toBe('too_deep');
    expect(xmlShape(hidden, 21)).toBe('ok');
    expect(xmlShape('<r><?></r>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r><??></r>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r><?x </r>', 5)).toBe('not_well_formed');
  });

  it("refuses markup mammoth's xmldom reads its own way", () => {
    // '<!x' is text to xmldom 0.8, which then reads the <a> after it.
    expect(xmlShape('<r><!x <a></a></r>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r><!-x <a></a></r>', 5)).toBe('not_well_formed');
    // An unterminated CDATA or comment: xmldom 0.8 reads on past an unterminated CDATA.
    expect(xmlShape('<r><![CDATA[<a><a></a></a></r>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r><!-- <a></a></r>', 5)).toBe('not_well_formed');
    // Attributes without a value, a quote, or the white space before them; '/' apart from '>'.
    expect(xmlShape('<r><a checked /></a></r>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r a=1/>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r a="1"b="2"/>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r a="1/>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r/ >', 5)).toBe('not_well_formed');
    // Names XML doesn't allow, or white space xmldom reads but XML doesn't have.
    expect(xmlShape('<1/>', 5)).toBe('not_well_formed');
    expect(xmlShape('<a:b:c/>', 5)).toBe('not_well_formed');
    expect(xmlShape('< a/>', 5)).toBe('not_well_formed');
    expect(xmlShape('<a\u0080b="1"/>', 5)).toBe('not_well_formed');
    expect(xmlShape('<a\u0001/>', 5)).toBe('not_well_formed');
    // Unterminated, or elements still open at the end.
    expect(xmlShape('<a><b', 5)).toBe('not_well_formed');
    expect(xmlShape('<a><b></b>', 5)).toBe('not_well_formed');
  });

  it('refuses script and textarea elements, whose content xmldom 0.8 reads as raw text', () => {
    // In the XHTML namespace mammoth's xmldom ends the script at the </script> inside the CDATA and
    // reads the <a>s after it as elements.
    const XHTML = 'xmlns="http://www.w3.org/1999/xhtml"';
    expect(xmlShape(`<r><script ${XHTML}><![CDATA[</script><a><a>]]></script></r>`, 5)).toBe('not_well_formed');
    expect(xmlShape('<r><TextArea/></r>', 5)).toBe('not_well_formed');
    expect(xmlShape('<r><h:script xmlns:h="http://www.w3.org/1999/xhtml"/><scripts/></r>', 5)).toBe('ok');
  });
});
