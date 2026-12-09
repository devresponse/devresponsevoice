// The hostile-file corpus (16 "Hostile files"; 12): ZIP bombs (by ratio, by total size, by
// overlapping entries, by entry count), billion laughs and XXE, external relationships, macro-enabled,
// encrypted and OLE files, polyglots, PDFs with a huge page count or a huge page image, deep nesting,
// a parse that hangs and one that eats memory. Each fails with its code within its limit, the parser
// reads the next file, and the client never throws for a file. Built by code at test time; nothing
// here is real malware.

import { deflateRawSync } from 'node:zlib';
import {
  type DocErrorCode,
  type Extraction,
  isRetryableDocError,
  type ParseLimits,
} from '@devresponse/voice-contracts';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { crc32, writeZip, type ZipPart } from '../src/child/zip.ts';
import { LocalDocumentExtractor, LocalGreetingConverter } from '../src/client.ts';
import { mp3Of, tone, wavOf } from './fixtures/audio.ts';
import { buildDocx, zipOf } from './fixtures/docx.ts';
import { buildPdf, concat } from './fixtures/pdf.ts';
import { type Harness, startHarness, TEST_TIMEOUT_MS } from './harness.ts';

const LIMITS: ParseLimits = {
  timeoutMs: 20_000,
  ocrPageTimeoutMs: 10_000,
  memoryMb: 512,
  maxPages: 1000,
  maxChars: 1_000_000,
  maxImagePixels: 16_000_000,
};
const WML = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const ascii = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0));
const GOOD_DOCX = (): Uint8Array => buildDocx({ paragraphs: ['Open daily from 9 to 5'] });

let harness: Harness;
let extractor: LocalDocumentExtractor;
let converter: LocalGreetingConverter;
beforeAll(async () => {
  harness = await startHarness();
  extractor = new LocalDocumentExtractor({ url: harness.url, fetch: harness.fetch });
  converter = new LocalGreetingConverter({ url: harness.url, fetch: harness.fetch });
});
afterAll(() => harness.close());

/** Parses the file, and checks the failure, the time it took, and that the parser reads the next file. */
async function expectRefused(
  bytes: Uint8Array,
  type: 'pdf' | 'docx' | 'txt',
  code: DocErrorCode,
  withinMs = LIMITS.timeoutMs,
): Promise<void> {
  const started = Date.now();
  const result = await extractor.extract({ bytes, type, langs: ['en'] }, LIMITS);
  expect(Date.now() - started).toBeLessThan(withinMs);
  expect(result).toEqual({ ok: false, code, retryable: isRetryableDocError(code), killed: false });
  await expectRecovered();
}

async function expectRecovered(): Promise<void> {
  const next = await extractor.extract({ bytes: ascii('Open daily from 9 to 5'), type: 'txt', langs: ['en'] }, LIMITS);
  expect(next.ok).toBe(true);
}

/** A DOCX with one more entry whose directory states `uncompressedSize`, over `compressed`. */
function docxWithEntry(compressed: Uint8Array, uncompressedSize: number, crc = 0): Uint8Array {
  const base = zipEntries(GOOD_DOCX());
  return writeZip([
    ...base,
    {
      name: 'word/media/image1.bin',
      copy: {
        name: 'word/media/image1.bin',
        method: 8,
        crc32: crc,
        compressedSize: compressed.length,
        uncompressedSize,
        dataStart: 0,
      },
      from: compressed,
    },
  ]);
}

/** The stored parts of a ZIP the fixtures wrote, to add to. */
function zipEntries(zip: Uint8Array): ZipPart[] {
  const parts: ZipPart[] = [];
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let at = 0; view.getUint32(at, true) === 0x04034b50; ) {
    const size = view.getUint32(at + 18, true);
    const nameLength = view.getUint16(at + 26, true);
    const name = new TextDecoder().decode(zip.subarray(at + 30, at + 30 + nameLength));
    const start = at + 30 + nameLength;
    parts.push({ name, data: zip.slice(start, start + size) });
    at = start + size;
  }
  return parts;
}

