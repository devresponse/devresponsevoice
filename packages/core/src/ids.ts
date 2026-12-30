// Prefixed IDs for Voice's own resources (design 10.4 "Format": `con_`, `msg_`, `task_`…).
// Organizations and kit users keep the kit's IDs unchanged (6.4), so nothing here makes those.
//
// Format: `<prefix>_<26 characters>`, such as `con_01kcq7m8z4a9h2v5x3e6t0w1rb`. The 26 characters are
// a ULID in lowercase Crockford base32: 48 bits of milliseconds since the epoch, then 80 random bits.
// IDs made later sort later (to the millisecond), which keeps B-tree inserts local and lets cursor
// pages follow creation order, and the random part makes them unguessable. Only letters, digits and
// `_` appear, so every ID passes IdSchema (1 to 128 characters) and the object key helpers'
// alphabet (contracts QUESTIONS.md Q187).

/** The prefix of each resource Voice makes IDs for. A new resource adds its prefix here. */
export const ID_PREFIXES = {
  agent: 'agt',
  phoneNumber: 'num',
  trunk: 'trk',
  contact: 'con',
  call: 'call',
  callLeg: 'leg',
  callCommand: 'cmd',
  deletion: 'del',
  message: 'msg',
  callTask: 'task',
  codeMessage: 'cdm',
  campaign: 'cmp',
  consent: 'cns',
  credential: 'cred',
  upload: 'upl',
  document: 'doc',
  chunk: 'chk',
  appointment: 'appt',
  appointmentChangeRequest: 'acr',
  availabilityRule: 'avr',
  service: 'svc',
  orgFact: 'fact',
  webhookEndpoint: 'whe',
  webhookDelivery: 'whd',
  voicemail: 'vm',
  billingCheckout: 'chko',
  billingRun: 'brun',
  chatWidget: 'chw',
  chatConversation: 'chc',
  chatMessage: 'chm',
  chatChannel: 'cha',
  qrCode: 'qrc',
} as const;
export type IdKind = keyof typeof ID_PREFIXES;
export type IdPrefix = (typeof ID_PREFIXES)[IdKind];

const PREFIX = /^[a-z]{2,8}$/;
const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';
const TIME_CHARS = 10;
const RANDOM_CHARS = 16;
/** The largest time 10 base32 characters hold: 2^48 - 1 ms, in the year 10889. */
const MAX_TIME = 2 ** 48 - 1;

/** Every ID this module makes matches this. */
export const PREFIXED_ID = /^[a-z]{2,8}_[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * A new ID for a kind of resource, such as `newId('contact')`. `now` is the creation time in
 * milliseconds; tests pass a fixed one. The random part comes from the Web Crypto API.
 */
export function newId(kind: IdKind, now: number = Date.now()): string {
  return newPrefixedId(ID_PREFIXES[kind], now);
}

/** A new ID with any prefix of 2 to 8 lowercase letters, for a resource ID_PREFIXES doesn't list yet. */
export function newPrefixedId(prefix: string, now: number = Date.now()): string {
  if (!PREFIX.test(prefix)) throw new TypeError(`an ID prefix is 2 to 8 lowercase letters: ${JSON.stringify(prefix)}`);
  if (!Number.isInteger(now) || now < 0 || now > MAX_TIME) throw new RangeError(`not a time in milliseconds: ${now}`);
  let time = '';
  let rest = now;
  for (let i = 0; i < TIME_CHARS; i++) {
    time = CROCKFORD.charAt(rest % 32) + time;
    rest = Math.floor(rest / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(RANDOM_CHARS));
  let random = '';
  // Each byte gives 5 bits; 16 characters are the 80 random bits.
  for (const byte of bytes) random += CROCKFORD.charAt(byte & 31);
  return `${prefix}_${time}${random}`;
}

/** Whether a value is an ID this module made, optionally of one kind. */
export function isPrefixedId(value: unknown, kind?: IdKind): value is string {
  if (typeof value !== 'string' || !PREFIXED_ID.test(value)) return false;
  return kind === undefined || value.startsWith(`${ID_PREFIXES[kind]}_`);
}

/** The creation time an ID carries, in milliseconds. */
export function idTime(id: string): number {
  if (!PREFIXED_ID.test(id)) throw new TypeError(`not a prefixed ID: ${JSON.stringify(id)}`);
  const time = id.slice(id.indexOf('_') + 1, id.indexOf('_') + 1 + TIME_CHARS);
  let ms = 0;
  for (const char of time) ms = ms * 32 + CROCKFORD.indexOf(char);
  return ms;
}
