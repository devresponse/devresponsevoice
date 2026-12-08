// Removes secrets, real phone numbers, account identifiers, names, call audio and (by default) what
// was said from everything the recorder writes (AGENTS.md "Secrets and data"; QUESTIONS.md Q1 to Q3).
// The same real value always becomes the same stand-in within a run, and a stand-in is never changed
// by a second pass, so text that was cleaned once and is cleaned again still agrees with the recording.

export interface RedactorOptions {
  /**
   * Name and value of every secret the scripts hold. Values shorter than 6 characters are ignored
   * (env.ts refuses a secret shorter than 8). A secret that begins with `whsec_` is also removed in
   * its bare form, the part after the prefix, which is how some tools print it.
   */
  secrets?: Readonly<Record<string, string>>;
  /** The tunnel's origin, which names the operator's machine: replaced by PLACEHOLDER_ORIGIN. */
  publicOrigin?: string;
  /** Keep transcript text as said. Default false: letters and digits become `x`. */
  keepTranscripts?: boolean;
  /**
   * Numbers the run knows, in E.164. Every spelling of them (E.164, 11 digits, the 10-digit national
   * form, with spaces, dashes, dots or parentheses) is replaced wherever it stands between characters
   * that are not letters or digits, by the stand-in of the E.164 form. Inside a longer run of letters
   * and digits (a hash, a SIP branch) the same digits are not a phone number and stay. Numbers the
   * redactor maps on sight are treated the same way.
   */
  phoneNumbers?: readonly string[];
  /**
   * Exact values that name the operator's account, such as the trunk domain and the digest username.
   * Each occurrence, in any letter case, becomes the record's key in angle brackets (`<NAME>`).
   * Values shorter than 4 characters are ignored. A value that is a Twilio trunk domain
   * (`label.pstn.twilio.com`) also covers its localized forms (`label.pstn.ashburn.twilio.com`) and the
   * label by itself, where it stands as a whole word.
   */
  identifiers?: Readonly<Record<string, string>>;
}

export const PLACEHOLDER_ORIGIN = 'https://phase0.example';
export const REDACTED = '<redacted>';

const SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-twilio-signature',
  'webhook-signature',
  'i-twilio-idempotency-token',
]);
/** Key names whose values are dropped whole: anything that says password, secret, API key or token. */
const SECRET_KEYS = /password|passwd|secret|api_?key|^authorization$|token$/i;
/** The same without `token$`: a number under a name that only ends in "token" is a count, not a credential. */
const SECRET_KEYS_ANY_VALUE = /password|passwd|secret|api_?key|^authorization$/i;
/** Key names that hold a phone number, so a value of bare digits (a national number) is one too. */
const PHONE_KEYS =
  /^(to|from|called|caller|callee|called_?via|forwarded_?from|phone_?number|caller_?number|caller_?id|outgoing_?caller_?id|destination)$/i;
const BARE_DIGITS = /^[0-9]{7,15}$/;
/** The same names in a query string or a form body read as text, in any letter case. */
const PHONE_PARAM =
  /((?:^|[^A-Za-z0-9_])(?:To|From|Called|Caller|CalledVia|ForwardedFrom|PhoneNumber)=)([0-9]{7,15})(?![0-9A-Za-z])/gi;
/** Twilio parameters that describe the caller or carry what was keyed in: always masked. `*Country` stays. */
const PERSONAL_KEYS =
  /^(?:caller|callee|called|first|last|full|given|family|display)_?name$|^digits$|^[A-Za-z]+(?:City|State|Zip)$/i;
