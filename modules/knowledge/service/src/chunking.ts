// Chunking a document's extracted pages for search (7.6, 7.7). The design gives no chunk size; the
// reading is in QUESTIONS.md Q13: passages of at most CHUNK_MAX_TOKENS tokens, counted as the agent's
// results are (`knowledgeTokens`), so several of the top 8 fit in the 380 tokens a search returns.
// A chunk never crosses a page, and lines stay whole wherever they fit, so a price stays beside its
// service ("one table row per line", 7.7).

import { type DocumentLang, knowledgeTokens } from '@devresponse/voice-contracts';

/** The most tokens one chunk holds (QUESTIONS.md Q13). */
export const CHUNK_MAX_TOKENS = 100;

/** One extracted page, as the parser answered it and the document's files keep it. */
export interface PageText {
  n: number;
  text: string;
  source: 'text' | 'ocr';
  confidence?: number | undefined;
}

export interface Chunk {
  /** From 0, in reading order. */
  seq: number;
  text: string;
  page: number;
  source: 'text_layer' | 'ocr';
  ocrConfidence: number | null;
  language: DocumentLang;
  tokens: number;
}

/** Unicode format characters: zero-width and bidirectional controls among them (7.7 "Every file"). */
const FORMAT_CHARACTERS = /\p{Cf}/gu;
/** Control characters other than tab and line feed. */
const CONTROLS = /[^\P{Cc}\n\t]/gu;

/**
 * The text 7.7 lets reach the agent: NFKC, with format and control characters removed and spaces
 * tidied. The parser normalizes already; this runs again on what crosses its boundary (Q16).
 */
export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(FORMAT_CHARACTERS, '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROLS, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

const FRENCH = new Set(
  'le la les des du de un une et est sont pour avec sur dans au aux nous vous votre vos notre nos ce cette ces qui que pas plus heures ouvert fermé lundi mardi mercredi jeudi vendredi samedi dimanche prix rendez-vous'.split(
    ' ',
  ),
);
const ENGLISH = new Set(
  'the a an and is are for with on in at to of we you your our this that these which not more hours open closed monday tuesday wednesday thursday friday saturday sunday price appointment'.split(
    ' ',
  ),
);

/**
 * English or French, by counting common words of each (QUESTIONS.md Q14): it picks the full-text
 * configuration the chunk is stemmed with. A tie, or no common word at all, is English.
 */
export function chunkLanguage(text: string): DocumentLang {
  let fr = 0;
  let en = 0;
  for (const word of text.toLowerCase().match(/[\p{L}'-]+/gu) ?? []) {
    const bare = word.replace(/^[ldjmnst]'/, '');
    if (FRENCH.has(word) || FRENCH.has(bare)) fr += 1;
    if (ENGLISH.has(word)) en += 1;
  }
  if (/[àâçéèêëîïôûùüÿœ]/i.test(text)) fr += 1;
  return fr > en ? 'fr' : 'en';
}

/** Splits text that is over the cap into pieces that fit: at sentence ends, then between words. */
function pieces(line: string): string[] {
  if (knowledgeTokens(line) <= CHUNK_MAX_TOKENS) return [line];
  const sentences = (line.match(/[^.!?;]+(?:[.!?;]+|$)\s*/g) ?? []).map((s) => s.trim()).filter((s) => s !== '');
  if (sentences.length > 1) {
    return pack(sentences, ' ').flatMap((part) => (knowledgeTokens(part) > CHUNK_MAX_TOKENS ? pieces(part) : [part]));
  }
  const words = line.split(/\s+/);
  if (words.length > 1) {
    return pack(words, ' ').flatMap((part) => (knowledgeTokens(part) > CHUNK_MAX_TOKENS ? cutWord(part) : [part]));
  }
  return cutWord(line);
}

/** One "word" over the cap, such as a long run with no space: cut between code points. */
function cutWord(word: string): string[] {
  const points = Array.from(word);
  const size = CHUNK_MAX_TOKENS * 4;
  const out: string[] = [];
  for (let i = 0; i < points.length; i += size) out.push(points.slice(i, i + size).join(''));
  return out;
}

/** Joins parts in order while they fit under the cap. A part alone over the cap stays alone. */
function pack(parts: readonly string[], separator: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const part of parts) {
    const joined = current === '' ? part : `${current}${separator}${part}`;
    if (current !== '' && knowledgeTokens(joined) > CHUNK_MAX_TOKENS) {
      out.push(current);
      current = part;
    } else {
      current = joined;
    }
  }
  if (current !== '') out.push(current);
  return out;
}

/** The chunks of a document's pages, in reading order. Blank pages give none. */
export function chunkPages(pages: readonly PageText[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const page of [...pages].sort((a, b) => a.n - b.n)) {
    const text = normalizeText(page.text);
    if (text === '') continue;
    // Paragraphs first, then lines, each kept whole when it fits.
    const lines = text
      .split(/\n{2,}/)
      .flatMap((paragraph) => paragraph.split('\n'))
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .flatMap(pieces);
    for (const piece of pack(lines, '\n')) {
      chunks.push({
        seq: chunks.length,
        text: piece,
        page: page.n,
        source: page.source === 'ocr' ? 'ocr' : 'text_layer',
        ocrConfidence: page.source === 'ocr' ? (page.confidence ?? null) : null,
        language: chunkLanguage(piece),
        tokens: knowledgeTokens(piece),
      });
    }
  }
  return chunks;
}
