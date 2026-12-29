// What the email module reads out of a mail's headers and text: addresses, subjects for threading,
// Message-IDs, the first 280 characters, and the text of an HTML body. Plain functions, no I/O.

/** How much of a text an event and a mail's snippet carry. */
export const PREVIEW_CHARS = 280;
/** How much of a mail's text the database keeps for search. */
export const SEARCH_TEXT_CHARS = 20_000;
/** The most Message-IDs a mail's References keeps: the thread's first and its latest. */
export const REFERENCES_MAX = 20;

const ADDRESS = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

/** An address in lower case, or null when `value` isn't one (`name@example.com`, at most 254 characters). */
export function normalizeAddress(value: string): string | null {
  const address = value.trim().toLowerCase();
  return address.length <= 254 && ADDRESS.test(address) ? address : null;
}

/**
 * The address and display name of `Ana Silva <ana@example.com>`, `"Silva, Ana" <ana@example.com>` or a
 * bare address; null when it holds no address.
 */
export function parseMailbox(value: string): { address: string; name: string | null } | null {
  const trimmed = value.trim();
  const open = trimmed.lastIndexOf('<');
  const close = trimmed.lastIndexOf('>');
  if (open >= 0 && close > open) {
    const address = normalizeAddress(trimmed.slice(open + 1, close));
    if (address === null) return null;
    const name = trimmed
      .slice(0, open)
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    return { address, name: name === '' ? null : name };
  }
  const address = normalizeAddress(trimmed);
  return address === null ? null : { address, name: null };
}

/** Every address in a list of mailboxes, each once, in order; what isn't an address is left out. */
export function addressesOf(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const found = parseMailbox(value);
    if (found !== null && !out.includes(found.address)) out.push(found.address);
  }
  return out;
}

