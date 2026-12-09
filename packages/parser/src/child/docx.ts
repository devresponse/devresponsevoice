// DOCX (7.7 "DOCX", "File checks"): the preflight (zip.ts), then the XML checks, then mammoth's HTML
// turned into Markdown by turndown, which keeps headings, lists, tables and footnotes. Page headers
// and footers, where organizations often put their phone number and address, are read from the parts
// the main part's relationships name, since mammoth skips them. Hidden Word text is dropped before anything reads the
// document (7.7 "Every file"; contracts Q94).
//
// Refused (7.7 "Type", "XML"): an archive whose [Content_Types].xml declares no Word document, a
// macro-enabled type or a `vbaProject.bin` (unsupported_file_type); any part with `<!DOCTYPE`
// (corrupt_file: Word never writes one, and it is how billion laughs and XXE start); any relationship
// with TargetMode="External" (unsupported_file_type; mammoth's CVE-2025-11849; QUESTIONS.md Q8).

import type { DocErrorCode } from '@devresponse/voice-contracts';
import { DOMParser, type Document, type Element, type Node, XMLSerializer } from '@xmldom/xmldom';
import mammoth from 'mammoth';
import TurndownService from 'turndown';
import { preflight, readEntry, writeZip, type ZipEntry, type ZipPart } from './zip.ts';

