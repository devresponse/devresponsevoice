// DOCX (7.7 "DOCX", "File checks"): the preflight (zip.ts), then the XML checks, then mammoth's HTML
// turned into Markdown by turndown, which keeps headings, lists, tables and footnotes. Page headers
// and footers, where organizations often put their phone number and address, are read from the parts
// the main part's relationships name, since mammoth skips them. Hidden Word text is dropped before
// anything reads the document (7.7 "Every file"; contracts Q94), through every level of formatting
// that can hide it (QUESTIONS.md Q22).
//
// Refused (7.7 "Type", "XML"): an archive whose [Content_Types].xml declares no Word document, a
// macro-enabled type or a `vbaProject.bin` (unsupported_file_type); any part with `<!DOCTYPE`
// (corrupt_file: Word never writes one, and it is how billion laughs and XXE start); an external
// relationship of any type but hyperlink, or an external hyperlink used as anything but a link
// (unsupported_file_type; mammoth's CVE-2025-11849; QUESTIONS.md Q8); a relationship that is not
// directly under its part's root (corrupt_file; QUESTIONS.md Q20); a part that is not well-formed XML,
// or that mammoth reads as it is and is UTF-16 (corrupt_file), or that nests elements more than 512
// levels deep (parse_limit_exceeded; QUESTIONS.md Q23).

import type { DocErrorCode } from '@devresponse/voice-contracts';
import { DOMParser, type Document, type Element, type Node, XMLSerializer } from '@xmldom/xmldom';
import mammoth from 'mammoth';
import TurndownService from 'turndown';
import { XML_MAX_DEPTH } from '../limits.ts';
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
const RELS_PART = /\.rels$/i;
const RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const RELATIONSHIP_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
/** The one external relationship type allowed (QUESTIONS.md Q8, decided): mammoth never follows a link. */
const HYPERLINK_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink',
]);
/** The namespaces mammoth reads relationship ids from (r:id, r:embed, r:link), transitional and strict. */
const R_NAMESPACES = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
];
/** The elements whose r:id may name an external hyperlink: w:hyperlink, and a drawing's a:hlinkClick or a:hlinkHover. */
const LINK_ELEMENTS = new Set(['hyperlink', 'hlinkClick', 'hlinkHover']);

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
  const utf16 = new Set<string>();
  for (const entry of entries) {
    if (!XML_PART.test(entry.name)) continue;
    const raw = readEntry(bytes, entry);
    const encoding = xmlEncoding(raw);
    const text = new TextDecoder(encoding).decode(raw);
    if (/<!DOCTYPE/i.test(text) || /<!ENTITY/i.test(text)) throw new DocxRefused('corrupt_file', 'DOCTYPE');
    const shape = xmlShape(text, XML_MAX_DEPTH);
    if (shape === 'too_deep') throw new DocxRefused('parse_limit_exceeded', 'XML nested too deep');
    if (shape === 'not_well_formed') throw new DocxRefused('corrupt_file', 'XML not well-formed');
    if (encoding !== 'utf-8') utf16.add(entry.name);
    xml.set(entry.name, text);
  }
  // Every relationships part, whether mammoth reads it or not (QUESTIONS.md Q8, Q20).
  const relationships = new Map<string, Relationship[]>();
  for (const [name, text] of xml) {
    if (RELS_PART.test(name)) relationships.set(name, readRelationships(text));
  }
  for (const [name, list] of relationships) checkLinkUses(name, list, xml);

  const contentTypes = xml.get('[Content_Types].xml');
  if (contentTypes === undefined) throw new DocxRefused('unsupported_file_type', 'no [Content_Types].xml');
  if (/macroEnabled/i.test(contentTypes)) throw new DocxRefused('unsupported_file_type', 'macro-enabled');
  const types = partTypes(contentTypes);
  if (![...types.values()].some((type) => MAIN_TYPES.includes(type)))
    throw new DocxRefused('unsupported_file_type', 'not a Word document');

  // The parts mammoth reads, found the way it finds them (relationships, not content types), so the
  // checks and the hidden-text cleaning cover exactly what reaches the text (QUESTIONS.md Q20).
  const parts = resolveParts(xml, relationships, byName);
  // mammoth decodes every part it reads as UTF-8. Those it reads as they are, not rewritten below,
  // must be UTF-8, or it would read other text than the checks above did (QUESTIONS.md Q23).
  for (const name of ['[Content_Types].xml', ...relationships.keys(), parts.styles, parts.numbering]) {
    if (name !== null && utf16.has(name)) throw new DocxRefused('corrupt_file', `${name} is UTF-16`);
  }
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
        // mammoth's default since 1.11.0 (CVE-2025-11849), said here too: it never reads a file outside the archive.
        externalFileAccess: false,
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

