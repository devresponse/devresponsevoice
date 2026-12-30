// An HTTP-level fake of the parts of Twilio the adapter uses (10.2), built from Twilio's API reference:
// the 2010 REST API (accounts, available and incoming numbers, messages, calls, verified caller IDs,
// SIP credential lists), Elastic SIP Trunking v1 (trunks, origination URLs, credential lists on a
// trunk) and Voice v1 dialing permissions. Answers are JSON with Twilio's snake_case fields, errors
// Twilio's `{ code, message, status }`. It signs webhooks as Twilio does (X-Twilio-Signature).
//
// In memory and deterministic: SIDs come from counters, and nothing reads the clock. Each request is
// logged with the credential whose API key it carried and the Carrier method that made it, which the
// test names by running each method inside `withMethod` (the driver's tagged carriers do).
//
// Every key, token and SID here is made up: no real Twilio account is ever reached.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { CredentialRef, E164, TwilioCredential, VendorFailureKind } from '@devresponse/voice-contracts';
import type { CarrierFailurePoint, CarrierVendorRequest } from '@devresponse/voice-contracts/suites';

const API = 'api.twilio.com';
const TRUNKING = 'trunking.twilio.com';
const VOICE = 'voice.twilio.com';
/** The fictional number Twilio's verification calls come from in the fake. */
const VALIDATION_CALLER: E164 = '+18665550100';

interface OriginationUrl {
  sid: string;
  friendlyName: string;
  sipUrl: string;
  priority: number;
  weight: number;
  enabled: boolean;
}

export interface FakeTrunk {
  sid: string;
  accountSid: string;
  friendlyName: string;
  domainName: string | null;
  disasterRecoveryUrl: string | null;
  disasterRecoveryMethod: string;
  origination: Map<string, OriginationUrl>;
  /** Credential list SIDs attached for termination, in attach order. */
  credentialLists: string[];
}

export interface FakeCredentialList {
  sid: string;
  friendlyName: string;
  credentials: Map<string, { sid: string; username: string; password: string }>;
}

export interface FakeNumber {
  sid: string;
  e164: E164;
  trunkSid: string | null;
  smsUrl: string | null;
}

export interface FakeMessage {
  sid: string;
  from: E164;
  to: E164;
  body: string;
  statusCallback: string | null;
  segments: number;
}

export interface FakeCall {
  sid: string;
  order: number;
  to: string;
  from: string;
  /** The URL Twilio requests once the call is answered (with AMD: once it has decided). */
  url: string | null;
  statusCallback: string | null;
  machineDetection: string | null;
  status: string;
  /** Set on a caller-ID verification call: the code the owner must enter. */
  validationCode: string | null;
  sequence: number;
  /** Inline TwiML the call runs once answered (a probe call), or null. */
  twiml: string | null;
  /** Seconds it may ring (Timeout), and seconds it may last once answered (TimeLimit). */
  timeout: number | null;
  timeLimit: number | null;
  /** Billed seconds, once Twilio reports them. */
  duration: number | null;
}

interface Account {
  sid: string;
  authToken: string;
  status: 'active' | 'suspended' | 'closed';
  trunks: Map<string, FakeTrunk>;
  credentialLists: Map<string, FakeCredentialList>;
  numbers: Map<string, FakeNumber>;
  outgoingCallerIds: Set<string>;
  messages: Map<string, FakeMessage>;
  calls: Map<string, FakeCall>;
  /** Countries whose low-risk numbers the account may dial (Voice dialing geographic permissions). */
  dialing: Set<string>;
}

interface ApiKey {
  accountSid: string;
  ref: CredentialRef;
  refused: boolean;
}

/** A request the fake received, for tests that read the HTTP traffic itself. */
export interface FakeHttpRequest {
  method: string;
  host: string;
  path: string;
  /** The Carrier method that made it. */
  carrierMethod: CarrierFailurePoint;
  credential: CredentialRef;
}

class HttpAnswer {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    this.status = status;
    this.body = body;
  }
}

function twilioError(status: number, code: number, message: string): HttpAnswer {
  return new HttpAnswer(status, { code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status });
}

/** How Twilio answers each failure kind (7.3; Q6, Q80, Q194): `quota` as an inactive account, not a plain status. */
function plannedFailure(kind: Exclude<VendorFailureKind, 'timeout'>): HttpAnswer {
  switch (kind) {
    case 'unavailable':
      return twilioError(503, 20500, 'Service Unavailable');
    case 'quota':
      // 403 would read as `auth`: the code decides (Q194).
      return twilioError(403, 20005, 'Account not active');
    case 'rate_limited':
      return twilioError(429, 20429, 'Too Many Requests');
    case 'auth':
      return twilioError(401, 20003, 'Authenticate');
    case 'invalid_request':
      return twilioError(400, 21201, 'Invalid request');
    case 'not_found':
      return twilioError(404, 20404, 'The requested resource was not found');
  }
}

