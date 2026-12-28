// Writes small DOCX files at test time: a body with paragraphs, a table, hidden text and a page
// header and footer, and the hostile shapes the corpus needs (W1-PARSE brief, "The corpora").

import { writeZip, type ZipPart } from '../../src/child/zip.ts';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';

export interface DocxSpec {
  /** Body paragraphs. */
  paragraphs?: string[];
  /** A run of hidden text (w:vanish), inside the first paragraph. */
  hidden?: string;
  /** Text hidden by a character style that sets w:vanish. */
  hiddenByStyle?: string;
  /** A table, row by row. */
  table?: string[][];
  /** Body XML put after the paragraphs and the table, as it is (links, drawings). */
  bodyXml?: string;
  header?: string;
  footer?: string;
  /** Replaces the main document's content type, such as a macro-enabled one. */
  mainType?: string;
  /** Extra parts, added as they are. */
  extra?: Record<string, string | Uint8Array>;
  /** Extra relationships of the main document, as XML. */
  extraRels?: string;
  /** Put before the main document's root element, such as a DOCTYPE. */
  prolog?: string;
}

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const run = (text: string, props = ''): string =>
  `<w:r>${props === '' ? '' : `<w:rPr>${props}</w:rPr>`}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
const paragraph = (runs: string): string => `<w:p>${runs}</w:p>`;

export function buildDocx(spec: DocxSpec): Uint8Array {
  const body: string[] = [];
  (spec.paragraphs ?? []).forEach((text, i) => {
    let runs = run(text);
    if (i === 0 && spec.hidden !== undefined) runs += run(` ${spec.hidden}`, '<w:vanish/>');
    if (i === 0 && spec.hiddenByStyle !== undefined)
      runs += run(` ${spec.hiddenByStyle}`, '<w:rStyle w:val="Secret"/>');
    body.push(paragraph(runs));
  });
  if (spec.table !== undefined) {
    body.push(
      `<w:tbl>${spec.table
        .map((row) => `<w:tr>${row.map((cell) => `<w:tc>${paragraph(run(cell))}</w:tc>`).join('')}</w:tr>`)
        .join('')}</w:tbl>`,
    );
  }
  if (spec.bodyXml !== undefined) body.push(spec.bodyXml);
  const sect: string[] = [];
  if (spec.header !== undefined) sect.push('<w:headerReference w:type="default" r:id="rIdHeader"/>');
  if (spec.footer !== undefined) sect.push('<w:footerReference w:type="default" r:id="rIdFooter"/>');
  body.push(`<w:sectPr>${sect.join('')}</w:sectPr>`);

  const files: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="${spec.mainType ?? MAIN}"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
${spec.header === undefined ? '' : '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'}
${spec.footer === undefined ? '' : '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'}
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PKG}">
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
${spec.header === undefined ? '' : '<Relationship Id="rIdHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'}
${spec.footer === undefined ? '' : '<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'}
${spec.extraRels ?? ''}
</Relationships>`,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W}"><w:style w:type="character" w:styleId="Secret"><w:name w:val="Secret"/><w:rPr><w:vanish/></w:rPr></w:style></w:styles>`,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
${spec.prolog ?? ''}<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body.join('')}</w:body></w:document>`,
    ...(spec.header === undefined
      ? {}
      : {
          'word/header1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="${W}">${paragraph(run(spec.header))}</w:hdr>`,
        }),
    ...(spec.footer === undefined
      ? {}
      : {
          'word/footer1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:ftr xmlns:w="${W}">${paragraph(run(spec.footer))}</w:ftr>`,
        }),
    ...spec.extra,
  };
  return zipOf(files);
}

/** A ZIP of the files, stored. */
export function zipOf(files: Record<string, string | Uint8Array>): Uint8Array {
  const parts: ZipPart[] = Object.entries(files).map(([name, data]) => ({
    name,
    data: typeof data === 'string' ? new TextEncoder().encode(data) : data,
  }));
  return writeZip(parts);
}