interface DocxParts {
  main: string;
  /** Styles mammoth reads, or null when the file has none. */
  styles: string | null;
  /** Numbering mammoth reads, or null when the file has none. */
  numbering: string | null;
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
function resolveParts(
  xml: ReadonlyMap<string, string>,
  relationships: ReadonlyMap<string, Relationship[]>,
  entries: ReadonlyMap<string, ZipEntry>,
): DocxParts {
  const exists = (name: string): boolean => entries.has(name);
  const mustBeXml = (name: string): string => {
    if (!XML_PART.test(name) || !xml.has(name)) throw new DocxRefused('corrupt_file', `part ${name} is not XML`);
    return name;
  };
  const relationshipsOf = (part: string): Relationship[] => {
    const name = relationshipsName(part);
    if (!exists(name)) return [];
    return (relationships.get(mustBeXml(name)) ?? []).filter((relationship) => relationship.read);
  };
  const targets = (list: readonly Relationship[], type: string, base: string) =>
    list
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
  const numbering = related('numbering');
  const notes = ['footnotes', 'endnotes', 'comments'].map(related).filter((name) => name !== null);
  for (const part of notes) relationshipsOf(part);
  return {
    main,
    styles,
    numbering,
    notes,
    headers: targets(ofMain, 'header', base).map(mustBeXml),
    footers: targets(ofMain, 'footer', base).map(mustBeXml),
  };
}

interface Relationship {
  id: string;
  type: string;
  target: string;
  /** TargetMode="External". */
  external: boolean;
  /** In the package relationships namespace: one mammoth reads. */
  read: boolean;
}

/**
 * A relationships part's relationships. mammoth reads only the Relationship elements directly under the
 * root, once each mc:AlternateContent is replaced by its mc:Fallback (office-xml-reader.js,
 * collapseAlternateContent); a Relationship anywhere else, in any namespace, is refused as
 * corrupt_file, so the parser and mammoth read the same list (QUESTIONS.md Q20). An external
 * relationship is refused unless its type is hyperlink (QUESTIONS.md Q8).
 */
function readRelationships(text: string): Relationship[] {
  const doc = parse(text);
  const root = doc.documentElement;
  const out: Relationship[] = [];
  for (const element of elements(doc)) {
    if (element.localName !== 'Relationship') continue;
    if (root === null || element.parentNode !== root) {
      throw new DocxRefused('corrupt_file', 'a relationship not directly under the root');
    }
    const type = element.getAttribute('Type') ?? '';
    const external = isExternal(element);
    if (external && !HYPERLINK_TYPES.has(type)) {
      throw new DocxRefused('unsupported_file_type', 'external relationship');
    }
    out.push({
      id: element.getAttribute('Id') ?? '',
      type,
      target: element.getAttribute('Target') ?? '',
      external,
      read: element.namespaceURI === RELATIONSHIPS_NS,
    });
  }
  return out;
}

/** TargetMode="External", the attribute's name and value in any case. */
function isExternal(element: Element): boolean {
  const attributes = element.attributes;
  for (let i = 0; i < attributes.length; i += 1) {
    const attribute = attributes.item(i);
    if (attribute === null) continue;
    const name = (attribute.localName ?? attribute.name).toLowerCase();
    if (name === 'targetmode' && attribute.value.trim().toLowerCase() === 'external') return true;
  }
  return false;
}

/**
 * An external hyperlink's id may be used only as a link (QUESTIONS.md Q8). mammoth looks an id up
 * whatever its relationship's type, so the same id on an image (a:blip r:link) would make mammoth
 * treat the web address as an external image.
 */
function checkLinkUses(name: string, list: readonly Relationship[], xml: ReadonlyMap<string, string>): void {
  const links = new Set(list.filter((relationship) => relationship.external).map((relationship) => relationship.id));
  if (links.size === 0) return;
  const source = sourcePart(name);
  const text = source === null ? undefined : xml.get(source);
  if (text === undefined) return;
  for (const element of elements(parse(text))) {
    const attributes = element.attributes;
    for (let i = 0; i < attributes.length; i += 1) {
      const attribute = attributes.item(i);
      if (attribute === null || !R_NAMESPACES.includes(attribute.namespaceURI ?? '')) continue;
      if (!links.has(attribute.value) && !links.has(attribute.value.trim())) continue;
      if (attribute.localName === 'id' && LINK_ELEMENTS.has(element.localName ?? '')) continue;
      throw new DocxRefused('unsupported_file_type', 'an external link used as other than a hyperlink');
    }
  }
}

/** The part a relationships part belongs to (mammoth's relationshipsFilename, reversed); null for `_rels/.rels`. */
function sourcePart(rels: string): string | null {
  if (!rels.endsWith('.rels')) return null;
  const slash = rels.lastIndexOf('/');
  const folder = rels.slice(0, slash + 1);
  const base = rels.slice(slash + 1, -'.rels'.length);
  if (base === '') return null;
  if (folder === '_rels/') return base;
  if (!folder.endsWith('/_rels/')) return null;
  return `${folder.slice(0, -'_rels/'.length)}${base}`;
}

/** Every element under the node, in document order, without recursion (deep nesting is allowed). */
function elements(root: Document | Element): Element[] {
  const out: Element[] = [];
  const stack: Node[] = [];
  for (let node = root.lastChild; node !== null; node = node.previousSibling) stack.push(node);
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.nodeType !== 1) continue;
    out.push(node as Element);
    for (let child = node.lastChild; child !== null; child = child.previousSibling) stack.push(child);
  }
  return out;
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