const notFound = (): HttpAnswer => twilioError(404, 20404, 'The requested resource was not found');

/** Segments as carriers count them (14.4): GSM-7, 160 or 153 a part with extension characters as 2; otherwise UCS-2, 70 or 67. */
export function segmentsOf(body: string): number {
  const basic =
    '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
  const extension = '^{}\\[~]|€\f';
  let septets = 0;
  let gsm = true;
  for (const char of body) {
    if (basic.includes(char)) septets += 1;
    else if (extension.includes(char)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) return septets <= 160 ? 1 : Math.ceil(septets / 153);
  return body.length <= 70 ? 1 : Math.ceil(body.length / 67);
}

export class FakeTwilio {
  readonly #accounts = new Map<string, Account>();
  readonly #keys = new Map<string, ApiKey>();
  readonly #requests: FakeHttpRequest[] = [];
  readonly #failures = new Map<CarrierFailurePoint, VendorFailureKind>();
  readonly #method = new AsyncLocalStorage<CarrierFailurePoint>();
  readonly #available: Array<{ e164: E164; country: 'CA' | 'US' }> = [];
  readonly #callerIds = new Map<string, 'verified' | 'pending' | 'unsupported'>();
  #counter = 0;
  #codes = 100_000;
  #order = 0;

  /** The fake's `fetch`, for the adapter's `fetch` setting. */
  readonly fetch = (request: Request): Promise<Response> => this.#handle(request);

  /** Runs `work` as the named Carrier method: its requests are logged, and can fail, under that name. */
  withMethod<T>(method: CarrierFailurePoint, work: () => Promise<T>): Promise<T> {
    return this.#method.run(method, work);
  }

  /** Twilio takes this credential's API key, for its account (made with the credential's auth token). */
  accept(credential: TwilioCredential): void {
    let account = this.#accounts.get(credential.accountSid);
    if (account === undefined) {
      account = {
        sid: credential.accountSid,
        authToken: credential.authToken.reveal(),
        status: 'active',
        trunks: new Map(),
        credentialLists: new Map(),
        numbers: new Map(),
        outgoingCallerIds: new Set(),
        messages: new Map(),
        calls: new Map(),
        dialing: new Set(),
      };
      this.#accounts.set(account.sid, account);
    }
    this.#keys.set(keyOf(credential), {
      accountSid: credential.accountSid,
      ref: { id: credential.id, version: credential.version },
      refused: false,
    });
  }

  /** Twilio refuses this credential's API key from now on (401). */
  refuse(credential: TwilioCredential): void {
    const key = this.#keys.get(keyOf(credential));
    if (key !== undefined) key.refused = true;
  }

  /** The account's auth token, which signs its webhooks. */
  authTokenOf(accountSid: string): string {
    const account = this.#accounts.get(accountSid);
    if (account === undefined) throw new Error(`no account ${accountSid}`);
    return account.authToken;
  }

  /** Sets an account's status, as Twilio does when it suspends or closes one. */
  setAccountStatus(accountSid: string, status: Account['status']): void {
    const account = this.#accounts.get(accountSid);
    if (account === undefined) throw new Error(`no account ${accountSid}`);
    account.status = status;
  }

  /** Every request, oldest first. */
  get httpRequests(): readonly FakeHttpRequest[] {
    return [...this.#requests];
  }

  /** Every request as the contract suite reads it (CarrierVendorRequest). */
  get requests(): CarrierVendorRequest[] {
    return this.#requests.map((request) => ({ method: request.carrierMethod, credential: { ...request.credential } }));
  }

  /** The next request a method makes fails with this kind. */
  failNext(method: CarrierFailurePoint, kind: VendorFailureKind): void {
    this.#failures.set(method, kind);
  }

  seedNumbers(numbers: ReadonlyArray<{ e164: E164; country: 'CA' | 'US' }>): void {
    for (const number of numbers) {
      if (!this.#available.some((offer) => offer.e164 === number.e164)) this.#available.push({ ...number });
    }
  }

  setCallerIdStatus(e164: string, status: 'verified' | 'pending' | 'unsupported'): void {
    this.#callerIds.set(e164, status);
  }

  /** The owner answers the newest verification call to this number and enters a code. */
  ownerEntersCode(e164: string, code: string): void {
    for (const account of this.#accounts.values()) {
      const call = newestCallTo(account, e164);
      if (call?.validationCode === undefined || call.validationCode === null || call.status !== 'ringing') continue;
      call.status = 'completed';
      if (call.validationCode === code) account.outgoingCallerIds.add(e164);
      return;
    }
    throw new Error(`no verification call to ${e164} is ringing`);
  }

  trunk(sid: string): FakeTrunk | null {
    for (const account of this.#accounts.values()) {
      const trunk = account.trunks.get(sid);
      if (trunk !== undefined) return trunk;
    }
    return null;
  }

  credentialList(accountSid: string, sid: string): FakeCredentialList | null {
    return this.#accounts.get(accountSid)?.credentialLists.get(sid) ?? null;
  }

  dialingCountries(accountSid: string): string[] {
    return [...(this.#accounts.get(accountSid)?.dialing ?? [])].sort();
  }

  number(sid: string): FakeNumber | null {
    for (const account of this.#accounts.values()) {
      const number = account.numbers.get(sid);
      if (number !== undefined) return number;
    }
    return null;
  }

  numberByE164(e164: string): { accountSid: string; number: FakeNumber } | null {
    for (const account of this.#accounts.values()) {
      for (const number of account.numbers.values())
        if (number.e164 === e164) return { accountSid: account.sid, number };
    }
    return null;
  }

  message(sid: string): { accountSid: string; message: FakeMessage } | null {
    for (const account of this.#accounts.values()) {
      const message = account.messages.get(sid);
      if (message !== undefined) return { accountSid: account.sid, message };
    }
    return null;
  }

  get messages(): FakeMessage[] {
    return [...this.#accounts.values()].flatMap((account) => [...account.messages.values()]);
  }

  call(sid: string): { accountSid: string; call: FakeCall } | null {
    for (const account of this.#accounts.values()) {
      const call = account.calls.get(sid);
      if (call !== undefined) return { accountSid: account.sid, call };
    }
    return null;
  }

  /** The calls the adapter placed (not Twilio's verification calls), oldest first. */
  get dials(): FakeCall[] {
    return [...this.#accounts.values()]
      .flatMap((account) => [...account.calls.values()])
      .filter((call) => call.validationCode === null && call.twiml === null)
      .sort((a, b) => a.order - b.order);
  }

  /** The calls placed with inline TwiML (probe calls), oldest first. */
  get probeCalls(): FakeCall[] {
    return [...this.#accounts.values()]
      .flatMap((account) => [...account.calls.values()])
      .filter((call) => call.twiml !== null && !call.twiml.includes('<Gather'))
      .sort((a, b) => a.order - b.order);
  }

  /** The calls placed with inline TwiML that waits for a key (code calls), oldest first. */
  get codeCalls(): FakeCall[] {
    return [...this.#accounts.values()]
      .flatMap((account) => [...account.calls.values()])
      .filter((call) => call.twiml?.includes('<Gather') === true)
      .sort((a, b) => a.order - b.order);
  }

  /** Sets a call's billed duration, as Twilio does once it is over. */
  setCallDuration(sid: string, seconds: number | null): void {
    const found = this.call(sid);
    if (found === null) throw new Error(`no call ${sid}`);
    found.call.duration = seconds;
  }

  /** The next status-callback sequence number of a call (Twilio's SequenceNumber). */
  nextSequence(call: FakeCall): number {
    call.sequence += 1;
    return call.sequence - 1;
  }

  /** Moves a call to a status, as the call progresses at Twilio. */
  setCallStatus(sid: string, status: string): void {
    const found = this.call(sid);
    if (found === null) throw new Error(`no call ${sid}`);
    found.call.status = status;
  }

  #sid(prefix: string): string {
    this.#counter += 1;
    return `${prefix}${this.#counter.toString(16).padStart(32, '0')}`;
  }

  async #handle(request: Request): Promise<Response> {
    const method = this.#method.getStore();
    if (method === undefined) throw new Error('a request was made outside a Carrier method (FakeTwilio.withMethod)');
    const url = new URL(request.url);
    const key = this.#authenticate(request.headers.get('authorization'));
    if (key === null) return respond(twilioError(401, 20003, 'Authenticate'));
    this.#requests.push({
      method: request.method,
      host: url.host,
      path: url.pathname,
      carrierMethod: method,
      credential: { ...key.ref },
    });
    if (key.refused) return respond(twilioError(401, 20003, 'Authenticate'));
    const planned = this.#failures.get(method);
    if (planned !== undefined) {
      this.#failures.delete(method);
      if (planned === 'timeout') return hang(request.signal);
      return respond(plannedFailure(planned));
    }
    const account = this.#accounts.get(key.accountSid);
    if (account === undefined) return respond(twilioError(401, 20003, 'Authenticate'));
    if (account.status === 'suspended') return respond(twilioError(403, 20005, 'Account not active'));
    if (account.status === 'closed') return respond(twilioError(401, 20003, 'Authenticate'));
    const form = request.method === 'POST' ? new URLSearchParams(await request.text()) : new URLSearchParams();
    const query = url.searchParams;
    let answer: HttpAnswer;
    if (url.host === API) answer = this.#api(account, request.method, url.pathname, form, query);
    else if (url.host === TRUNKING) answer = this.#trunking(account, request.method, url.pathname, form);
    else if (url.host === VOICE) answer = this.#voice(account, request.method, url.pathname, form);
    else answer = notFound();
    return respond(answer);
  }

  #authenticate(header: string | null): ApiKey | null {
    if (header === null || !header.startsWith('Basic ')) return null;
    let decoded: string;
    try {
      decoded = atob(header.slice('Basic '.length));
    } catch {
      return null;
    }
    return this.#keys.get(decoded) ?? null;
  }

  // https://api.twilio.com/2010-04-01 --------------------------------------------------------------

  #api(account: Account, method: string, path: string, form: URLSearchParams, query: URLSearchParams): HttpAnswer {
    const prefix = `/2010-04-01/Accounts/${account.sid}`;
    if (path === `${prefix}.json` && method === 'GET') {
      return new HttpAnswer(200, { sid: account.sid, status: account.status, type: 'Full' });
    }
    if (!path.startsWith(`${prefix}/`)) {
      // Another account's path with this key: Twilio refuses it.
      return path.startsWith('/2010-04-01/Accounts/') ? twilioError(401, 20003, 'Authenticate') : notFound();
    }
    const rest = path.slice(prefix.length);
    let match: RegExpMatchArray | null;

    match = rest.match(/^\/AvailablePhoneNumbers\/(CA|US)\/Local\.json$/);
    if (match && method === 'GET') {
      const country = match[1];
      const areaCode = query.get('AreaCode');
      const offers = this.#available.filter(
        (offer) => offer.country === country && (areaCode === null || offer.e164.startsWith(`+1${areaCode}`)),
      );
      return new HttpAnswer(200, {
        available_phone_numbers: offers.map((offer) => ({
          phone_number: offer.e164,
          iso_country: offer.country,
          capabilities: { voice: true, SMS: true, MMS: false },
        })),
      });
    }

    if (rest === '/IncomingPhoneNumbers.json') {
      if (method === 'GET') {
        const wanted = query.get('PhoneNumber');
        const numbers = [...account.numbers.values()].filter((number) => wanted === null || number.e164 === wanted);
        return new HttpAnswer(200, { incoming_phone_numbers: numbers.map(numberJson), next_page_uri: null });
      }
      if (method === 'POST') {
        const e164 = form.get('PhoneNumber') ?? '';
        const offer = this.#available.findIndex((candidate) => candidate.e164 === e164);
        if (offer < 0) return twilioError(400, 21422, 'PhoneNumber is not available');
        const trunkSid = form.get('TrunkSid');
        if (trunkSid !== null && !account.trunks.has(trunkSid)) return notFound();
        this.#available.splice(offer, 1);
        const number: FakeNumber = {
          sid: this.#sid('PN'),
          e164: e164 as E164,
          trunkSid,
          smsUrl: form.get('SmsUrl'),
        };
        account.numbers.set(number.sid, number);
        return new HttpAnswer(201, numberJson(number));
      }
    }
    match = rest.match(/^\/IncomingPhoneNumbers\/(\w+)\.json$/);
    if (match && method === 'DELETE') {
      return account.numbers.delete(match[1] ?? '') ? new HttpAnswer(204, null) : notFound();
    }

    if (rest === '/OutgoingCallerIds.json') {
      if (method === 'GET') {
        const wanted = query.get('PhoneNumber');
        const ids = [...this.#verifiedOf(account)].filter((e164) => wanted === null || e164 === wanted);
        return new HttpAnswer(200, {
          outgoing_caller_ids: ids.map((e164) => ({ sid: `PN-verified-${e164}`, phone_number: e164 })),
          next_page_uri: null,
        });
      }
      if (method === 'POST') {
        const e164 = form.get('PhoneNumber') ?? '';
        if (this.#verifiedOf(account).has(e164)) return twilioError(400, 21450, 'Phone number already verified');
        if (this.#callerIds.get(e164) === 'unsupported') return twilioError(400, 21211, "Invalid 'To' Phone Number");
        this.#codes += 1;
        const code = String(this.#codes);
        const call = this.#newCall(account, {
          to: e164,
          from: VALIDATION_CALLER,
          status: 'ringing',
          validationCode: code,
        });
        return new HttpAnswer(201, {
          account_sid: account.sid,
          phone_number: e164,
          friendly_name: e164,
          validation_code: code,
          call_sid: call.sid,
        });
      }
    }

    if (rest === '/Messages.json' && method === 'POST') {
      const from = form.get('From') ?? '';
      if (![...account.numbers.values()].some((number) => number.e164 === from)) {
        return twilioError(
          400,
          21606,
          "The 'From' phone number provided is not a valid message-capable Twilio phone number",
        );
      }
      const message: FakeMessage = {
        sid: this.#sid('SM'),
        from: from as E164,
        to: (form.get('To') ?? '') as E164,
        body: form.get('Body') ?? '',
        statusCallback: form.get('StatusCallback'),
        segments: segmentsOf(form.get('Body') ?? ''),
      };
      account.messages.set(message.sid, message);
      return new HttpAnswer(201, messageJson(account, message, 'queued'));
    }
    match = rest.match(/^\/Messages\/(\w+)\.json$/);
    if (match && method === 'GET') {
      const message = account.messages.get(match[1] ?? '');
      return message === undefined ? notFound() : new HttpAnswer(200, messageJson(account, message, 'sent'));
    }

    if (rest === '/Calls.json') {
      if (method === 'POST') {
        const from = form.get('From') ?? '';
        const held = [...account.numbers.values()].some((number) => number.e164 === from);
        if (!held && !this.#verifiedOf(account).has(from)) {
          return twilioError(400, 21210, 'The source phone number provided is not yet verified for your account');
        }
        const url = form.get('Url');
        const twiml = form.get('Twiml');
        if (url === null && twiml === null) return twilioError(400, 21205, 'Url parameter is required');
        if (twiml !== null && twiml.length > 4000) return twilioError(400, 21201, 'Twiml is too long');
        const whole = (name: string): number | null => (form.get(name) === null ? null : Number(form.get(name)));
        const call = this.#newCall(account, {
          to: form.get('To') ?? '',
          from,
          status: 'queued',
          url,
          twiml,
          timeout: whole('Timeout'),
          timeLimit: whole('TimeLimit'),
          statusCallback: form.get('StatusCallback'),
          machineDetection: form.get('MachineDetection'),
        });
        return new HttpAnswer(201, callJson(account, call));
      }
      if (method === 'GET') {
        const to = query.get('To');
        const pageSize = Number(query.get('PageSize') ?? '50');
        const calls = [...account.calls.values()]
          .filter((call) => to === null || call.to === to)
          .sort((a, b) => b.order - a.order)
          .slice(0, pageSize);
        return new HttpAnswer(200, { calls: calls.map((call) => callJson(account, call)), next_page_uri: null });
      }
    }
    match = rest.match(/^\/Calls\/(\w+)\.json$/);
    if (match) {
      const call = account.calls.get(match[1] ?? '');
      if (call === undefined) return notFound();
      if (method === 'GET') return new HttpAnswer(200, callJson(account, call));
      if (method === 'POST') {
        const status = form.get('Status');
        if (status === 'completed' || status === 'canceled') {
          if (['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(call.status)) {
            return twilioError(400, 21220, 'Call is not in-progress. Cannot redirect.');
          }
          call.status = call.status === 'in-progress' ? 'completed' : 'canceled';
        }
        return new HttpAnswer(200, callJson(account, call));
      }
    }

    // SIP credential lists ---------------------------------------------------------------------------
    if (rest === '/SIP/CredentialLists.json') {
      if (method === 'GET') {
        return new HttpAnswer(200, {
          credential_lists: [...account.credentialLists.values()].map(credentialListJson),
          next_page_uri: null,
        });
      }
      if (method === 'POST') {
        const friendlyName = form.get('FriendlyName') ?? '';
        if (friendlyName === '' || friendlyName.length > 64) return twilioError(400, 21201, 'FriendlyName is invalid');
        const list: FakeCredentialList = { sid: this.#sid('CL'), friendlyName, credentials: new Map() };
        account.credentialLists.set(list.sid, list);
        return new HttpAnswer(201, credentialListJson(list));
      }
    }
    match = rest.match(/^\/SIP\/CredentialLists\/(\w+)\.json$/);
    if (match) {
      const list = account.credentialLists.get(match[1] ?? '');
      if (list === undefined) return notFound();
      if (method === 'POST') {
        const friendlyName = form.get('FriendlyName');
        if (friendlyName !== null) {
          if (friendlyName === '' || friendlyName.length > 64)
            return twilioError(400, 21201, 'FriendlyName is invalid');
          list.friendlyName = friendlyName;
        }
        return new HttpAnswer(200, credentialListJson(list));
      }
      if (method === 'DELETE') {
        account.credentialLists.delete(list.sid);
        return new HttpAnswer(204, null);
      }
    }
    match = rest.match(/^\/SIP\/CredentialLists\/(\w+)\/Credentials\.json$/);
    if (match) {
      const list = account.credentialLists.get(match[1] ?? '');
      if (list === undefined) return notFound();
      if (method === 'GET') {
        // Twilio never returns a password.
        return new HttpAnswer(200, {
          credentials: [...list.credentials.values()].map(({ sid, username }) => ({ sid, username })),
          next_page_uri: null,
        });
      }
      if (method === 'POST') {
        const username = form.get('Username') ?? '';
        const password = form.get('Password') ?? '';
        if (username === '' || password === '') return twilioError(400, 21201, 'Username and Password are required');
        if ([...list.credentials.values()].some((item) => item.username === username)) {
          return twilioError(400, 21201, 'A credential with this username already exists');
        }
        const credential = { sid: this.#sid('CR'), username, password };
        list.credentials.set(credential.sid, credential);
        return new HttpAnswer(201, { sid: credential.sid, username });
      }
    }
    match = rest.match(/^\/SIP\/CredentialLists\/(\w+)\/Credentials\/(\w+)\.json$/);
    if (match) {
      const list = account.credentialLists.get(match[1] ?? '');
      const credential = list?.credentials.get(match[2] ?? '');
      if (list === undefined || credential === undefined) return notFound();
      if (method === 'POST') {
        const password = form.get('Password');
        if (password === null || password === '') return twilioError(400, 21201, 'Password is required');
        credential.password = password;
        return new HttpAnswer(200, { sid: credential.sid, username: credential.username });
      }
      if (method === 'DELETE') {
        list.credentials.delete(credential.sid);
        return new HttpAnswer(204, null);
      }
    }
    return notFound();
  }

  // https://trunking.twilio.com/v1 -----------------------------------------------------------------

  #trunking(account: Account, method: string, path: string, form: URLSearchParams): HttpAnswer {
    let match: RegExpMatchArray | null;
    if (path === '/v1/Trunks') {
      if (method === 'GET') {
        return new HttpAnswer(200, {
          trunks: [...account.trunks.values()].map(trunkJson),
          meta: { next_page_url: null },
        });
      }
      if (method === 'POST') {
        const trunk: FakeTrunk = {
          sid: this.#sid('TK'),
          accountSid: account.sid,
          friendlyName: form.get('FriendlyName') ?? '',
          domainName: null,
          disasterRecoveryUrl: null,
          disasterRecoveryMethod: 'POST',
          origination: new Map(),
          credentialLists: [],
        };
        const error = this.#applyTrunk(trunk, form);
        if (error !== null) return error;
        account.trunks.set(trunk.sid, trunk);
        return new HttpAnswer(201, trunkJson(trunk));
      }
    }
    match = path.match(/^\/v1\/Trunks\/(\w+)$/);
    if (match) {
      const trunk = account.trunks.get(match[1] ?? '');
      if (trunk === undefined) return notFound();
      if (method === 'GET') return new HttpAnswer(200, trunkJson(trunk));
      if (method === 'POST') {
        const error = this.#applyTrunk(trunk, form);
        return error ?? new HttpAnswer(200, trunkJson(trunk));
      }
    }
    match = path.match(/^\/v1\/Trunks\/(\w+)\/OriginationUrls$/);
    if (match) {
      const trunk = account.trunks.get(match[1] ?? '');
      if (trunk === undefined) return notFound();
      if (method === 'GET') {
        return new HttpAnswer(200, {
          origination_urls: [...trunk.origination.values()].map((item) => originationJson(trunk, item)),
          meta: { next_page_url: null },
        });
      }
      if (method === 'POST') {
        const fields = ['FriendlyName', 'SipUrl', 'Priority', 'Weight', 'Enabled'];
        if (fields.some((name) => form.get(name) === null))
          return twilioError(400, 20001, 'Missing required parameter');
        const sipUrl = form.get('SipUrl') ?? '';
        if (!/^sips?:/.test(sipUrl)) return twilioError(400, 21201, 'SipUrl must be a SIP URI');
        const item: OriginationUrl = {
          sid: this.#sid('OU'),
          friendlyName: form.get('FriendlyName') ?? '',
          sipUrl,
          priority: Number(form.get('Priority')),
          weight: Number(form.get('Weight')),
          enabled: form.get('Enabled') === 'true',
        };
        trunk.origination.set(item.sid, item);
        return new HttpAnswer(201, originationJson(trunk, item));
      }
    }
    match = path.match(/^\/v1\/Trunks\/(\w+)\/OriginationUrls\/(\w+)$/);
    if (match) {
      const trunk = account.trunks.get(match[1] ?? '');
      const item = trunk?.origination.get(match[2] ?? '');
      if (trunk === undefined || item === undefined) return notFound();
      if (method === 'POST') {
        if (form.get('FriendlyName') !== null) item.friendlyName = form.get('FriendlyName') ?? '';
        if (form.get('Priority') !== null) item.priority = Number(form.get('Priority'));
        if (form.get('Weight') !== null) item.weight = Number(form.get('Weight'));
        if (form.get('Enabled') !== null) item.enabled = form.get('Enabled') === 'true';
        if (form.get('SipUrl') !== null) item.sipUrl = form.get('SipUrl') ?? '';
        return new HttpAnswer(200, originationJson(trunk, item));
      }
      if (method === 'DELETE') {
        trunk.origination.delete(item.sid);
        return new HttpAnswer(204, null);
      }
    }
    match = path.match(/^\/v1\/Trunks\/(\w+)\/CredentialLists$/);
    if (match) {
      const trunk = account.trunks.get(match[1] ?? '');
      if (trunk === undefined) return notFound();
      if (method === 'GET') {
        return new HttpAnswer(200, {
          credential_lists: trunk.credentialLists.map((sid) => ({
            sid,
            trunk_sid: trunk.sid,
            friendly_name: account.credentialLists.get(sid)?.friendlyName ?? '',
          })),
          meta: { next_page_url: null },
        });
      }
      if (method === 'POST') {
        const sid = form.get('CredentialListSid') ?? '';
        if (!account.credentialLists.has(sid)) return notFound();
        if (trunk.credentialLists.includes(sid)) return twilioError(400, 21201, 'Already associated');
        trunk.credentialLists.push(sid);
        return new HttpAnswer(201, { sid, trunk_sid: trunk.sid });
      }
    }
    match = path.match(/^\/v1\/Trunks\/(\w+)\/CredentialLists\/(\w+)$/);
    if (match && method === 'DELETE') {
      const trunk = account.trunks.get(match[1] ?? '');
      const sid = match[2] ?? '';
      if (trunk === undefined || !trunk.credentialLists.includes(sid)) return notFound();
      trunk.credentialLists = trunk.credentialLists.filter((item) => item !== sid);
      return new HttpAnswer(204, null);
    }
    return notFound();
  }

  #applyTrunk(trunk: FakeTrunk, form: URLSearchParams): HttpAnswer | null {
    const friendlyName = form.get('FriendlyName');
    if (friendlyName !== null) {
      if (friendlyName.length > 64) return twilioError(400, 21201, 'FriendlyName is too long');
      trunk.friendlyName = friendlyName;
    }
    const domain = form.get('DomainName');
    if (domain !== null) {
      if (domain === '') trunk.domainName = null;
      else {
        if (!/^[a-z0-9-]+\.pstn\.twilio\.com$/.test(domain)) return twilioError(400, 21245, 'Invalid DomainName');
        for (const account of this.#accounts.values()) {
          for (const other of account.trunks.values()) {
            if (other !== trunk && other.domainName === domain) return twilioError(400, 21248, 'DomainName is taken');
          }
        }
        trunk.domainName = domain;
      }
    }
    const recovery = form.get('DisasterRecoveryUrl');
    if (recovery !== null) trunk.disasterRecoveryUrl = recovery === '' ? null : recovery;
    const recoveryMethod = form.get('DisasterRecoveryMethod');
    if (recoveryMethod !== null) trunk.disasterRecoveryMethod = recoveryMethod;
    return null;
  }

  // https://voice.twilio.com/v1 --------------------------------------------------------------------

  #voice(account: Account, method: string, path: string, form: URLSearchParams): HttpAnswer {
    const match = path.match(/^\/v1\/DialingPermissions\/Countries\/([A-Z]{2})$/);
    if (match !== null && method === 'GET') {
      const iso = match[1] ?? '';
      return new HttpAnswer(200, {
        iso_code: iso,
        low_risk_numbers_enabled: account.dialing.has(iso),
        high_risk_special_numbers_enabled: false,
        high_risk_tollfraud_numbers_enabled: false,
      });
    }
    if (path === '/v1/DialingPermissions/BulkCountryUpdates' && method === 'POST') {
      let updates: unknown;
      try {
        updates = JSON.parse(form.get('UpdateRequest') ?? '');
      } catch {
        return twilioError(400, 21201, 'UpdateRequest is not JSON');
      }
      if (!Array.isArray(updates)) return twilioError(400, 21201, 'UpdateRequest is not a list');
      for (const update of updates as Array<Record<string, unknown>>) {
        const iso = update.iso_code;
        if (typeof iso !== 'string') return twilioError(400, 21201, 'iso_code is required');
        if (update.low_risk_numbers_enabled === 'true') account.dialing.add(iso);
        if (update.low_risk_numbers_enabled === 'false') account.dialing.delete(iso);
      }
      return new HttpAnswer(201, { update_count: updates.length, update_request: form.get('UpdateRequest') });
    }
    return notFound();
  }

  #verifiedOf(account: Account): Set<string> {
    const ids = new Set(account.outgoingCallerIds);
    for (const [e164, status] of this.#callerIds) if (status === 'verified') ids.add(e164);
    return ids;
  }

  #newCall(account: Account, init: Partial<FakeCall> & { to: string; from: string; status: string }): FakeCall {
    this.#order += 1;
    const call: FakeCall = {
      sid: this.#sid('CA'),
      order: this.#order,
      url: null,
      statusCallback: null,
      machineDetection: null,
      validationCode: null,
      sequence: 0,
      twiml: null,
      timeout: null,
      timeLimit: null,
      duration: null,
      ...init,
    };
    account.calls.set(call.sid, call);
    return call;
  }
}