export class DocxRefused extends Error {
  readonly code: DocErrorCode;
  constructor(code: DocErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const NAMESPACES = [
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
];
const MAIN_TYPES = [
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  'application/vnd.ms-word.document.macroEnabled.main+xml',
];
/** Parts whose names say they are XML, the only ones an XML parser reads. */
const XML_PART = /\.(xml|rels|vml)$/i;

export interface DocxText {
  /** The body as Markdown. */
  body: string;
  /** Page header and footer text, each distinct paragraph once. */
  headers: string[];
  footers: string[];
}

export async function readDocx(bytes: Uint8Array): Promise<DocxText> {
  const entries = await preflight(bytes);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  if ([...byName.keys()].some((name) => /(^|\/)vbaProject\.bin$/i.test(name))) {
    throw new DocxRefused('unsupported_file_type', 'macros');
  }

  const xml = new Map<string, string>();
  for (const entry of entries) {
    if (!XML_PART.test(entry.name)) continue;
    const text = decodeXml(readEntry(bytes, entry));
    if (/<!DOCTYPE/i.test(text) || /<!ENTITY/i.test(text)) throw new DocxRefused('corrupt_file', 'DOCTYPE');
    if (/TargetMode\s*=\s*["']\s*External\s*["']/i.test(text)) {
      throw new DocxRefused('unsupported_file_type', 'external relationship');
    }
    xml.set(entry.name, text);
  }

  const contentTypes = xml.get('[Content_Types].xml');
  if (contentTypes === undefined) throw new DocxRefused('unsupported_file_type', 'no [Content_Types].xml');
  if (/macroEnabled/i.test(contentTypes)) throw new DocxRefused('unsupported_file_type', 'macro-enabled');
  const types = partTypes(contentTypes);
  if (![...types.values()].some((type) => MAIN_TYPES.includes(type)))
    throw new DocxRefused('unsupported_file_type', 'not a Word document');

  // The parts mammoth reads, found the way it finds them (relationships, not content types), so the
  // checks and the hidden-text cleaning cover exactly what reaches the text (QUESTIONS.md Q20).
  const parts = resolveParts(xml, byName);
  const hidden = hiddenStyles(parts.styles === null ? undefined : xml.get(parts.styles));

  const cleaned = new Map<string, Document>();
  for (const name of [parts.main, ...parts.notes, ...parts.headers, ...parts.footers]) {
    const text = xml.get(name);
    if (text === undefined || cleaned.has(name)) continue;
    const doc = parse(text);
    dropHiddenRuns(doc, hidden);
    cleaned.set(name, doc);
  }

  const serializer = new XMLSerializer();
  const rebuiltParts: ZipPart[] = entries.map((entry: ZipEntry) => {
    const doc = cleaned.get(entry.name);
    return doc === undefined
      ? { name: entry.name, copy: entry, from: bytes }
      : { name: entry.name, data: new TextEncoder().encode(serializer.serializeToString(doc as Node)) };
  });
  const rebuilt = writeZip(rebuiltParts);

  let html: string;
  try {
    const result = await mammoth.convertToHtml(
      { buffer: Buffer.from(rebuilt.buffer, rebuilt.byteOffset, rebuilt.byteLength) },
      {
        convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
        // A style map inside the file could reshape what is read; the parser uses mammoth's defaults only.
        includeEmbeddedStyleMap: false,
      },
    );
    html = result.value;
  } catch (error) {
    throw new DocxRefused('corrupt_file', error instanceof Error ? error.message : 'mammoth');
  }

  return {
    body: toMarkdown(html),
    headers: paragraphs(parts.headers.map((name) => cleaned.get(name))),
    footers: paragraphs(parts.footers.map((name) => cleaned.get(name))),
  };
}

const RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const RELATIONSHIP_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';

interface DocxParts {
  main: string;
  /** Styles mammoth reads, or null when the file has none. */
  styles: string | null;
  /** Footnotes, endnotes and comments that exist. */
  notes: string[];
  /** Headers and footers the main part's relationships name, in their order. */
  headers: string[];
  footers: string[];
}

/**
 * The parts mammoth 1.13.1 reads (lib/docx/docx-reader.js, findPartPaths): the main part is the first
 * existing officeDocument target of `_rels/.rels`, else word/document.xml; styles, numbering,
 * footnotes, endnotes and comments are the first existing target of that type in the main part's
 * relationships, else word/<name>.xml. Every one that exists, and the relationships mammoth reads for
 * them, must have an XML part name, so the DOCTYPE and external checks above have read it.
 */
function resolveParts(xml: ReadonlyMap<string, string>, entries: ReadonlyMap<string, ZipEntry>): DocxParts {
  const exists = (name: string): boolean => entries.has(name);
  const mustBeXml = (name: string): string => {
    if (!XML_PART.test(name) || !xml.has(name)) throw new DocxRefused('corrupt_file', `part ${name} is not XML`);
    return name;
  };
  const relationshipsOf = (part: string): Array<{ type: string; target: string }> => {
    const name = relationshipsName(part);
    if (!exists(name)) return [];
    const doc = parse(xml.get(mustBeXml(name)) ?? '');
    const out: Array<{ type: string; target: string }> = [];
    const found = doc.getElementsByTagNameNS(RELATIONSHIPS_NS, 'Relationship');
    for (let i = 0; i < found.length; i += 1) {
      const element = found.item(i) as Element;
      out.push({ type: element.getAttribute('Type') ?? '', target: element.getAttribute('Target') ?? '' });
    }
    return out;
  };
  const targets = (relationships: ReadonlyArray<{ type: string; target: string }>, type: string, base: string) =>
    relationships
      .filter((relationship) => relationship.type === RELATIONSHIP_TYPE + type)
      .map((relationship) => stripSlash(joinPath(base, relationship.target)))
      .filter(exists);

  const main = targets(relationshipsOf(''), 'officeDocument', '')[0] ?? 'word/document.xml';
  if (!exists(main)) throw new DocxRefused('corrupt_file', 'no main document part');
  mustBeXml(main);
  const base = dirname(main);
  const ofMain = relationshipsOf(main);
  const related = (type: string): string | null => {
    const name = targets(ofMain, type, base)[0] ?? `word/${type}.xml`;
    return exists(name) ? mustBeXml(name) : null;
  };

  const styles = related('styles');
  related('numbering');
  const notes = ['footnotes', 'endnotes', 'comments'].map(related).filter((name) => name !== null);
  for (const part of notes) relationshipsOf(part);
  return {
    main,
    styles,
    notes,
    headers: targets(ofMain, 'header', base).map(mustBeXml),
    footers: targets(ofMain, 'footer', base).map(mustBeXml),
  };
}

/** The relationships part of a part; `_rels/.rels` for the package (''). */
function relationshipsName(part: string): string {
  return joinPath(dirname(part), '_rels', `${basename(part)}.rels`);
}

function dirname(path: string): string {
  const at = path.lastIndexOf('/');
  return at === -1 ? '' : path.slice(0, at);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** mammoth's joinPath: empty pieces skipped, a piece starting with '/' restarts the path; no '..' handling. */
function joinPath(...pieces: string[]): string {
  let out: string[] = [];
  for (const piece of pieces) {
    if (piece === '') continue;
    out = piece.startsWith('/') ? [piece] : [...out, piece];
  }
  return out.join('/');
}

function stripSlash(path: string): string {
  return path.startsWith('/') ? path.slice(1) : path;
}

/** XML bytes as text: UTF-8, or UTF-16 when a byte order mark or a zero byte shows it. */
function decodeXml(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (bytes[0] === 0x3c && bytes[1] === 0x00) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0x00 && bytes[1] === 0x3c) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes);
}

function parse(text: string): Document {
  const parser = new DOMParser({
    onError: (level: string, message: string) => {
      if (level !== 'warning') throw new DocxRefused('corrupt_file', `XML: ${message}`);
    },
  });
  try {
    return parser.parseFromString(text, 'text/xml');
  } catch (error) {
    if (error instanceof DocxRefused) throw error;
    throw new DocxRefused('corrupt_file', 'XML');
  }
}

/** Part name (without the leading slash) to content type, from [Content_Types].xml's overrides. */
function partTypes(text: string): Map<string, string> {
  const doc = parse(text);
  const out = new Map<string, string>();
  const overrides = doc.getElementsByTagName('Override');
  for (let i = 0; i < overrides.length; i += 1) {
    const override = overrides.item(i);
    const name = override?.getAttribute('PartName');
    const type = override?.getAttribute('ContentType');
    if (name && type) out.set(name.replace(/^\//, ''), type);
  }
  return out;
}

function children(parent: Element | Document, local: string): Element[] {
  const out: Element[] = [];
  for (let node = parent.firstChild; node !== null; node = node.nextSibling) {
    if (
      node.nodeType === 1 &&
      (node as Element).localName === local &&
      NAMESPACES.includes((node as Element).namespaceURI ?? '')
    ) {
      out.push(node as Element);
    }
  }
  return out;
}

function all(parent: Document | Element, local: string): Element[] {
  const out: Element[] = [];
  for (const ns of NAMESPACES) {
    const found = parent.getElementsByTagNameNS(ns, local);
    for (let i = 0; i < found.length; i += 1) out.push(found.item(i) as Element);
  }
  return out;
}

function attr(element: Element, local: string): string | null {
  for (const ns of NAMESPACES) {
    const value = element.getAttributeNS(ns, local);
    if (value !== null && value !== '') return value;
  }
  return null;
}

/** Whether run properties make text hidden: true, false when they turn it off, null when they say nothing. */
function vanish(rPr: Element | undefined): boolean | null {
  if (rPr === undefined) return null;
  const [mark] = children(rPr, 'vanish');
  if (mark === undefined) return null;
  const value = attr(mark, 'val');
  return value === null || !['false', '0', 'off'].includes(value);
}

interface HiddenStyles {
  /** Character styles whose text is hidden. */
  runs: Set<string>;
  /** Paragraph styles whose runs are hidden. */
  paragraphs: Set<string>;
}

/** Styles that hide text, following basedOn. */
function hiddenStyles(text: string | undefined): HiddenStyles {
  const out: HiddenStyles = { runs: new Set(), paragraphs: new Set() };
  if (text === undefined) return out;
  const doc = parse(text);
  const styles = new Map<string, { type: string; basedOn: string | null; hidden: boolean | null }>();
  for (const style of all(doc, 'style')) {
    const id = attr(style, 'styleId');
    if (id === null) continue;
    const [basedOn] = children(style, 'basedOn');
    styles.set(id, {
      type: attr(style, 'type') ?? 'paragraph',
      basedOn: basedOn === undefined ? null : attr(basedOn, 'val'),
      hidden: vanish(children(style, 'rPr')[0]),
    });
  }
  const resolve = (id: string, seen: Set<string> = new Set()): boolean => {
    const style = styles.get(id);
    if (style === undefined || seen.has(id)) return false;
    seen.add(id);
    if (style.hidden !== null) return style.hidden;
    return style.basedOn === null ? false : resolve(style.basedOn, seen);
  };
  for (const [id, style] of styles) {
    if (!resolve(id)) continue;
    if (style.type === 'character') out.runs.add(id);
    if (style.type === 'paragraph') out.paragraphs.add(id);
  }
  return out;
}

/** Removes every run whose text is hidden, by its own properties, its style or its paragraph's style. */
function dropHiddenRuns(doc: Document, hidden: HiddenStyles): void {
  const doomed: Element[] = [];
  for (const run of all(doc, 'r')) {
    const rPr = children(run, 'rPr')[0];
    const own = vanish(rPr);
    let isHidden = own;
    if (isHidden === null && rPr !== undefined) {
      const [style] = children(rPr, 'rStyle');
      const id = style === undefined ? null : attr(style, 'val');
      if (id !== null && hidden.runs.has(id)) isHidden = true;
    }
    if (isHidden === null) {
      const paragraph = ancestor(run, 'p');
      const pPr = paragraph === null ? undefined : children(paragraph, 'pPr')[0];
      const [style] = pPr === undefined ? [] : children(pPr, 'pStyle');
      const id = style === undefined ? null : attr(style, 'val');
      if (id !== null && hidden.paragraphs.has(id)) isHidden = true;
    }
    if (isHidden === true) doomed.push(run);
  }
  for (const run of doomed) run.parentNode?.removeChild(run);
}

function ancestor(node: Element, local: string): Element | null {
  for (let at = node.parentNode; at !== null; at = at.parentNode) {
    const element = at as Element;
    if (at.nodeType === 1 && element.localName === local && NAMESPACES.includes(element.namespaceURI ?? ''))
      return element;
  }
  return null;
}

/** Each distinct non-empty paragraph of the parts, in order. */
function paragraphs(docs: ReadonlyArray<Document | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const doc of docs) {
    if (doc === undefined) continue;
    for (const paragraph of all(doc, 'p')) {
      let text = '';
      for (const node of [...all(paragraph, 't'), ...all(paragraph, 'tab')].sort(documentOrder)) {
        text += node.localName === 'tab' ? '\t' : (node.textContent ?? '');
      }
      const line = text.trim();
      if (line !== '' && !seen.has(line)) {
        seen.add(line);
        out.push(line);
      }
    }
  }
  return out;
}

function documentOrder(a: Element, b: Element): number {
  const position = (a as unknown as { compareDocumentPosition(other: unknown): number }).compareDocumentPosition(b);
  return position & 4 ? -1 : position & 2 ? 1 : 0;
}

/** The part of turndown's DOM node the table rule reads. */
interface QueryNode {
  querySelectorAll(selector: string): ArrayLike<QueryNode>;
  textContent: string | null;
}

/** mammoth's HTML as Markdown; tables become one row per line, so a price stays beside its service. */
function toMarkdown(html: string): string {
  const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
  turndown.remove(['img', 'script', 'style']);
  turndown.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => {
      const table = node as unknown as QueryNode;
      const rows = Array.from(table.querySelectorAll('tr')).map((row) =>
        Array.from(row.querySelectorAll('td, th')).map((cell) =>
          (cell.textContent ?? '').replace(/\s+/g, ' ').replace(/[\\|]/g, '\\$&').trim(),
        ),
      );
      if (rows.length === 0) return '';
      const width = Math.max(...rows.map((row) => row.length));
      const line = (cells: string[]): string =>
        `| ${[...cells, ...new Array<string>(width - cells.length).fill('')].join(' | ')} |`;
      const [head, ...rest] = rows;
      return `\n\n${[line(head ?? []), line(new Array<string>(width).fill('---')), ...rest.map(line)].join('\n')}\n\n`;
    },
  });
  return turndown.turndown(html);
}