/** What the shape check found in an XML part (QUESTIONS.md Q23). */
export type XmlShape = 'ok' | 'too_deep' | 'not_well_formed';

/**
 * Elements whose content mammoth's xmldom (0.8) reads as raw text when they are in the XHTML namespace:
 * a `</script>` inside a comment or CDATA would end them early, and the rest of that comment would be
 * read as elements that no check here saw.
 */
const RAW_TEXT_ELEMENTS = /^(?:script|textarea)$/i;

/**
 * The shape of an XML part, read without building a tree, so a deeply nested part is refused before
 * any parser spends memory or stack on it (QUESTIONS.md Q23). It reads well-formed XML only: start and
 * end tags with XML names and quoted attribute values, end tags that close the element open, comments,
 * CDATA and processing instructions that are terminated, and no other `<!` (a DOCTYPE was refused
 * already). Anything else is `not_well_formed`, since the parsers that read DOCX parts each recover
 * from broken XML their own way (mammoth's xmldom 0.8 ignores an end tag that closes nothing, reads
 * `<!x` as text and goes on past an unterminated CDATA), and a scan that guessed their recovery could
 * count fewer levels than they build. `too_deep` once more than `maxDepth` elements are open.
 */
export function xmlShape(text: string, maxDepth: number): XmlShape {
  const open: string[] = [];
  const pastSpace = (from: number): number => {
    let at = from;
    for (let char = text.charCodeAt(at); char === 0x20 || char === 0x09 || char === 0x0a || char === 0x0d; ) {
      at += 1;
      char = text.charCodeAt(at);
    }
    return at;
  };
  for (let at = text.indexOf('<'); at !== -1; ) {
    let next: number;
    const second = text.charCodeAt(at + 1);
    if (second === 0x21 /* ! */) {
      let close: string;
      if (text.startsWith('<!--', at)) close = '-->';
      else if (text.startsWith('<![CDATA[', at)) close = ']]>';
      else return 'not_well_formed';
      const end = text.indexOf(close, at + (close === '-->' ? 4 : 9));
      if (end === -1) return 'not_well_formed';
      next = end + 3;
    } else if (second === 0x3f /* ? */) {
      // A processing instruction ends at the first '?>' after its target, as every parser reads it.
      if (!nameStart(text.charCodeAt(at + 2))) return 'not_well_formed';
      const end = text.indexOf('?>', at + 2);
      if (end === -1) return 'not_well_formed';
      next = end + 2;
    } else if (second === 0x2f /* / */) {
      const name = open.pop();
      if (name === undefined || !text.startsWith(name, at + 2)) return 'not_well_formed';
      const end = pastSpace(at + 2 + name.length);
      if (text.charCodeAt(end) !== 0x3e /* > */) return 'not_well_formed';
      next = end + 1;
    } else {
      const nameEnd = qualifiedNameEnd(text, at + 1);
      if (nameEnd === -1) return 'not_well_formed';
      const name = text.slice(at + 1, nameEnd);
      if (RAW_TEXT_ELEMENTS.test(name)) return 'not_well_formed';
      let end = nameEnd;
      for (;;) {
        const spaced = pastSpace(end);
        const char = text.charCodeAt(spaced);
        if (char === 0x3e /* > */) {
          open.push(name);
          if (open.length > maxDepth) return 'too_deep';
          next = spaced + 1;
          break;
        }
        if (char === 0x2f /* / */) {
          if (text.charCodeAt(spaced + 1) !== 0x3e) return 'not_well_formed';
          next = spaced + 2;
          break;
        }
        // An attribute: white space, a name, '=' and a quoted value.
        if (spaced === end) return 'not_well_formed';
        const attributeEnd = qualifiedNameEnd(text, spaced);
        if (attributeEnd === -1) return 'not_well_formed';
        const equals = pastSpace(attributeEnd);
        if (text.charCodeAt(equals) !== 0x3d /* = */) return 'not_well_formed';
        const quoteAt = pastSpace(equals + 1);
        const quote = text.charAt(quoteAt);
        if (quote !== '"' && quote !== "'") return 'not_well_formed';
        const closeQuote = text.indexOf(quote, quoteAt + 1);
        if (closeQuote === -1) return 'not_well_formed';
        end = closeQuote + 1;
      }
    }
    at = text.indexOf('<', next);
  }
  return open.length === 0 ? 'ok' : 'not_well_formed';
}