function keyOf(credential: TwilioCredential): string {
  return `${credential.apiKeySid}:${credential.apiKeySecret.reveal()}`;
}

function newestCallTo(account: Account, to: string): FakeCall | undefined {
  return [...account.calls.values()].filter((call) => call.to === to).sort((a, b) => b.order - a.order)[0];
}

function respond(answer: HttpAnswer): Response {
  if (answer.body === null) return new Response(null, { status: answer.status });
  return new Response(JSON.stringify(answer.body), {
    status: answer.status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A request that never answers: it rejects only when the adapter gives up and aborts it. */
function hang(signal: AbortSignal): Promise<Response> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function numberJson(number: FakeNumber): Record<string, unknown> {
  return {
    sid: number.sid,
    phone_number: number.e164,
    trunk_sid: number.trunkSid,
    sms_url: number.smsUrl,
    sms_method: 'POST',
  };
}

function messageJson(account: Account, message: FakeMessage, status: string): Record<string, unknown> {
  return {
    sid: message.sid,
    account_sid: account.sid,
    from: message.from,
    to: message.to,
    body: message.body,
    status,
    num_segments: String(message.segments),
  };
}

function callJson(account: Account, call: FakeCall): Record<string, unknown> {
  return {
    sid: call.sid,
    account_sid: account.sid,
    to: call.to,
    from: call.from,
    status: call.status,
    // Twilio gives the duration as a string, null until the call is over.
    duration: call.duration === null ? null : String(call.duration),
  };
}

function credentialListJson(list: FakeCredentialList): Record<string, unknown> {
  return { sid: list.sid, friendly_name: list.friendlyName };
}

function trunkJson(trunk: FakeTrunk): Record<string, unknown> {
  return {
    sid: trunk.sid,
    account_sid: trunk.accountSid,
    friendly_name: trunk.friendlyName,
    domain_name: trunk.domainName,
    disaster_recovery_url: trunk.disasterRecoveryUrl,
    disaster_recovery_method: trunk.disasterRecoveryMethod,
    secure: false,
  };
}

function originationJson(trunk: FakeTrunk, item: OriginationUrl): Record<string, unknown> {
  return {
    sid: item.sid,
    trunk_sid: trunk.sid,
    friendly_name: item.friendlyName,
    sip_url: item.sipUrl,
    priority: item.priority,
    weight: item.weight,
    enabled: item.enabled,
  };
}
