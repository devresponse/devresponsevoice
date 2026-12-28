// Text normalization (7.7 "Every file"; contracts Q94): NFKC, and no zero-width or bidirectional
// control characters, so that text hidden from a reader doesn't reach the agent. Hidden Word text is
// dropped earlier, in the DOCX reader. Line ends become \n, and other control characters go, except
// the tab.

/**
 * Zero-width characters, bidirectional embeddings, overrides, isolates and marks, invisible
 * operators, the word joiner, the byte order mark and the Arabic letter mark.
 */
const INVISIBLE = /[\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}\u{061C}\u{180E}]/gu;
/** C0 and C1 controls other than tab and line feed. */
function isControl(code: number): boolean {
  return (code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
}

function dropControls(text: string): string {
  let out = '';
  for (const char of text) if (!isControl(char.codePointAt(0) as number)) out += char;
  return out;
}

export function normalizeText(text: string): string {
  return dropControls(text.replace(/\r\n?/g, '\n'))
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

/** Whether the text has anything left to read once normalized: not only spaces and line ends. */
export function hasText(text: string): boolean {
  return /\S/u.test(text);
}