/** `Maple Dental <hello@maple.example>`, quoting a name with characters a header must quote. */
export function formatMailbox(address: string, name: string | null): string {
  if (name === null || name.trim() === '') return address;
  const clean = name.replace(/[\r\n"\\]+/g, ' ').trim();
  return /[^\w .'-]/.test(clean) ? `"${clean}" <${address}>` : `${clean} <${address}>`;
}

// Each part has one way to match, so a long run of spaces can't make it slow.
const REPLY_PREFIX = /^\s*(?:(?:re|fwd?|aw|sv|antw|tr|rv|vs)\s*(?:\[\d+\]\s*)?:\s*)+/i;

/** A subject without its Re:/Fwd: prefixes, its spaces collapsed, in lower case: how a thread is matched. */
export function normalizeSubject(subject: string | null): string {
  if (subject === null) return '';
  return subject.replace(REPLY_PREFIX, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 998);
}

/** The subject of an answer in a thread: the thread's own, with `Re: ` in front once. */
export function replySubject(subject: string | null): string {
  const base = (subject ?? '').replace(REPLY_PREFIX, '').trim();
  return base === '' ? 'Re:' : `Re: ${base}`;
}

/** A Message-ID with its angle brackets and no spaces, or null when it isn't one. */
export function normalizeMessageId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const bare = value.trim().replace(/^<|>$/g, '').replace(/\s+/g, '');
  if (bare === '' || bare.length > 900 || /[<>]/.test(bare)) return null;
  return `<${bare}>`;
}

/** The Message-IDs a References or In-Reply-To header names, in order, each once. */
export function messageIdsOf(value: string | readonly string[] | null | undefined): string[] {
  if (value === null || value === undefined) return [];
  const parts = typeof value === 'string' ? [value] : value;
  const out: string[] = [];
  for (const part of parts) {
    const found = part.match(/<[^<>\s]+>/g) ?? part.split(/\s+/);
    for (const one of found) {
      const id = normalizeMessageId(one);
      if (id !== null && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** The part of `<local@domain>` before the `@`: a vendor's own message ID, from which it makes the Message-ID. */
export function localPartOf(messageId: string): string {
  const bare = messageId.replace(/^<|>$/g, '');
  const at = bare.lastIndexOf('@');
  return at < 0 ? bare : bare.slice(0, at);
}

/** The References of a mail answering `parent`: its References then its own Message-ID, the first and the latest kept. */
export function referencesAfter(parent: { references: readonly string[]; messageId: string }): string[] {
  const all = [...parent.references.filter((one) => one !== parent.messageId), parent.messageId];
  if (all.length <= REFERENCES_MAX) return all;
  return [all[0] as string, ...all.slice(all.length - (REFERENCES_MAX - 1))];
}

/** The first `max` characters, whole code points, its spaces collapsed. */
export function preview(text: string, max: number = PREVIEW_CHARS): string {
  const points = Array.from(text.replace(/\s+/g, ' ').trim());
  return points.length <= max ? points.join('') : points.slice(0, max).join('');
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** The readable text of an HTML body: no scripts, styles or tags; line breaks where blocks end. */
export function htmlToText(html: string): string {
  return tagsToText(withoutElements(html, HIDDEN_ELEMENTS))
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name.startsWith('#x') || name.startsWith('#X')) return codePoint(Number.parseInt(name.slice(2), 16), whole);
      if (name.startsWith('#')) return codePoint(Number.parseInt(name.slice(1), 10), whole);
      return ENTITIES[name.toLowerCase()] ?? whole;
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*(\n\s*)+/g, '\n\n')
    .trim();
}

const HIDDEN_ELEMENTS = ['script', 'style', 'head'] as const;

const BLOCK_END = /^\/(?:p|div|li|tr|h[1-6]|blockquote)\s*$/i;
const LINE_BREAK = /^br\s*\/?$/i;

/**
 * `html` with every tag taken out, in one pass from left to right: a line break for `<br>` and where a
 * block ends, nothing for any other tag. A `<` with no `>` after it, and a stray `>`, are dropped too,
 * so no tag is left however the markup is broken or nested. One in the text is written `&lt;` or
 * `&gt;`, and decoded after this, into text that is never read as HTML.
 */
function tagsToText(html: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const open = html.indexOf('<', at);
    const text = html.slice(at, open === -1 ? html.length : open);
    out += text.replaceAll('>', '');
    if (open === -1) return out;
    const close = html.indexOf('>', open + 1);
    if (close === -1) return out;
    const tag = html.slice(open + 1, close);
    if (LINE_BREAK.test(tag) || BLOCK_END.test(tag)) out += '\n';
    at = close + 1;
  }
}

/**
 * `html` without these elements and what they hold, each replaced by a space: one pass from left to
 * right, so the time grows with the length whatever the text (no regular expression to backtrack).
 * An element that is never closed takes the rest of the text with it.
 */
function withoutElements(html: string, names: readonly string[]): string {
  let out = '';
  let at = 0;
  for (;;) {
    const open = html.indexOf('<', at);
    if (open === -1) return out + html.slice(at);
    const name = names.find((one) => startsTag(html, open + 1, one));
    if (name === undefined) {
      out += html.slice(at, open + 1);
      at = open + 1;
      continue;
    }
    out += `${html.slice(at, open)} `;
    let close = html.indexOf('</', open);
    while (close !== -1 && !startsTag(html, close + 2, name)) close = html.indexOf('</', close + 2);
    if (close === -1) return out;
    const end = html.indexOf('>', close);
    if (end === -1) return out;
    at = end + 1;
  }
}

/** Whether `name` starts at `at`, in any case, as a whole tag name. */
function startsTag(html: string, at: number, name: string): boolean {
  if (html.slice(at, at + name.length).toLowerCase() !== name) return false;
  const next = html[at + name.length];
  return next === undefined || !/[a-z0-9-]/i.test(next);
}

function codePoint(value: number, fallback: string): string {
  return Number.isInteger(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : fallback;
}