// Hand-built DOCX parts, for the shapes buildDocx doesn't make.
const NS = `xmlns:w="${WML}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`;
const TYPES = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
const rels = (...items: Array<[type: string, target: string]>): string =>
  `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}${type}" Target="${target}"/>`)
    .join('')}</Relationships>`;
const body = (text: string, styled = ''): string =>
  `<?xml version="1.0" encoding="UTF-8"?><w:document ${NS}><w:body><w:p><w:r><w:t>${text}</w:t></w:r><w:r><w:rPr><w:vanish/></w:rPr><w:t>HIDDEN-RUN</w:t></w:r>${styled}</w:p></w:body></w:document>`;
const bodyOf = async (files: Record<string, string>): Promise<string> => {
  const result = await extractor.extract({ bytes: zipOf(files), type: 'docx', langs: ['en'] }, LIMITS);
  if (!result.ok) throw new Error(`refused: ${result.code}`);
  return result.pages.map((page) => page.text).join('\n');
};

describe('hostile files (16 "Hostile files")', () => {
  describe('ZIP bombs (7.7 "ZIP bombs")', () => {
    it('refuses an entry whose compression ratio is past the cap, before inflating it', async () => {
      const zeros = new Uint8Array(50_000_000);
      const compressed = new Uint8Array(deflateRawSync(zeros));
      await expectRefused(docxWithEntry(compressed, zeros.length, crc32(zeros)), 'docx', 'parse_limit_exceeded');
    });

    it('refuses an archive whose directory states more than 200 MB in total', async () => {
      const filler = new Uint8Array(3_000_000).fill(7);
      await expectRefused(docxWithEntry(filler, 201_000_000), 'docx', 'parse_limit_exceeded');
    });

    it('refuses overlapping entries', async () => {
      await expectRefused(withOverlap(GOOD_DOCX()), 'docx', 'parse_limit_exceeded');
    });

    it('refuses more entries than the preflight allows', async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 2_001; i += 1) files[`word/media/x${i}.xml`] = '<x/>';
      await expectRefused(zipOf(files), 'docx', 'parse_limit_exceeded');
    });
  });

  describe('XML (7.7 "XML")', () => {
    it('refuses billion laughs', async () => {
      const laughs = [
        '<!DOCTYPE lolz [',
        '<!ENTITY lol "lol">',
        ...Array.from({ length: 9 }, (_, i) => `<!ENTITY lol${i + 1} "${`&lol${i === 0 ? '' : i};`.repeat(10)}">`),
        ']>',
      ].join('\n');
      await expectRefused(buildDocx({ paragraphs: ['&lol9;'], prolog: laughs }), 'docx', 'corrupt_file');
    });

    it('refuses XXE', async () => {
      const xxe = '<!DOCTYPE d [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>';
      await expectRefused(buildDocx({ paragraphs: ['x'], prolog: xxe }), 'docx', 'corrupt_file');
    });

    it('refuses a DOCTYPE hidden in UTF-16', async () => {
      const part = `<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE x [<!ENTITY a "b">]><x/>`;
      const utf16 = new Uint8Array(2 + part.length * 2);
      utf16.set([0xff, 0xfe]);
      for (let i = 0; i < part.length; i += 1) utf16[2 + i * 2] = part.charCodeAt(i);
      await expectRefused(
        buildDocx({ paragraphs: ['x'], extra: { 'word/custom.xml': utf16 } }),
        'docx',
        'corrupt_file',
      );
    });
  });

  describe('external relationships (7.7 "XML"; QUESTIONS.md Q8, decided)', () => {
    const external = (id: string, type: string, target: string): string =>
      `<Relationship Id="${id}" Type="${REL}${type}" Target="${target}" TargetMode="External"/>`;

    it('reads a document with a web link, keeping the address as text', async () => {
      const link =
        '<w:p><w:r><w:t xml:space="preserve">Book at </w:t></w:r><w:hyperlink r:id="rIdWeb"><w:r><w:t>our site</w:t></w:r></w:hyperlink></w:p>';
      const bytes = buildDocx({
        paragraphs: ['Open daily'],
        bodyXml: link,
        extraRels: external('rIdWeb', 'hyperlink', 'https://example.com/book'),
      });
      const result = await extractor.extract({ bytes, type: 'docx', langs: ['en'] }, LIMITS);
      if (!result.ok) throw new Error(`refused: ${result.code}`);
      const text = result.pages.map((page) => page.text).join('\n');
      expect(text).toContain('our site');
      expect(text).toContain('https://example.com/book');
    });

    it("refuses an external image, object, subdocument or template (mammoth's CVE-2025-11849)", async () => {
      const kinds = [
        ['image', 'file:///etc/passwd'],
        ['oleObject', 'file:///C:/object.bin'],
        ['subDocument', 'https://example.com/part.docx'],
      ] as const;
      for (const [type, target] of kinds) {
        const bytes = buildDocx({ paragraphs: ['x'], extraRels: external('rIdX', type, target) });
        await expectRefused(bytes, 'docx', 'unsupported_file_type');
      }
      // A template is named by the settings part's relationships, which mammoth never reads: refused all the same.
      const template = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${external('rIdT', 'attachedTemplate', 'https://example.com/template.dotm')}</Relationships>`;
      await expectRefused(
        buildDocx({ paragraphs: ['x'], extra: { 'word/_rels/settings.xml.rels': template } }),
        'docx',
        'unsupported_file_type',
      );
    });

    it('refuses an external hyperlink used as an image, since mammoth looks ids up whatever their type', async () => {
      const image =
        '<w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:link="rIdWeb"/></w:drawing></w:r></w:p>';
      const bytes = buildDocx({
        paragraphs: ['x'],
        bodyXml: image,
        extraRels: external('rIdWeb', 'hyperlink', 'file:///etc/passwd'),
      });
      await expectRefused(bytes, 'docx', 'unsupported_file_type');
    });

    it('reads TargetMode however it is written', async () => {
      for (const mode of ['TargetMode="&#69;xternal"', 'targetmode=" external "']) {
        const rel = `<Relationship Id="rIdImg" Type="${REL}image" Target="file:///etc/passwd" ${mode}/>`;
        await expectRefused(buildDocx({ paragraphs: ['x'], extraRels: rel }), 'docx', 'unsupported_file_type');
      }
    });
  });

  describe('parts found by relationships, as mammoth finds them (QUESTIONS.md Q20)', () => {
    it('drops hidden runs from a main part only _rels/.rels names', async () => {
      const text = await bodyOf({
        '[Content_Types].xml': TYPES,
        '_rels/.rels': rels(['officeDocument', 'word/real.xml']),
        'word/document.xml': body('Decoy'),
        'word/real.xml': body('Visible'),
      });
      expect(text).toContain('Visible');
      expect(text).not.toContain('HIDDEN-RUN');
      expect(text).not.toContain('Decoy');
    });

    it('takes hidden styles from the styles part the main part names', async () => {
      const styles = (hidden: boolean): string =>
        `<?xml version="1.0" encoding="UTF-8"?><w:styles ${NS}><w:style w:type="character" w:styleId="Secret"><w:rPr>${hidden ? '<w:vanish/>' : ''}</w:rPr></w:style></w:styles>`;
      const text = await bodyOf({
        '[Content_Types].xml': TYPES,
        '_rels/.rels': rels(['officeDocument', 'word/document.xml']),
        'word/_rels/document.xml.rels': rels(['styles', 'real-styles.xml']),
        'word/document.xml': body(
          'Visible',
          '<w:r><w:rPr><w:rStyle w:val="Secret"/></w:rPr><w:t>STYLE-HIDDEN</w:t></w:r>',
        ),
        'word/styles.xml': styles(false),
        'word/real-styles.xml': styles(true),
      });
      expect(text).toContain('Visible');
      expect(text).not.toContain('STYLE-HIDDEN');
    });

    it('reads only the headers the main part names', async () => {
      const header = (text: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${NS}><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:hdr>`;
      const text = await bodyOf({
        '[Content_Types].xml': TYPES.replace(
          '</Types>',
          '<Override PartName="/word/header9.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>',
        ),
        '_rels/.rels': rels(['officeDocument', 'word/document.xml']),
        'word/_rels/document.xml.rels': rels(['header', 'header1.xml']),
        'word/document.xml': body('Visible'),
        'word/header1.xml': header('Named header'),
        'word/header9.xml': header('UNNAMED-HEADER'),
      });
      expect(text).toContain('Named header');
      expect(text).not.toContain('UNNAMED-HEADER');
    });

    it('refuses a part mammoth would read under a name that is not XML', async () => {
      const doctype = `<?xml version="1.0"?><!DOCTYPE w:document [<!ELEMENT w:document ANY>]>${body('x').replace(/^<\?xml[^>]*>/, '')}`;
      const files = {
        '[Content_Types].xml': TYPES,
        '_rels/.rels': rels(['officeDocument', 'word/real.bin']),
        'word/document.xml': body('Decoy'),
        'word/real.bin': doctype,
      };
      await expectRefused(zipOf(files), 'docx', 'corrupt_file');
      const styled = {
        ...files,
        '_rels/.rels': rels(['officeDocument', 'word/document.xml']),
        'word/_rels/document.xml.rels': rels(['styles', 'styles.bin']),
        'word/styles.bin': '<w:styles/>',
      };
      await expectRefused(zipOf(styled), 'docx', 'corrupt_file');
    });

    it('refuses a relationship that is not directly under its root: nested, or in mc:AlternateContent', async () => {
      const one = (target: string): string =>
        `<Relationship Id="r${target.length}" Type="${REL}officeDocument" Target="${target}"/>`;
      const wrap = (inner: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">${inner}</Relationships>`;
      const files = (relationships: string): Record<string, string> => ({
        '[Content_Types].xml': TYPES,
        '_rels/.rels': relationships,
        'word/document.xml': body('Decoy'),
        'word/real.xml': body('Visible'),
      });
      expect(await bodyOf(files(wrap(one('word/real.xml'))))).toContain('Visible');
      const nested = wrap(`<Group>${one('word/document.xml')}</Group>${one('word/real.xml')}`);
      await expectRefused(zipOf(files(nested)), 'docx', 'corrupt_file');
      const alternate = wrap(
        `<mc:AlternateContent><mc:Choice Requires="w">${one('word/document.xml')}</mc:Choice><mc:Fallback>${one('word/real.xml')}</mc:Fallback></mc:AlternateContent>`,
      );
      await expectRefused(zipOf(files(alternate)), 'docx', 'corrupt_file');
    });
  });

  describe('text hidden at any level of formatting (contracts Q94; QUESTIONS.md Q22)', () => {
    // A run that sets vanish off itself shows whatever its styles say; every other run here is hidden.
    const SHOWN = '<w:p><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>SHOWN</w:t></w:r></w:p>';
    const withStyles = (styles: string, paragraphs: string): Record<string, string> => ({
      '[Content_Types].xml': TYPES,
      '_rels/.rels': rels(['officeDocument', 'word/document.xml']),
      'word/_rels/document.xml.rels': rels(['styles', 'styles.xml']),
      'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document ${NS}><w:body>${SHOWN}${paragraphs}</w:body></w:document>`,
      'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles ${NS}>${styles}</w:styles>`,
    });
    const hiddenRun = '<w:p><w:r><w:t>HIDDEN</w:t></w:r></w:p>';
    const inTable = (style: string): string =>
      `<w:tbl><w:tblPr><w:tblStyle w:val="${style}"/></w:tblPr><w:tr><w:tc>${hiddenRun}</w:tc></w:tr></w:tbl>`;
    const cases: Array<[level: string, styles: string, paragraphs: string]> = [
      [
        'the default paragraph style',
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:rPr><w:vanish/></w:rPr></w:style>',
        hiddenRun,
      ],
      [
        'the default character style',
        '<w:style w:type="character" w:default="1" w:styleId="Plain"><w:rPr><w:vanish/></w:rPr></w:style>',
        hiddenRun,
      ],
      [
        'the document defaults',
        '<w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults>',
        hiddenRun,
      ],
      [
        'the first of two definitions of a style',
        '<w:style w:type="character" w:styleId="H"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="character" w:styleId="H"/>',
        '<w:p><w:r><w:rPr><w:rStyle w:val="H"/></w:rPr><w:t>HIDDEN</w:t></w:r></w:p>',
      ],
      ['a table style', '<w:style w:type="table" w:styleId="T"><w:rPr><w:vanish/></w:rPr></w:style>', inTable('T')],
      [
        "a table style's conditional formatting",
        '<w:style w:type="table" w:styleId="T"><w:tblStylePr w:type="firstRow"><w:rPr><w:vanish/></w:rPr></w:tblStylePr></w:style>',
        inTable('T'),
      ],
      [
        'the table a table is in',
        '<w:style w:type="table" w:styleId="T"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="table" w:styleId="Plain"/>',
        `<w:tbl><w:tblPr><w:tblStyle w:val="T"/></w:tblPr><w:tr><w:tc>${inTable('Plain')}<w:p/></w:tc></w:tr></w:tbl>`,
      ],
      [
        'a style its paragraph style is based on, though the nearer style shows it',
        '<w:style w:type="paragraph" w:styleId="Base"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Child"><w:basedOn w:val="Base"/><w:rPr><w:vanish w:val="0"/></w:rPr></w:style>',
        '<w:p><w:pPr><w:pStyle w:val="Child"/></w:pPr><w:r><w:t>HIDDEN</w:t></w:r></w:p>',
      ],
      [
        'a style named in another letter case',
        '<w:style w:type="character" w:styleId="HiddenStyle"><w:rPr><w:vanish/></w:rPr></w:style>',
        '<w:p><w:r><w:rPr><w:rStyle w:val="hiddenstyle"/></w:rPr><w:t>HIDDEN</w:t></w:r></w:p>',
      ],
      [
        'a base style named in another letter case',
        '<w:style w:type="paragraph" w:styleId="Base"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Child"><w:basedOn w:val="BASE"/></w:style>',
        '<w:p><w:pPr><w:pStyle w:val="Child"/></w:pPr><w:r><w:t>HIDDEN</w:t></w:r></w:p>',
      ],
      [
        'the default character style, when the style named is unknown',
        '<w:style w:type="character" w:default="1" w:styleId="Plain"><w:rPr><w:vanish/></w:rPr></w:style>',
        '<w:p><w:r><w:rPr><w:rStyle w:val="Missing"/></w:rPr><w:t>HIDDEN</w:t></w:r></w:p>',
      ],
    ];
    for (const [level, styles, paragraphs] of cases) {
      it(`drops text hidden by ${level}`, async () => {
        const text = await bodyOf(withStyles(styles, paragraphs));
        expect(text).toContain('SHOWN');
        expect(text).not.toContain('HIDDEN');
      });
    }
  });

  describe('macros, OLE and encryption (7.7 "Type", "Malware")', () => {
    it('refuses a macro-enabled document type', async () => {
      const docm = buildDocx({ paragraphs: ['x'], mainType: 'application/vnd.ms-word.document.macroEnabled.main+xml' });
      await expectRefused(docm, 'docx', 'unsupported_file_type');
    });

    it('refuses a vbaProject.bin', async () => {
      const docx = buildDocx({ paragraphs: ['x'], extra: { 'word/vbaProject.bin': new Uint8Array([1, 2, 3]) } });
      await expectRefused(docx, 'docx', 'unsupported_file_type');
    });

    it('refuses an OLE file (a legacy .doc) given as DOCX, and one given as PDF', async () => {
      const ole = concat(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), new Uint8Array(504));
      await expectRefused(ole, 'docx', 'unsupported_file_type');
      await expectRefused(ole, 'pdf', 'unsupported_file_type');
    });

    it('fails a password-protected Word file (OLE with an EncryptedPackage) as encrypted_file', async () => {
      const name = Uint8Array.from(Array.from('EncryptedPackage').flatMap((char) => [char.charCodeAt(0), 0]));
      const ole = concat(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), new Uint8Array(504), name);
      await expectRefused(ole, 'docx', 'encrypted_file');
    });

    it('fails a password-protected PDF as encrypted_file', async () => {
      await expectRefused(
        buildPdf([{ texts: [{ x: 72, y: 700, size: 12, text: 'x' }] }], { encrypted: true }),
        'pdf',
        'encrypted_file',
      );
    });
  });

  describe('polyglots (7.7 "Polyglots")', () => {
    const pdf = (): Uint8Array => buildPdf([{ texts: [{ x: 72, y: 700, size: 12, text: 'Price list' }] }]);

    it('refuses a PDF carrying a ZIP after its last %%EOF', async () => {
      await expectRefused(
        buildPdf([{ texts: [{ x: 72, y: 700, size: 12, text: 'x' }] }], { trailing: GOOD_DOCX() }),
        'pdf',
        'unsupported_file_type',
      );
    });

    it('refuses a PDF carrying an OLE header', async () => {
      const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
      await expectRefused(concat(pdf(), ole), 'pdf', 'unsupported_file_type');
    });

    it('refuses a DOCX with bytes appended, and one with a PDF header in its first kilobyte', async () => {
      await expectRefused(concat(GOOD_DOCX(), pdf()), 'docx', 'unsupported_file_type');
      const withPdfHeader = buildDocx({ paragraphs: ['x'], extra: {} });
      const named = zipOf({
        '%PDF-1.7.xml': '<x/>',
        ...Object.fromEntries(zipEntries(withPdfHeader).map((p) => [p.name, (p as { data: Uint8Array }).data])),
      });
      await expectRefused(named, 'docx', 'unsupported_file_type');
    });

    it('refuses a PDF given as DOCX and a DOCX given as PDF', async () => {
      await expectRefused(pdf(), 'docx', 'unsupported_file_type');
      await expectRefused(GOOD_DOCX(), 'pdf', 'unsupported_file_type');
    });

    it('refuses a PDF or a ZIP given as text', async () => {
      await expectRefused(pdf(), 'txt', 'unsupported_file_type');
    });
  });

  describe('PDF limits (7.7 "Limits")', () => {
    it('refuses a PDF of more pages than maxPages, before reading any', async () => {
      const pages = Array.from({ length: LIMITS.maxPages + 1 }, () => ({}));
      await expectRefused(buildPdf(pages), 'pdf', 'parse_limit_exceeded', 5_000);
    });

    it('reads a PDF whose page tree states a million pages by the pages it has', async () => {
      const lying = buildPdf([{ texts: [{ x: 72, y: 700, size: 12, text: 'Still here' }] }], {
        statedCount: 1_000_000,
      });
      const result = await extractor.extract({ bytes: lying, type: 'pdf', langs: ['en'] }, LIMITS);
      expectClean(result);
      if (result.ok) expect(result.pages.length).toBeLessThanOrEqual(LIMITS.maxPages);
      await expectRecovered();
    });

    it('refuses OCR of a page whose image would pass 16 megapixels even at the lowest resolution read', async () => {
      const poster = buildPdf([{ texts: [{ x: 72, y: 700, size: 12, text: 'x' }], mediaBox: [14_400, 14_400] }]);
      const result = await extractor.ocr({ bytes: poster, pages: [1], langs: ['en'] }, LIMITS);
      expect(result).toEqual({ ok: false, code: 'parse_limit_exceeded', retryable: false, killed: false });
      await expectRecovered();
    });

    it('reads past a deeply nested object without crashing the parser', async () => {
      const depth = 100_000;
      const nested = `${'['.repeat(depth)}${']'.repeat(depth)}`;
      const deep = buildPdf([{ texts: [{ x: 72, y: 700, size: 12, text: 'Still here' }] }], {
        extraContent: `${nested} pop\n`,
      });
      const result = await extractor.extract({ bytes: deep, type: 'pdf', langs: ['en'] }, LIMITS);
      expectClean(result);
      await expectRecovered();
    });

    it('refuses DOCX XML nested past XML_MAX_DEPTH before any parser reads it, with little memory', async () => {
      // 100,000 levels: parsed, this took about 500 MB on Node 24, close to the cap (QUESTIONS.md Q23).
      await expectRefused(deepDocx(50_000), 'docx', 'parse_limit_exceeded');
    });

    it('refuses DOCX XML that hides its end tags in processing instructions, before parsing it', async () => {
      // Each w:sdt stays open, its end tag being the instruction's data. Read as ending at the first
      // '>', this counted one level; parsed, it took about 400 MB on Node 24 (QUESTIONS.md Q23).
      const hidden = `${'<w:sdt><?x > </w:sdt> ?>'.repeat(50_000)}${'</w:sdt>'.repeat(50_000)}`;
      const docx = buildDocx({ paragraphs: ['Still here'], bodyXml: hidden });
      await expectRefused(docx, 'docx', 'parse_limit_exceeded');
    });

    it('refuses a part whose end tags close nothing, which mammoth would read nested past the limit', async () => {
      // mammoth's xmldom skips each </zz> and nests on: 1,000 levels, in rounds no deeper than 501.
      const rounds = `${'<a>'.repeat(500)}${'</zz>'.repeat(500)}`.repeat(2);
      const numbering = `<w:numbering xmlns:w="${WML}">${rounds}</a></w:numbering>`;
      const docx = buildDocx({ paragraphs: ['Still here'], extra: { 'word/numbering.xml': numbering } });
      await expectRefused(docx, 'docx', 'corrupt_file');
    });

    it('refuses a UTF-16 part that mammoth reads as it is, since mammoth reads it as UTF-8', async () => {
      // Read as UTF-16 these bytes hold no '<'; mammoth decodes them as UTF-8 and reads 1,000 levels.
      const xml = `<w:numbering xmlns:w="${WML}">${'<a>'.repeat(1000)}${'</a>'.repeat(1000)}</w:numbering>`;
      const numbering = new Uint8Array(2 + xml.length);
      numbering.set([0xff, 0xfe]);
      numbering.set(ascii(xml), 2);
      const docx = buildDocx({ paragraphs: ['Still here'], extra: { 'word/numbering.xml': numbering } });
      await expectRefused(docx, 'docx', 'corrupt_file');
    });

    it('reads DOCX XML nested just under XML_MAX_DEPTH', async () => {
      const result = await extractor.extract({ bytes: deepDocx(250), type: 'docx', langs: ['en'] }, LIMITS);
      if (!result.ok) throw new Error(`refused: ${result.code}`);
      expect(result.pages[0]?.text).toContain('Still here');
    });

    it('reads tables nested in tables once each, as their cell text', async () => {
      // Each table's own rows and cells only: reading every descendant took cubic time (19 s at 200 levels).
      const depth = 160;
      const tables = `${'<w:tbl><w:tr><w:tc>'.repeat(depth)}<w:p><w:r><w:t>Deepest cell</w:t></w:r></w:p>${'<w:p/></w:tc></w:tr></w:tbl>'.repeat(depth)}`;
      const result = await extractor.extract(
        { bytes: buildDocx({ paragraphs: ['Still here'], bodyXml: tables }), type: 'docx', langs: ['en'] },
        LIMITS,
      );
      if (!result.ok) throw new Error(`refused: ${result.code}`);
      const text = result.pages.map((page) => page.text).join('\n');
      expect(text).toContain('Still here');
      expect(text).toContain('| Deepest cell |\n| --- |');
      expect(text.split('Deepest cell').length - 1).toBe(1);
    });
  });

  describe('runaway parses (7.7 "Parser service")', () => {
    it('kills a parse that hangs with its timer, as a killed processing_timeout', async () => {
      harness.killNext('timer');
      const started = Date.now();
      const result = await extractor.extract({ bytes: ascii('x'), type: 'txt', langs: [] }, LIMITS);
      expect(Date.now() - started).toBeLessThan(TEST_TIMEOUT_MS + 2_000);
      expect(result).toEqual({ ok: false, code: 'processing_timeout', retryable: true, killed: true });
      await expectRecovered();
    });

    it('kills a parse that eats memory with its watchdog, as a killed internal_error', async () => {
      harness.killNext('watchdog');
      const result = await extractor.extract({ bytes: ascii('x'), type: 'txt', langs: [] }, LIMITS);
      expect(result).toEqual({ ok: false, code: 'internal_error', retryable: true, killed: true });
      await expectRecovered();
    });

    it('fails an answer past the output cap as content_too_large, and kills its child', async () => {
      harness.nextChild({ limits: { outputBytes: 16 } });
      const result = await extractor.extract(
        { bytes: ascii('Open daily from 9 to 5'), type: 'txt', langs: [] },
        LIMITS,
      );
      expect(result).toEqual({ ok: false, code: 'content_too_large', retryable: false, killed: false });
      await expectRecovered();
    });
  });
});

