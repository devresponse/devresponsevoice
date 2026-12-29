// An answer's text as pieces to show: plain text, bold and links, never HTML (design 21.6). Only http
// and https addresses written out in the text become links.

export type Piece = { kind: 'text' | 'bold'; text: string } | { kind: 'link'; text: string; href: string };

const TOKEN = /\*\*([^*\n]+)\*\*|https?:\/\/[^\s<>"'“”«»]+/gi;

export function piecesOf(text: string): Piece[] {
  const pieces: Piece[] = [];
  let at = 0;
  const plain = (to: number) => {
    if (to > at) pieces.push({ kind: 'text', text: text.slice(at, to) });
  };
  for (const match of text.matchAll(TOKEN)) {
    if (match[1] !== undefined) {
      plain(match.index);
      pieces.push({ kind: 'bold', text: match[1] });
      at = match.index + match[0].length;
      continue;
    }
    const href = withoutTrail(match[0]);
    if (!URL.canParse(href)) continue;
    plain(match.index);
    pieces.push({ kind: 'link', text: href, href });
    at = match.index + href.length;
  }
  plain(text.length);
  return pieces;
}

/** An address without the punctuation that ends its sentence, or a bracket it doesn't open. */
function withoutTrail(url: string): string {
  let end = url.replace(/[.,;:!?*]+$/, '');
  while (end.endsWith(')') && !end.includes('(')) end = end.slice(0, -1).replace(/[.,;:!?*]+$/, '');
  return end;
}