/** Of those, the ones that carry what was keyed in, where `#` and `*` are keys too. */
const KEYED_KEYS = /^digits$/i;
/** Twilio parameters that carry what was said: masked unless transcripts are kept. */
const SAID_KEYS = /^(?:(?:Unstable)?SpeechResult|TranscriptionText|speech_result|transcription_text)$/;
/** Twilio parameters that quote a SIP header (`SipHeader_X-Name`, `DialSipHeader_X-Name`): the header's name. */
const SIP_HEADER_KEYS = /^(?:Dial)?SipHeader_(.+)$/i;
/** SIP headers that say how a call is built. Their values are kept, cleaned as text. */
const STRUCTURAL_HEADERS = new Set([
  'call-id',
  'cseq',
  'via',
  'max-forwards',
  'content-type',
  'content-length',
  'user-agent',
  'allow',
  'supported',
  'x-twilio-callsid',
  'x-twilio-verstat',
  'x-dr-task',
  'x-p0-attempt',
]);
/** SIP headers that hold an address: the phone number and the display name in them are replaced. */
const ADDRESS_HEADERS = new Set(['from', 'to', 'contact', 'p-asserted-identity', 'remote-party-id', 'diversion']);
/** A credential after its scheme, wherever it is quoted: `Basic dXNlcjpwYXNz…`, `Bearer sk-…`. */
const AUTH_SCHEME = /\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]{16,}/g;
// Twilio SIDs: two capital letters and exactly 32 hex digits. Nothing is required before them, so a
// SID is found after a percent escape (`%2FAC…`), a letter (`PACA…` in a page token) or an underscore.
const SID = /([A-Z]{2})[0-9a-f]{32}(?![0-9a-f])/g;
// Where an identifier or a number may begin: after anything that is not a letter or digit, or after a
// percent escape (`sip%3Aproj_…`, `%224155550100%22`).
const TOKEN_START = '(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2}))';
// OpenAI IDs: a known prefix, an underscore (or a dash, for `org-` only), and six or more letters and
// digits. After `proj_`, `sess_`, `live_`, `rtc_`, `resp_` and `evt_` any such tail is an ID: these
// prefixes are not English words, and an ID of letters alone is possible. After the other prefixes,
// which are words (`key_expired`, `user_agent`, `event_stream`), the tail must look random: a digit
// and a letter in it, and not just a lower-case word followed by a number (`org-chart2024`). A dash
// after any prefix but `org` is no ID (`live-delegation`, `text/event-stream`).
const OPENAI_ID = new RegExp(
  `${TOKEN_START}(?:(proj|sess|live|rtc|resp|evt)_|(?:(org|event|wh|user|key)_|(org)-)` +
    '(?=[A-Za-z0-9]*[0-9])(?=[0-9]*[A-Za-z])(?![a-z]+[0-9]+(?![A-Za-z0-9])))' +
    '[A-Za-z0-9]{6,}(?![A-Za-z0-9])',
  'g',
);
const EMAIL = /(?<![A-Za-z0-9._+%-])[A-Za-z0-9._+-]+(?:@|%40)(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
/** The user part of a SIP address has the shape of an e-mail address and is not one. */
const SIP_SCHEME_BEFORE = /sips?(?::|%3A)[^\s@"']*$/i;
/** A quoted display name before a SIP or tel address: `"JOHN SMITH" <sip:…>`, also JSON-escaped. */
const DISPLAY_NAME = /(\\?")([^"\\]*)(\\?"\s*<(?:sips?|tel):)/gi;
/** The same without quotes, which is only safe to read in a value known to be a SIP header. */
// The name starts at a character that is not a space: were it allowed to start with spaces, the
// leading `\s*` and the name would share them in every possible way, and a value of n spaces would
// take n squared steps.
const BARE_DISPLAY_NAME = /^(\s*)([^"<>\s](?:[^"<>]*[^"<>\s])?)(\s*<(?:sips?|tel):)/i;
// Phone numbers, tried in this order at each position, in one pass so a stand-in is never read again:
//   1. North American numbers written with separators: after +1 any of space, dot or dash; without
//      the plus, parentheses or at least one dot or dash (three plain numbers in a row, such as
//      `250 300 1200`, are counts far more often than a number);
//   2. other numbers written that way, which need their plus and at least eight digits;
//   3. E.164 with its plus, literal or form-encoded once or twice;
//   4. the bare digits of a sip: or tel: URI, with the colon literal or percent-encoded once or twice.
// Bare digits anywhere else are left alone (they are timestamps and durations far more often: epoch
// seconds are 10 digits, as a national number is), unless they are a number the run knows
// (`phoneNumbers`, and every number mapped on sight). The key names above catch the national numbers
// Twilio's parameters carry, and STANDALONE_NATIONAL below is applied only where a number is expected.
const NPA = '[2-9][0-9]{2}';
const PHONE = new RegExp(
  [
    String.raw`(?<![\w.+-])(?:\+1[ .-]?(?:\(${NPA}\) ?|${NPA}[ .-])[0-9]{3}[ .-][0-9]{4}|(?:1[ .-]?)?(?:\(${NPA}\) ?[0-9]{3}[ .-]|${NPA}[.-][0-9]{3}[ .-]|${NPA} [0-9]{3}[.-])[0-9]{4})(?![0-9])`,
    String.raw`\+[1-9][0-9]{0,2}(?:[ .-]?\([0-9]{1,4}\)|[ .-][0-9]{1,4}){2,5}(?![0-9])`,
    String.raw`(\+|%2B|%252B)([1-9][0-9]{7,14})\b`,
    String.raw`\b(sips?(?::|%3A|%253A)|tel(?::|%3A|%253A))([0-9]{10,15})\b`,
  ].join('|'),
  'gi',
);
/**
 * A run of exactly 10 digits, or 11 that start with 1, standing by itself: a North American number
 * nobody has seen in a recognisable form. It is replaced only where a phone number is what such digits
 * most likely are: in the value of a SIP header, in a Twilio `SipHeader_` or `DialSipHeader_`
 * parameter, and in TwiML's <Number>, <Dial> and callerId. Everywhere else a standalone run of 10
 * digits is left alone, because epoch seconds are 10 digits too and the recordings are full of them.
 */
const STANDALONE_NATIONAL = new RegExp(`${TOKEN_START}(?:1[0-9]{10}|[0-9]{10})(?![0-9A-Za-z])`, 'g');
/** The text of TwiML's <Number> and <Dial>, and the callerId attribute. `[^<>]` keeps each scan short. */
const TWIML_NUMBER = /(<(Number|Dial)\b[^<>]*>)([^<>]*)(?=<)/gi;
const TWIML_CALLER_ID = /(\bcallerId\s?=\s?["'])([^"'<>]*)(?=["'])/gi;
/** A known number is not looked for in the length a message announces. */
const CONTENT_LENGTH_BEFORE = /content-length["']?\s?[:=]\s?["']?$/i;
/** Audio is the only thing this long in the base64 alphabet alone; a hash is 128 characters at most. */
const LONG_BASE64 = /^[A-Za-z0-9+/_-]{256,}={0,2}$/;
/** On the sideband nothing but audio is base64 at all, so the floor is far lower: 48 bytes. */
const SIDEBAND_BASE64 = /^[A-Za-z0-9+/_-]{64,}={0,2}$/;
const SIZE_MARK = /^<(?:audio|base64):[0-9]+ (?:base64 )?characters>$/;
/** More parameters than any webhook carries. A query or form with more is dropped whole (see `url`). */
const MAX_PARAMS = 2_000;
/** One whole URL or path with a query, which is redacted parameter by parameter. */
const URL_WITH_QUERY = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|\/)[^\s?]*\?[^\s=]*=\S*$/;
/**
 * Sideband keys whose strings say how a message is built, not what was said. Every other string in a
 * sideband message is masked unless transcripts are kept. The name of a SIP header quoted as a name
 * and value pair is structural too.
 */
const STRUCTURAL_KEYS = new Set([
  'type',
  'event_id',
  'client_event_id',
  'id',
  'delegation_id',
  'response_id',
  'item_id',
  'call_id',
  'session_id',
  'object',
  'role',
  'status',
  'reason',
  'code',
  'target',
  'param',
  'model',
  'voice',
]);
/** A structural value is one token. Anything with a space in it is a sentence, whatever its key says. */
const STRUCTURAL_VALUE = /^\S{1,200}$/;
const SIP_HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]*$/;
const DTMF_KEYS = /^(?:digits?|tones?|dtmf)$/i;
/** In a DTMF message only these say how the message is built; everything else is what was keyed in. */
const DTMF_KEPT_KEYS = new Set(['type', 'event_id', 'client_event_id']);
/** One token that has the shape of a phone number: nothing but digits and separators. */
const PHONE_SHAPE = /^\+?[0-9][0-9().-]*$/;
/** A Twilio trunk domain: the label, and the region when the domain is a localized one. */
const TRUNK_DOMAIN = /^(.+)\.pstn(?:\.[a-z0-9-]+)?\.twilio\.com$/i;

export function maskText(text: string): string {
  return text.replace(/[\p{L}\p{N}]/gu, 'x');
}

/** What was keyed in: `#` and `*` are keys too, so everything but white space is masked. */
function maskKeys(text: string): string {
  return text.replace(/\S/g, 'x');
}

function phoneShaped(token: string): boolean {
  return PHONE_SHAPE.test(token) && token.replace(/[^0-9]/g, '').length >= 7;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Bare digits that can be a phone number. A string that starts with 1 is a North American number
 * only at 11 digits, and no other country code starts with 1: at any other length it is a count or
 * a time (epoch seconds have 10 digits, milliseconds 13).
 */
function plausibleNumber(digits: string): boolean {
  return BARE_DIGITS.test(digits) && !(digits.startsWith('1') && digits.length !== 11);
}

/**
 * Matches a secret as written, percent-encoded (by any encoder: all characters or only some, hex in
 * either case, a space as `+`), or any mix of the two.
 */
function secretPattern(secret: string): RegExp {
  const encoder = new TextEncoder();
  let source = '';
  for (const char of secret) {
    const percent = [...encoder.encode(char)]
      .map((byte) => {
        const hex = byte.toString(16).padStart(2, '0');
        return `%${[...hex].map((digit) => (/[a-f]/.test(digit) ? `[${digit}${digit.toUpperCase()}]` : digit)).join('')}`;
      })
      .join('');
    source += `(?:${escapeRegExp(char)}|${percent}${char === ' ' ? '|\\+' : ''})`;
  }
  return new RegExp(source, 'g');
}

/**
 * The parts of base64 text that a secret fixes wherever it sits in the encoded bytes: how a secret
 * hides inside `Basic base64(user:secret)`. One part for each of the three alignments.
 */
function base64Parts(secret: string): string[] {
  const parts = new Set<string>();
  const bytes = Buffer.from(secret, 'utf8');
  for (let offset = 0; offset < 3; offset += 1) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const part = encoded.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    // A shorter part could match ordinary text.
    if (part.length < 8) continue;
    parts.add(part);
    parts.add(part.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return [...parts];
}

/** Every spelling of one known number, without its plus: digits with optional separators between them. */
function spellings(digits: string): string {
  if (digits.length === 11 && digits.startsWith('1')) {
    return String.raw`(?:1[ .-]?)?\(?${digits.slice(1, 4)}\)?[ .-]?${digits.slice(4, 7)}[ .-]?${digits.slice(7)}`;
  }
  return [...digits].join('[ ().-]{0,2}');
}

/** Percent-encodes a redacted query value, leaving the angle brackets and colon of a stand-in readable. */
function encodeQueryValue(text: string): string {
  return encodeURIComponent(text).replace(/%3C/g, '<').replace(/%3E/g, '>').replace(/%3A/g, ':');
}

interface SecretForms {
  name: string;
  pattern: RegExp;
  /** Other spellings replaced as plain text: JSON-escaped, and inside base64. */
  literals: string[];
}

/** What a sideband value inherits from the messages around it. */
interface SidebandContext {
  key: string | undefined;
  /** The value sits under a structural key, or is the name of a SIP header. */
  structural: boolean;
  /** An enclosing message is an audio event, so its `delta` is audio. */
  audio: boolean;
  /** An enclosing message is a DTMF event, so whatever it carries is what was keyed in. */
  dtmf: boolean;
}

export class Redactor {
  readonly #secretValues: Readonly<Record<string, string>>;
  readonly #secrets: SecretForms[];
  readonly #origin: string | undefined;
  readonly #host: string | undefined;
  readonly #keepTranscripts: boolean;
  readonly #identifiers = new Map<string, string>();
  readonly #identifierPattern: RegExp | undefined;
  /** The forms derived from a trunk domain, each with the stand-in it gets. */
  readonly #derived: Array<{ pattern: RegExp; mark: string }> = [];
  /** Real digits to stand-in digits, and every stand-in to itself. */
  readonly #phones = new Map<string, string>();
  /** The numbers given at the start: no stand-in may be one of them. */
  readonly #reserved = new Set<string>();
  /** The national spelling of each North American stand-in, which a second pass must leave alone. */
  readonly #nationalStandIns = new Set<string>();
  /** Real numbers, by their digits, whose every spelling is replaced. */
  readonly #known: string[] = [];
  #knownPattern: RegExp | undefined;
  #phoneCount = 0;
  readonly #ids = new Map<string, string>();
  #idCount = 0;
  readonly #emails = new Map<string, string>();
  #secretsOnly = false;

  constructor(options: RedactorOptions = {}) {
    this.#secretValues = { ...(options.secrets ?? {}) };
    this.#secrets = Object.entries(this.#secretValues)
      // The bare form of a webhook secret, without its `whsec_` prefix, is the same secret.
      .flatMap(
        ([name, value]): Array<[string, string]> =>
          value.startsWith('whsec_')
            ? [
                [name, value],
                [name, value.slice('whsec_'.length)],
              ]
            : [[name, value]],
      )
      .filter(([, value]) => value.length >= 6)
      // Longest first, so a secret that contains another is replaced whole.
      .sort((a, b) => b[1].length - a[1].length)
      .map(([name, value]) => {
        // JSON-escaped once, and twice (JSON quoted inside JSON).
        const escaped = JSON.stringify(value).slice(1, -1);
        const twice = JSON.stringify(escaped).slice(1, -1);
        return {
          name,
          pattern: secretPattern(value),
          literals: [...(escaped === value ? [] : [twice, escaped]), ...base64Parts(value)],
        };
      });
    this.#origin = options.publicOrigin;
    try {
      this.#host = options.publicOrigin === undefined ? undefined : new URL(options.publicOrigin).host;
    } catch {
      // Not a URL: it is still replaced as text.
      this.#host = undefined;
    }
    this.#keepTranscripts = options.keepTranscripts ?? false;

    const identifiers = Object.entries(options.identifiers ?? {})
      .filter(([, value]) => value.length >= 4)
      .sort((a, b) => b[1].length - a[1].length);
    const spelled: string[] = [];
    // Tried after every exact value: the forms derived from a trunk domain.
    const derived: string[] = [];
    for (const [name, value] of identifiers) {
      for (const spelling of new Set([value, encodeURIComponent(value)])) {
        if (this.#identifiers.has(spelling.toLowerCase())) continue;
        this.#identifiers.set(spelling.toLowerCase(), `<${name}>`);
        spelled.push(escapeRegExp(spelling));
      }
      const label = TRUNK_DOMAIN.exec(value)?.[1];
      if (label === undefined || label.length < 4) continue;
      // The localized domain names the same trunk, and the label alone names the account's trunk
      // wherever Twilio quotes it. The label is replaced only as a whole word.
      const source = `(?<![A-Za-z0-9-])${escapeRegExp(label)}(?:\\.pstn(?:\\.[a-z0-9-]+)?\\.twilio\\.com|(?![A-Za-z0-9]))`;
      derived.push(source);
      this.#derived.push({ pattern: new RegExp(`^${source}$`, 'i'), mark: `<${name}>` });
    }
    if (spelled.length > 0) {
      // The stand-ins come first in the pattern and are kept, so a value that happens to be part of
      // a stand-in's name is not replaced inside it.
      const marks = identifiers.map(([name]) => escapeRegExp(`<${name}>`));
      this.#identifierPattern = new RegExp([...marks, ...spelled, ...derived].join('|'), 'gi');
    }

    const numbers = (options.phoneNumbers ?? [])
      .map((number) => number.replace(/[^0-9]/g, ''))
      .filter((digits) => BARE_DIGITS.test(digits));
    for (const digits of numbers) this.#reserved.add(digits);
    for (const digits of numbers) this.#e164(digits);
  }

  /**
   * A redactor that removes only the secrets (the same list, the credential headers and the
   * secret-named fields) and nothing else: for lines printed on the operator's terminal, where real
   * SIDs and phone numbers must stay readable.
   */
  secretsOnly(): Redactor {
    const only = new Redactor({ secrets: this.#secretValues });
    only.#secretsOnly = true;
    return only;
  }

  /**
   * A fictional number for a real one, both as bare digits: +1 NPA 555 01xx for North America, which
   * no subscriber holds. Ten digits are a North American number without its 1, and get the stand-in
   * of the same number written with it. After 100 numbers the stand-ins grow a digit, which makes
   * them too long to be anyone's number, so they never wrap around and never collide.
   */
  phone(digits: string): string {
    return digits.length === 10 && /^[2-9]/.test(digits) ? this.#national(digits) : this.#e164(digits);
  }

  /** The stand-in for a whole number (country code first, no plus). A stand-in is its own stand-in. */
  #e164(digits: string): string {
    const known = this.#phones.get(digits);
    if (known !== undefined) return known;
    let fake: string;
    do {
      const n = String(this.#phoneCount).padStart(2, '0');
      this.#phoneCount += 1;
      fake =
        digits.length === 11 && digits.startsWith('1')
          ? `1${digits.slice(1, 4)}55501${n}`
          : `${digits.slice(0, 2)}${'0'.repeat(Math.max(0, digits.length - 4))}${n}`;
      // Never the number itself, a stand-in already given out, or a number the run knows to be real.
    } while (fake === digits || this.#phones.has(fake) || this.#reserved.has(fake));
    this.#phones.set(digits, fake);
    this.#phones.set(fake, fake);
    if (fake.startsWith('1')) this.#nationalStandIns.add(fake.slice(1));
    this.#known.push(digits);
    this.#knownPattern = undefined;
    return fake;
  }

  /**
   * Bare digits known to be a phone number. Ten digits are a North American number without its 1,
   * and get the stand-in of the same number written with it, so both spellings stay one number.
   */
  #national(digits: string): string {
    if (this.#nationalStandIns.has(digits)) return digits;
    return digits.length === 10 ? this.#e164(`1${digits}`).slice(1) : this.#e164(digits);
  }

  /**
   * Every spelling of every number seen so far, standing between characters that are not letters or
   * digits. Inside a longer run (`sha 4155550100abcdef`, `branch=z9hG4bK4155550100`) the same digits
   * are part of a hash or a token, and replacing them there would break what the token is.
   */
  #knownNumbers(): RegExp | undefined {
    if (this.#known.length === 0) return undefined;
    this.#knownPattern ??= new RegExp(
      `(?:(\\+|%2B|%252B)|${TOKEN_START})(?:${this.#known.map(spellings).join('|')})(?![0-9A-Za-z])`,
      'gi',
    );
    return this.#knownPattern;
  }

  #id(real: string, prefix: string, width: number, pad: string): string {
    const known = this.#ids.get(real);
    if (known !== undefined) return known;
    this.#idCount += 1;
    const fake = `${prefix}${String(this.#idCount).padStart(width, pad)}`;
    this.#ids.set(real, fake);
    // A stand-in is its own stand-in, so text that is redacted twice does not change.
    this.#ids.set(fake, fake);
    return fake;
  }

  #email(real: string): string {
    const key = real.toLowerCase().replace('%40', '@');
    const known = this.#emails.get(key);
    if (known !== undefined) return known;
    const fake = `<email:${this.#emails.size + 1}>`;
    this.#emails.set(key, fake);
    return fake;
  }

  /** A display name: a phone number gets its stand-in, anything with a letter in it is masked. */
  #displayName(name: string): string {
    if (/\p{L}/u.test(name)) return maskText(name);
    const bare = name.trim();
    return plausibleNumber(bare) ? name.replace(bare, this.#national(bare)) : name;
  }

  #removeSecrets(input: string): string {
    let out = input;
    for (const secret of this.#secrets) {
      const mark = `<redacted:${secret.name}>`;
      out = out.replace(secret.pattern, mark);
      for (const literal of secret.literals) out = out.split(literal).join(mark);
    }
    return out.replace(AUTH_SCHEME, (_m, scheme: string) => `${scheme} ${REDACTED}`);
  }

  text(input: string): string {
    let out = this.#removeSecrets(input);
    if (this.#secretsOnly) return out;
    if (this.#identifierPattern !== undefined) {
      out = out.replace(
        this.#identifierPattern,
        (match) =>
          this.#identifiers.get(match.toLowerCase()) ??
          this.#derived.find((form) => form.pattern.test(match))?.mark ??
          match,
      );
    }
    if (this.#origin !== undefined) {
      out = out.split(this.#origin).join(PLACEHOLDER_ORIGIN);
      out = out.split(encodeURIComponent(this.#origin)).join(encodeURIComponent(PLACEHOLDER_ORIGIN));
      if (this.#host !== undefined) out = out.split(this.#host).join(new URL(PLACEHOLDER_ORIGIN).host);
    }
    out = out.replace(EMAIL, (match: string, offset: number, whole: string) =>
      SIP_SCHEME_BEFORE.test(whole.slice(Math.max(0, offset - 128), offset)) ? match : this.#email(match),
    );
    out = out.replace(SID, (real, prefix: string) => this.#id(real, prefix, 32, '0'));
    out = out.replace(
      OPENAI_ID,
      (real, strong: string | undefined, weak: string | undefined, org: string | undefined) =>
        this.#id(real, `${strong ?? weak ?? org ?? ''}_p0x`, 4, '0'),
    );
    out = out.replace(
      PHONE,
      (
        match: string,
        plus: string | undefined,
        a: string | undefined,
        scheme: string | undefined,
        b: string | undefined,
      ) => {
        if (plus !== undefined) return `${plus}${this.#e164(a ?? '')}`;
        if (scheme !== undefined) return `${scheme}${this.#national(b ?? '')}`;
        // Written with separators: the stand-in is written without them.
        const digits = match.replace(/[^0-9]/g, '');
        // `+1 2 3` is a sum or a list, not a number.
        if (digits.length < 8) return match;
        if (match.startsWith('+')) return `+${this.#e164(digits)}`;
        return digits.length === 11 ? this.#e164(digits) : this.#national(digits);
      },
    );
    out = out.replace(PHONE_PARAM, (match, lead: string, digits: string) =>
      plausibleNumber(digits) ? `${lead}${this.#national(digits)}` : match,
    );
    const known = this.#knownNumbers();
    if (known !== undefined) {
      out = out.replace(known, (match: string, plus: string | undefined, offset: number, whole: string) => {
        if (CONTENT_LENGTH_BEFORE.test(whole.slice(Math.max(0, offset - 24), offset))) return match;
        const digits = match.slice(plus?.length ?? 0).replace(/[^0-9]/g, '');
        return `${plus ?? ''}${digits.length === 10 ? this.#national(digits) : this.#e164(digits)}`;
      });
    }
    return out.replace(
      DISPLAY_NAME,
      (_m, open: string, name: string, close: string) => `${open}${this.#displayName(name)}${close}`,
    );
  }

  /**
   * A URL or a path: its query is redacted parameter by parameter after decoding, as a form body is,
   * so a secret-named or phone-named parameter is caught and an encoded value is read as what it
   * says. A parameter that needed no change keeps its spelling.
   */
  url(input: string): string {
    const at = input.indexOf('?');
    if (at < 0) return this.text(input);
    const hash = input.indexOf('#', at);
    const query = input.slice(at + 1, hash < 0 ? undefined : hash);
    const pieces = query.split('&');
    // Each parameter costs a full pass, so a query of very many tiny ones is dropped, not read.
    if (pieces.length > MAX_PARAMS) return `${this.text(input.slice(0, at))}?${REDACTED}`;
    const params = pieces.map((param) => {
      const eq = param.indexOf('=');
      if (eq < 0) return this.text(param);
      const rawKey = param.slice(0, eq);
      const rawValue = param.slice(eq + 1);
      let key: string;
      let value: string;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
        value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
      } catch {
        // Not percent-encoding after all.
        return this.text(param);
      }
      const redacted = this.#named(key, value);
      const clean = typeof redacted === 'string' ? redacted : REDACTED;
      return `${this.text(rawKey)}=${clean === value ? rawValue : encodeQueryValue(clean)}`;
    });
    return `${this.text(input.slice(0, at))}?${params.join('&')}${hash < 0 ? '' : this.text(input.slice(hash))}`;
  }

  headers(headers: Readonly<Record<string, string>>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase();
      // A length is a count, whatever its digits happen to spell.
      if (lower === 'content-length' && /^[0-9]+$/.test(value)) out[lower] = value;
      else out[lower] = SECRET_HEADERS.has(lower) ? REDACTED : this.text(value);
    }
    return out;
  }

  /** Whether a value under this key is a credential. A count under a name ending in "token" is not. */
  #secretField(key: string, value: unknown): boolean {
    if (value === null || value === undefined || !SECRET_KEYS.test(key)) return false;
    return (typeof value !== 'number' && typeof value !== 'boolean') || SECRET_KEYS_ANY_VALUE.test(key);
  }

  /**
   * The value of one named field: dropped under a secret name, a phone number under a phone name,
   * masked under the names Twilio gives to who is calling and what they said or keyed in.
   */
  #named(key: string, value: unknown): unknown {
    if (this.#secretField(key, value)) return REDACTED;
    if (typeof value !== 'string' || this.#secretsOnly) return this.value(value);
    if (PERSONAL_KEYS.test(key)) return KEYED_KEYS.test(key) ? maskKeys(value) : maskText(value);
    if (SAID_KEYS.test(key) && !this.#keepTranscripts) return maskText(value);
    if (PHONE_KEYS.test(key) && plausibleNumber(value)) return this.#national(value);
    const header = SIP_HEADER_KEYS.exec(key)?.[1];
    if (header !== undefined) return this.#sipHeaderValue(header, value);
    return this.value(value);
  }

  /** As text, and a display name written without quotes, which only a SIP address header has, is masked too. */
  #sipAddress(value: string): string {
    return this.text(value).replace(
      BARE_DISPLAY_NAME,
      (_m, lead: string, name: string, rest: string) => `${lead}${this.#displayName(name)}${rest}`,
    );
  }

  /** Standalone runs of 10 digits, or 11 that start with 1, get a phone stand-in (STANDALONE_NATIONAL). */
  #standalone(text: string): string {
    return text.replace(STANDALONE_NATIONAL, (digits) =>
      digits.length === 11 ? this.#e164(digits) : this.#national(digits),
    );
  }

  /**
   * The value of a SIP header, by its name, deny by default. An address header keeps its shape with
   * the phone number and the display name replaced. A header on the short list of structural ones is
   * cleaned as text. The value of any other header is masked: a header this file does not know
   * (`User-to-User`, `X-Caller`) can carry a name or a number in a form nothing here would recognise.
   */
  #sipHeaderValue(name: string, value: string): string {
    const lower = name.toLowerCase();
    if (SECRET_HEADERS.has(lower)) return REDACTED;
    if (ADDRESS_HEADERS.has(lower)) {
      const bare = value.trim();
      return plausibleNumber(bare)
        ? value.replace(bare, this.#national(bare))
        : this.#standalone(this.#sipAddress(value));
    }
    if (!STRUCTURAL_HEADERS.has(lower)) return maskText(value);
    if (lower === 'content-length') return /^\s*[0-9]+\s*$/.test(value) ? value : this.text(value);
    return this.#standalone(this.text(value));
  }

  /** TwiML: the bare digits in <Number>, <Dial> and callerId are a phone number (STANDALONE_NATIONAL). */
  #twiml(xml: string): string {
    return xml
      .replace(TWIML_NUMBER, (_m, open: string, _tag: string, inner: string) => `${open}${this.#standalone(inner)}`)
      .replace(TWIML_CALLER_ID, (_m, lead: string, inner: string) => `${lead}${this.#standalone(inner)}`);
  }

  /** Any JSON value, deeply: strings through `text`, and the values of secret-named keys dropped. */
  value(input: unknown): unknown {
    if (typeof input === 'string') {
      if (LONG_BASE64.test(input)) return `<base64:${input.length} characters>`;
      return !this.#secretsOnly && URL_WITH_QUERY.test(input) ? this.url(input) : this.text(input);
    }
    if (Array.isArray(input)) return input.map((item) => this.value(item));
    if (input !== null && typeof input === 'object') {
      const out: Record<string, unknown> = {};
      const record = input as Record<string, unknown>;
      // A header quoted as a name and value pair, as OpenAI's webhook lists SIP headers.
      const header = typeof record.name === 'string' && 'value' in record ? record.name : undefined;
      for (const [key, value] of Object.entries(record)) {
        if (header === undefined || key !== 'value' || typeof value !== 'string') out[key] = this.#named(key, value);
        else if (SECRET_HEADERS.has(header.toLowerCase()) || this.#secretField(header, value)) out[key] = REDACTED;
        else if (this.#secretsOnly) out[key] = this.text(value);
        else out[key] = this.#sipHeaderValue(header, value);
      }
      return out;
    }
    return input;
  }

  /**
   * One sideband message, deny by default. Unless transcripts are kept, every string is masked except
   * under a structural key (the event type, the IDs, `error.code` and the like); numbers and booleans
   * stay, so the timings and the usage survive. Whatever the setting: a string under a key that says
   * audio, the `delta` of an audio event and any string that is only base64 become their size,
   * secret-named fields are dropped, a one-token string under a structural key is masked when it has
   * the shape of a phone number, and what was keyed in is masked: under a DTMF key anywhere, and in a
   * DTMF message every string and every number, except the message's type and its event IDs.
   */
  message(input: unknown): unknown {
    if (this.#secretsOnly) return this.value(input);
    return this.#sideband(input, { key: undefined, structural: false, audio: false, dtmf: false });
  }

  #sideband(input: unknown, context: SidebandContext): unknown {
    if (typeof input === 'string') return this.#sidebandText(input, context);
    if (typeof input === 'number' && (context.dtmf || DTMF_KEYS.test(context.key ?? ''))) {
      return maskKeys(String(input));
    }
    if (Array.isArray(input)) return input.map((item) => this.#sideband(item, context));
    if (input === null || typeof input !== 'object') return input;
    const record = input as Record<string, unknown>;
    const type = typeof record.type === 'string' ? record.type : '';
    const audio = context.audio || /audio/i.test(type);
    const dtmf = context.dtmf || /dtmf/i.test(type);
    const header =
      typeof record.name === 'string' && 'value' in record && SIP_HEADER_NAME.test(record.name)
        ? record.name
        : undefined;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      const secret =
        this.#secretField(key, value) ||
        (header !== undefined && key === 'value' && value !== null && SECRET_HEADERS.has(header.toLowerCase()));
      if (!secret && header !== undefined && key === 'value' && typeof value === 'string' && this.#keepTranscripts) {
        // Kept transcripts do not make an unknown SIP header's value safe to keep.
        out[key] = this.#sipHeaderValue(header, value);
        continue;
      }
      out[key] = secret
        ? REDACTED
        : this.#sideband(value, {
            key,
            structural: STRUCTURAL_KEYS.has(key) || (header !== undefined && key === 'name'),
            audio,
            dtmf,
          });
    }
    return out;
  }

  #sidebandText(input: string, context: SidebandContext): string {
    // Already a size: a second pass leaves it alone.
    if (SIZE_MARK.test(input)) return input;
    const key = context.key ?? '';
    if (/audio/i.test(key) || (context.audio && key === 'delta')) return `<audio:${input.length} base64 characters>`;
    // The DTMF test comes before the structural one: in a DTMF message a `code` or an `id` is what
    // was keyed in. The type (no digit in it) and the event IDs (which begin with a letter) stay, so
    // the message can still be told from the next one on replay.
    if (context.dtmf) {
      const kept =
        DTMF_KEPT_KEYS.has(key) &&
        STRUCTURAL_VALUE.test(input) &&
        (key === 'type' ? !/[0-9]/.test(input) : /^[A-Za-z]/.test(input));
      return kept ? this.text(input) : maskKeys(input);
    }
    if (DTMF_KEYS.test(key)) return maskKeys(input);
    // Before the base64 test: an ID of 64 or more characters is still an ID, and two of them that
    // became the same size mark would look like one event on replay.
    if (context.structural && STRUCTURAL_VALUE.test(input))
      return phoneShaped(input) ? maskText(input) : this.text(input);
    if (SIDEBAND_BASE64.test(input)) return `<base64:${input.length} characters>`;
    if (!this.#keepTranscripts) return maskText(input);
    return this.text(input);
  }

  /** A text body: JSON is redacted as a value (so secret-named keys go too), anything else as text. */
  body(input: string, contentType: string | undefined): string {
    const type = contentType?.toLowerCase();
    const form = type?.includes('x-www-form-urlencoded') === true;
    // A body that reads as JSON is treated as JSON whatever its content type says.
    if (!form && (type?.includes('json') === true || /^\s*[{[]/.test(input))) {
      try {
        return JSON.stringify(this.value(JSON.parse(input)));
      } catch {
        // Not JSON after all.
      }
    }
    if (form) {
      const params = new URLSearchParams(input);
      if (params.size > MAX_PARAMS) return new URLSearchParams({ [REDACTED]: `${params.size} parameters` }).toString();
      const out = new URLSearchParams();
      for (const [key, value] of params) {
        const redacted = this.#named(key, value);
        out.append(key, typeof redacted === 'string' ? redacted : REDACTED);
      }
      return out.toString();
    }
    const cleaned = this.text(input);
    if (this.#secretsOnly) return cleaned;
    return type?.includes('xml') === true || /^\s*<(?:\?xml|Response)\b/.test(input) ? this.#twiml(cleaned) : cleaned;
  }
}