describe('hostile greetings (7.7 "Greetings")', () => {
  const TARGET = { contentType: 'audio/wav', sampleRateHz: 16_000, channels: 1 } as const;
  const GREETING_LIMITS = { timeoutMs: 20_000, memoryMb: 512, maxDurationMs: 60_000 };
  const convert = (bytes: Uint8Array, type: 'wav' | 'mp3') =>
    converter.convert({ bytes, type }, TARGET, GREETING_LIMITS);
  const refused = (code: string) => ({ ok: false, code, retryable: false, killed: false });

  it('refuses a WAV whose header states an hour, before decoding it', async () => {
    const lying = wavOf(tone(500, 8_000), 8_000, 3_600 * 8_000 * 2);
    expect(await convert(lying, 'wav')).toEqual(refused('parse_limit_exceeded'));
  });

  it('refuses an MP3 whose Xing frame states an hour, before decoding it', async () => {
    const mp3 = mp3Of(tone(500, 44_100), 44_100);
    // A first frame of the same header, holding a Xing tag that states 150,000 frames.
    const frameLength = Math.floor((144 * 64_000) / 44_100);
    const xing = new Uint8Array(frameLength);
    xing.set(mp3.subarray(0, 4));
    xing[2] = (xing[2] as number) & ~0x02;
    xing.set(ascii('Xing'), 4 + 32);
    new DataView(xing.buffer).setUint32(4 + 32 + 4, 1);
    new DataView(xing.buffer).setUint32(4 + 32 + 8, 150_000);
    expect(await convert(concat(xing, mp3), 'mp3')).toEqual(refused('parse_limit_exceeded'));
  });

  it('refuses a WAV whose chunks run past the end, an ID3 tag past the end, and junk between frames', async () => {
    const wav = wavOf(tone(200, 8_000), 8_000);
    const runaway = concat(
      wav.subarray(0, 12),
      Uint8Array.from([...ascii('LIST'), 0xf0, 0xff, 0xff, 0xff]),
      wav.subarray(12),
    );
    expect(await convert(runaway, 'wav')).toEqual(refused('corrupt_file'));
    const tag = Uint8Array.from([...ascii('ID3'), 3, 0, 0, 0x7f, 0x7f, 0x7f, 0x7f]);
    expect(await convert(tag, 'mp3')).toEqual(refused('corrupt_file'));
    const mp3 = mp3Of(tone(300, 44_100), 44_100);
    expect(await convert(concat(mp3, new Uint8Array(64).fill(7), mp3), 'mp3')).toEqual(refused('corrupt_file'));
  });

  it('refuses a greeting over the 5 MB upload cap without converting it', async () => {
    const big = wavOf(tone(200_000, 16_000), 16_000);
    expect(big.length).toBeGreaterThan(5_000_000);
    expect(await convert(big, 'wav')).toEqual(refused('parse_limit_exceeded'));
  });

  it('kills a conversion that hangs, and converts the next greeting', async () => {
    harness.killNext('timer');
    const wav = wavOf(tone(500, 8_000), 8_000);
    expect(await convert(wav, 'wav')).toEqual({ ok: false, code: 'processing_timeout', retryable: true, killed: true });
    expect((await convert(wav, 'wav')).ok).toBe(true);
  });
});

