// The DOCX depth check (QUESTIONS.md Q23) reads nesting without building a tree. It must count
// exactly what an XML parser would: start tags, not empty ones, and nothing inside comments, CDATA,
// processing instructions or quoted attribute values.

import { describe, expect, it } from '@devresponse/voice-testing';
import { nestsDeeperThan } from '../src/child/docx.ts';
import { XML_MAX_DEPTH } from '../src/limits.ts';

describe('nestsDeeperThan (QUESTIONS.md Q23)', () => {
  it('counts start tags and not empty elements', () => {
    expect(nestsDeeperThan('<a><b><c/></b></a>', 2)).toBe(false);
    expect(nestsDeeperThan('<a><b><c></c></b></a>', 2)).toBe(true);
    expect(nestsDeeperThan('<a/><b/><c/>', 1)).toBe(false);
    expect(nestsDeeperThan('<a><b></b><b></b><b></b></a>', 2)).toBe(false);
  });

  it('skips comments, CDATA, processing instructions and quoted attribute values', () => {
    const xml =
      '<?xml version="1.0" standalone="yes"?><a x="1>2" y=\'<b><c>\'><!-- <b><c><d> --><![CDATA[<e><f>]]><?pi <g>?></a>';
    expect(nestsDeeperThan(xml, 1)).toBe(false);
    expect(nestsDeeperThan(`<r>${xml}</r>`, 1)).toBe(true);
  });

  it('allows a Word document of ordinary depth and refuses one past the limit', () => {
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    const word = (levels: number): string =>
      `<?xml version="1.0"?><w:document ${W}><w:body>${'<w:sdt><w:sdtContent>'.repeat(levels)}<w:p><w:r><w:t xml:space="preserve">a &gt; b</w:t></w:r></w:p>${'</w:sdtContent></w:sdt>'.repeat(levels)}</w:body></w:document>`;
    // document, body, then two per level, then p, r, t.
    const levels = (XML_MAX_DEPTH - 5) / 2;
    expect(nestsDeeperThan(word(Math.floor(levels)), XML_MAX_DEPTH)).toBe(false);
    expect(nestsDeeperThan(word(Math.floor(levels) + 1), XML_MAX_DEPTH)).toBe(true);
  });

  it('reads an unterminated tag or comment without throwing', () => {
    expect(nestsDeeperThan('<a><b', 5)).toBe(false);
    expect(nestsDeeperThan('<a><!-- <b><c>', 1)).toBe(false);
  });
});