/**
 * Where the qualified name starting at `at` ends (a name, or two joined by one colon), or -1 when none
 * starts there. Names are XML 1.0 names in the Basic Multilingual Plane, as mammoth's xmldom reads them.
 */
function qualifiedNameEnd(text: string, at: number): number {
  if (!nameStart(text.charCodeAt(at))) return -1;
  let end = at + 1;
  let colon = false;
  for (;;) {
    const char = text.charCodeAt(end);
    if (nameChar(char)) end += 1;
    else if (char === 0x3a /* : */ && !colon && nameStart(text.charCodeAt(end + 1))) {
      colon = true;
      end += 2;
    } else return end;
  }
}

/** XML 1.0 NameStartChar without the colon (NaN, past the end, is not one). */
function nameStart(char: number): boolean {
  if (char < 0x80) return (char >= 0x61 && char <= 0x7a) || (char >= 0x41 && char <= 0x5a) || char === 0x5f;
  return (
    (char >= 0xc0 && char <= 0xd6) ||
    (char >= 0xd8 && char <= 0xf6) ||
    (char >= 0xf8 && char <= 0x2ff) ||
    (char >= 0x370 && char <= 0x37d) ||
    (char >= 0x37f && char <= 0x1fff) ||
    char === 0x200c ||
    char === 0x200d ||
    (char >= 0x2070 && char <= 0x218f) ||
    (char >= 0x2c00 && char <= 0x2fef) ||
    (char >= 0x3001 && char <= 0xd7ff) ||
    (char >= 0xf900 && char <= 0xfdcf) ||
    (char >= 0xfdf0 && char <= 0xfffd)
  );
}