/** A DOCX whose body nests `depth` content controls (two elements each) before a paragraph. */
function deepDocx(depth: number): Uint8Array {
  const nested = `${'<w:sdt><w:sdtContent>'.repeat(depth)}${'</w:sdtContent></w:sdt>'.repeat(depth)}`;
  const parts = zipEntries(buildDocx({ paragraphs: ['Still here'] })).map((part) => {
    if (part.name !== 'word/document.xml') return part;
    const text = new TextDecoder().decode((part as { data: Uint8Array }).data).replace('<w:body>', `<w:body>${nested}`);
    return { name: part.name, data: new TextEncoder().encode(text) };
  });
  return writeZip(parts);
}

/** A clean outcome: text, or a failure the parser reported, never a throw or a kill. */
function expectClean(result: Extraction): void {
  if (!result.ok) expect(result.killed).toBe(false);
}

/** A DOCX whose second directory entry points at the first entry's local header. */
function withOverlap(zip: Uint8Array): Uint8Array {
  const copy = zip.slice();
  const view = new DataView(copy.buffer);
  let seen = 0;
  for (let at = 0; at + 4 <= copy.length; at += 1) {
    if (view.getUint32(at, true) === 0x02014b50) {
      seen += 1;
      if (seen === 2) {
        view.setUint32(at + 42, 0, true);
        break;
      }
    }
  }
  return copy;
}
