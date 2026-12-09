// Writes small PDFs at test time (W1-PARSE brief, "The corpora": built by code where they can be):
// text pages in Helvetica, pages that are only an image (a scan), password protection, and the
// malformed or hostile shapes the hostile-file corpus needs. Never real customer files.

import { deflateSync } from 'node:zlib';

export interface PdfText {
  x: number;
  y: number;
  size: number;
  /** Latin-1 text: WinAnsiEncoding covers French accents. */
  text: string;
}

export interface PdfImage {
  width: number;
  height: number;
  /** 8-bit grey samples, row by row. */
  gray: Uint8Array;
}

export interface PdfPage {
  texts?: PdfText[];
  image?: PdfImage;
  /** Points; default US Letter. */
  mediaBox?: [number, number];
}

export interface PdfOptions {
  /** Adds an /Encrypt dictionary whose user password isn't empty, as a locked PDF has. */
  encrypted?: boolean;
  /** Overrides the page tree's /Count, as a PDF lying about its page count does. */
  statedCount?: number;
  /** Bytes appended after the last %%EOF, as a polyglot carries. */
  trailing?: Uint8Array;
  /** Raw content added to the first page's content stream. */
  extraContent?: string;
}

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff);

function pdfString(text: string): string {
  return text.replace(/[\\()]/g, (char) => `\\${char}`);
}

export function buildPdf(pages: PdfPage[], options: PdfOptions = {}): Uint8Array {
  const objects: Uint8Array[] = [];
  const add = (body: Uint8Array | string): number => {
    objects.push(typeof body === 'string' ? latin1(body) : body);
    return objects.length;
  };
  const stream = (dict: string, data: Uint8Array): Uint8Array => {
    const head = latin1(`<< ${dict} /Length ${data.length} >>\nstream\n`);
    const tail = latin1('\nendstream');
    return concat(head, data, tail);
  };

  const catalog = add('');
  const tree = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  pages.forEach((page, index) => {
    const [w, h] = page.mediaBox ?? [612, 792];
    let content = '';
    let resources = `/Font << /F1 ${font} 0 R >>`;
    if (page.image !== undefined) {
      const { width, height, gray } = page.image;
      const image = add(
        stream(
          `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`,
          deflateSync(gray),
        ),
      );
      resources += ` /XObject << /Im1 ${image} 0 R >>`;
      content += `q ${w} 0 0 ${h} 0 0 cm /Im1 Do Q\n`;
    }
    for (const t of page.texts ?? []) {
      content += `BT /F1 ${t.size} Tf ${t.x} ${t.y} Td (${pdfString(t.text)}) Tj ET\n`;
    }
    if (index === 0 && options.extraContent !== undefined) content += options.extraContent;
    const contents = add(stream('', latin1(content)));
    kids.push(
      add(
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${w} ${h}] /Resources << ${resources} >> /Contents ${contents} 0 R >>`,
      ),
    );
  });
  objects[catalog - 1] = latin1(`<< /Type /Catalog /Pages ${tree} 0 R >>`);
  objects[tree - 1] = latin1(
    `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${options.statedCount ?? kids.length} >>`,
  );
  let encrypt = '';
  if (options.encrypted === true) {
    // Standard security handler, RC4 40-bit, with an /O and /U no empty password matches.
    const o = `<${'a5'.repeat(32)}>`;
    const u = `<${'5a'.repeat(32)}>`;
    const enc = add(`<< /Filter /Standard /V 1 /R 2 /O ${o} /U ${u} /P -44 >>`);
    encrypt = ` /Encrypt ${enc} 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]`;
  }

  const parts: Uint8Array[] = [latin1('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let offset = parts[0]?.length ?? 0;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const chunk = concat(latin1(`${i + 1} 0 obj\n`), body, latin1('\nendobj\n'));
    parts.push(chunk);
    offset += chunk.length;
  });
  const xref = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${objects.length + 1} /Root ${catalog} 0 R${encrypt} >>`,
    'startxref',
    String(offset),
    '%%EOF',
    '',
  ].join('\n');
  parts.push(latin1(xref));
  if (options.trailing !== undefined) parts.push(options.trailing);
  return concat(...parts);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