/** XML 1.0 NameChar without the colon. */
function nameChar(char: number): boolean {
  return (
    nameStart(char) ||
    (char >= 0x30 && char <= 0x39) ||
    char === 0x2d ||
    char === 0x2e ||
    char === 0xb7 ||
    (char >= 0x300 && char <= 0x36f) ||
    char === 0x203f ||
    char === 0x2040
  );
}

/** How XML bytes are read: UTF-8, or UTF-16 when a byte order mark or a zero byte shows it. */
function xmlEncoding(bytes: Uint8Array): 'utf-8' | 'utf-16le' | 'utf-16be' {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0x00)) return 'utf-16le';
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0x00 && bytes[1] === 0x3c)) return 'utf-16be';
  return 'utf-8';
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
  /** w:docDefaults hide every run that doesn't set vanish itself. */
  everything: boolean;
  /** Style ids defined in the styles part. */
  known: Set<string>;
  /**
   * Style ids, in lower case, that hide text: a definition of the id, or of any style it is based on,
   * sets vanish. Ids are compared without regard to case, in case Word does (QUESTIONS.md Q22).
   */
  ids: Set<string>;
  /** Whether a default style (w:default) of each type hides text, for an element that names no style. */
  defaults: { paragraph: boolean; character: boolean; table: boolean };
}

/**
 * The styles that hide text, read conservatively (QUESTIONS.md Q22): a style hides text when any
 * definition of its id, or of a style it is based on, sets vanish in its run properties (a table
 * style's conditional ones included), even where a nearer level turns it off again.
 */
function hiddenStyles(text: string | undefined): HiddenStyles {
  const out: HiddenStyles = {
    everything: false,
    known: new Set(),
    ids: new Set(),
    defaults: { paragraph: false, character: false, table: false },
  };
  if (text === undefined) return out;
  const doc = parse(text);
  const hides = (at: Element): boolean => children(at, 'rPr').some((rPr) => vanish(rPr) === true);
  out.everything = all(doc, 'rPrDefault').some(hides);

  // Styles are keyed by id in lower case. One with no id is keyed '' (attr() never answers ''), so it
  // can be a default but never named.
  const dependents = new Map<string, string[]>();
  const hidden: string[] = [];
  const defaults: Array<{ type: string; key: string }> = [];
  for (const style of all(doc, 'style')) {
    const id = attr(style, 'styleId');
    const key = id === null ? '' : foldStyleId(id);
    if (id !== null) out.known.add(id);
    if (hides(style) || children(style, 'tblStylePr').some(hides)) hidden.push(key);
    for (const basedOn of children(style, 'basedOn')) {
      const base = attr(basedOn, 'val');
      if (base === null) continue;
      const list = dependents.get(foldStyleId(base));
      if (list === undefined) dependents.set(foldStyleId(base), [key]);
      else list.push(key);
    }
    if (['1', 'true', 'on'].includes(attr(style, 'default') ?? '')) {
      defaults.push({ type: attr(style, 'type') ?? 'paragraph', key });
    }
  }
  // Hidden spreads from a style to every style based on it, however far down.
  for (let key = hidden.pop(); key !== undefined; key = hidden.pop()) {
    if (out.ids.has(key)) continue;
    out.ids.add(key);
    for (const dependent of dependents.get(key) ?? []) hidden.push(dependent);
  }
  for (const { type, key } of defaults) {
    if (!out.ids.has(key)) continue;
    if (type === 'paragraph' || type === 'character' || type === 'table') out.defaults[type] = true;
  }
  return out;
}

/**
 * Removes every run whose text is hidden. A run that sets vanish itself decides; otherwise it is
 * hidden when any level hides it: the document defaults, its character style, its paragraph's style
 * or the style of any table it is in, a level that names no style (or one no style has exactly)
 * taking the default style of its type (QUESTIONS.md Q22).
 */
function dropHiddenRuns(doc: Document, hidden: HiddenStyles): void {
  const styleHides = (props: Element | undefined, local: string, fallback: boolean): boolean => {
    const [style] = props === undefined ? [] : children(props, local);
    const id = style === undefined ? null : attr(style, 'val');
    if (id === null) return fallback;
    // Hidden when the id hides in any letter case; a name no style has exactly also takes the default.
    if (hidden.ids.has(foldStyleId(id))) return true;
    return hidden.known.has(id) ? false : fallback;
  };
  const doomed: Element[] = [];
  for (const run of all(doc, 'r')) {
    const rPr = children(run, 'rPr')[0];
    const own = vanish(rPr);
    if (own === false) continue;
    let isHidden = own === true || hidden.everything || styleHides(rPr, 'rStyle', hidden.defaults.character);
    if (!isHidden) {
      const paragraph = ancestor(run, 'p');
      isHidden = styleHides(
        paragraph === null ? undefined : children(paragraph, 'pPr')[0],
        'pStyle',
        hidden.defaults.paragraph,
      );
    }
    for (let table = ancestor(run, 'tbl'); !isHidden && table !== null; table = ancestor(table, 'tbl')) {
      isHidden = styleHides(children(table, 'tblPr')[0], 'tblStyle', hidden.defaults.table);
    }
    if (isHidden) doomed.push(run);
  }
  for (const run of doomed) run.parentNode?.removeChild(run);
}

/** A style id compared without regard to letter case (QUESTIONS.md Q22). */
function foldStyleId(id: string): string {
  return id.toLowerCase();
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
interface TableNode {
  nodeName: string;
  childNodes: ArrayLike<TableNode>;
  textContent: string | null;
}

/** A node's children with one of the names. */
function childrenNamed(node: TableNode, names: readonly string[]): TableNode[] {
  return Array.from(node.childNodes).filter((child) => names.includes(child.nodeName.toUpperCase()));
}

/** mammoth's HTML as Markdown; tables become one row per line, so a price stays beside its service. */
function toMarkdown(html: string): string {
  const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
  turndown.remove(['img', 'script', 'style']);
  turndown.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => {
      // The table's own rows and cells only. A table nested in a cell is read once, as that cell's
      // text: searching every descendant row and cell of every table took cubic time (QUESTIONS.md Q23).
      const table = node as unknown as TableNode;
      const own: TableNode[] = [];
      for (const child of Array.from(table.childNodes)) {
        const name = child.nodeName.toUpperCase();
        if (name === 'TR') own.push(child);
        else if (name === 'THEAD' || name === 'TBODY' || name === 'TFOOT') {
          for (const row of childrenNamed(child, ['TR'])) own.push(row);
        }
      }
      const rows = own.map((row) =>
        childrenNamed(row, ['TD', 'TH']).map((cell) =>
          (cell.textContent ?? '').replace(/\s+/g, ' ').replace(/[\\|]/g, '\\$&').trim(),
        ),
      );
      if (rows.length === 0) return '';
      const width = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
      const line = (cells: string[]): string =>
        `| ${[...cells, ...new Array<string>(width - cells.length).fill('')].join(' | ')} |`;
      const [head, ...rest] = rows;
      return `\n\n${[line(head ?? []), line(new Array<string>(width).fill('---')), ...rest.map(line)].join('\n')}\n\n`;
    },
  });
  return turndown.turndown(html);
}
