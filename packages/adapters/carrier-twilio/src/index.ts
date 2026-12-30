// Twilio, the live carrier (7.1), as a Carrier (10.6). W1-TW.
//
// Whose account (7.5; contracts Q4, Q202): it reads no key from the environment. It is given a
// CredentialResolver and a binding, as the adapter lookup makes it: bound to `{ orgId }`, every method
// asks `credentialFor(orgId, 'twilio')`, and an OwnCarrierUnavailableError passes through unchanged;
// bound to `{ credential }`, exactly that one, which is how work on a trunk, number or call reaches the
// account that holds it; unbound, the operator's default, `byId('env:twilio')`. `check` uses the
// credential it is given, `verifyWebhook` the one the route token names, and `handleWebhook` the
// webhook's own.

import {
  type CallerIdVerification,
  type Carrier,
  type CarrierCallStatus,
  type CarrierEvent,
  type CarrierWebhook,
  CODE_CALLS,
  type CodeCallInput,
  CodeCallInputSchema,
  type CodeCallLines,
  type CodeCallReply,
  type Credential,
  type CredentialBinding,
  type CredentialResolver,
  type DialAndBridgeInput,
  type E164,
  E164Schema,
  ORG_CREDENTIALS,
  type ProbeCallInput,
  ProbeCallInputSchema,
  type ProbeCallStatus,
  type ProbeLanguage,
  type ProbeStep,
  type RawRequest,
  type TrunkRef,
  type TrunkSpec,
  type TwilioCredential,
  type VerifiedHook,
  type WebhookResponse,
} from '@devresponse/voice-contracts';
import {
  ADAPTER_ID,
  type Fetch,
  field,
  stringField,
  TWILIO_TRUNKING,
  TWILIO_VOICE,
  TwilioClient,
  TwilioRequestError,
  vendorError,
} from './http.ts';
import { formParams, sameText, sha256Hex, twilioSignature } from './signature.ts';
import { escapeXml, sipUriWithHeaders } from './twiml.ts';

export type { Fetch } from './http.ts';
export { TWILIO_API, TWILIO_TRUNKING, TWILIO_VOICE } from './http.ts';
export { twilioSignature } from './signature.ts';

/** The adapter's ID, as `ops.vendor_bindings` names it (CarrierId). */
export const TWILIO_CARRIER_ID = ADAPTER_ID;

const DEFAULT_TIMEOUT_MS = 15_000;
const HOOK_KINDS = new Set(['sms', 'call-status', 'amd', 'code-key']);
/** Twilio's limit on a FriendlyName (Trunk, CredentialList). */
const FRIENDLY_NAME_MAX = 64;
/** Separates the credentialRef from the fingerprint in a credential list's FriendlyName (QUESTIONS.md Q4). */
const FINGERPRINT_MARK = '~';
const FINGERPRINT_HEX = 16;
/** Our own callback parameters on the AMD URL (9.2; Q3): what the reply needs, signed with the URL. */
const AMD_QUERY = { sip: 'dr_sip', headers: 'dr_headers', voicemail: 'dr_vm' } as const;
/** Call statuses after which the call is over (Calls API). */
const TERMINAL_CALL_STATUSES = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled']);
/** Twilio error 21220: the call is no longer in progress, so it can't be changed. */
const CALL_NOT_IN_PROGRESS = 21220;
/** Twilio error 21450: the number is already a verified caller ID of the account. */
const ALREADY_VERIFIED = 21450;
/**
 * Twilio errors on a validation request that mean the number can't be a verified caller ID: not a
 * valid or reachable number, or the account may not call it (QUESTIONS.md Q6; phase 0 confirms them).
 */
const CANT_VERIFY = new Set([21211, 21214, 21216, 21217]);
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

export interface TwilioCarrierSettings {
  /** W1-CRED's resolver: `credentialFor` and `byId` choose the account, `byRouteToken` checks webhooks. */
  credentials: Pick<CredentialResolver, 'credentialFor' | 'byId' | 'byRouteToken'>;
  /** Whose account its requests use (CredentialBinding; contracts Q4). Default: the operator's. */
  bind?: CredentialBinding | undefined;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds to wait for each request's answer. Default 15,000. */
  timeoutMs?: number;
  /** When a webhook is received (VerifiedHook.receivedAt). Default: the system clock. */
  now?: () => Date;
}

interface TwilioTrunk {
  sid: string;
  friendlyName: string;
  domainName: string | null;
  disasterRecoveryUrl: string | null;
}

export class TwilioCarrier implements Carrier {
  readonly id = 'twilio' as const;
  readonly vendor = 'twilio' as const;
  readonly #settings: TwilioCarrierSettings;
  readonly #fetch: Fetch;
  readonly #timeoutMs: number;
  readonly #now: () => Date;

  constructor(settings: TwilioCarrierSettings) {
    this.#settings = settings;
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
    this.#timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#now = settings.now ?? (() => new Date());
  }

  // Trunks (7.1, 7.3, 7.5; TrunkSpec; contracts Q8, Q9, Q67) ---------------------------------------

  async ensureTrunk(spec: TrunkSpec): Promise<TrunkRef> {
    checkTrunkSpec(spec);
    const api = await this.#client();
    const trunks = (await api.list(`${TWILIO_TRUNKING}/Trunks`, 'trunks', { PageSize: 1000 })).map(readTrunk);
    let trunk = trunks.find((candidate) => candidate.friendlyName === spec.name);
    if (trunk === undefined) {
      if (spec.origination === undefined || spec.origination.length === 0) {
        throw vendorError(
          'invalid_request',
          `no trunk is named ${spec.name} in this account, and creating one needs origination`,
        );
      }
      if (trunks.length >= ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT) {
        throw vendorError(
          'invalid_request',
          `the account holds ${trunks.length} trunks, Twilio's limit; trunks in subaccounts are not built yet (QUESTIONS.md Q5)`,
        );
      }
      trunk = readTrunk(
        await api.post(`${TWILIO_TRUNKING}/Trunks`, {
          FriendlyName: spec.name,
          ...(typeof spec.disasterRecoveryUrl === 'string'
            ? { DisasterRecoveryUrl: spec.disasterRecoveryUrl, DisasterRecoveryMethod: 'POST' }
            : {}),
        }),
      );
    }
    const trunkUrl = `${TWILIO_TRUNKING}/Trunks/${encodeURIComponent(trunk.sid)}`;

    // Origination first: on a failover it is the only field, and it moves inbound calls (7.3).
    if (spec.origination !== undefined) await syncOrigination(api, trunkUrl, spec.origination);

    if (spec.disasterRecoveryUrl !== undefined && trunk.disasterRecoveryUrl !== spec.disasterRecoveryUrl) {
      trunk = readTrunk(
        await api.post(
          trunkUrl,
          spec.disasterRecoveryUrl === null
            ? { DisasterRecoveryUrl: '' }
            : { DisasterRecoveryUrl: spec.disasterRecoveryUrl, DisasterRecoveryMethod: 'POST' },
        ),
      );
    }

    let attached = await attachedCredentialLists(api, trunkUrl);
    if (spec.termination === null) {
      for (const list of attached) await api.delete(`${trunkUrl}/CredentialLists/${encodeURIComponent(list.sid)}`);
      attached = [];
    } else if (spec.termination !== undefined) {
      const termination = spec.termination;
      if (trunk.domainName === null || trunk.domainName === '') {
        trunk = readTrunk(await api.post(trunkUrl, { DomainName: terminationDomain(trunk.sid) }));
      }
      const listSid = await ensureCredentialList(api, termination);
      for (const list of attached) {
        if (list.sid !== listSid) await api.delete(`${trunkUrl}/CredentialLists/${encodeURIComponent(list.sid)}`);
      }
      if (!attached.some((list) => list.sid === listSid)) {
        await api.post(`${trunkUrl}/CredentialLists`, { CredentialListSid: listSid });
      }
      attached = [{ sid: listSid }];
      await ensureGeoPermissions(api, termination.geo);
    }

    return {
      carrier: 'twilio',
      carrierTrunkId: trunk.sid,
      terminationUri:
        attached.length > 0 && trunk.domainName !== null && trunk.domainName !== ''
          ? terminationUri(trunk.domainName)
          : null,
      credentialId: api.credential.id,
    };
  }

  // Numbers (10.6; contracts Q102) -----------------------------------------------------------------

  async searchNumbers(query: { country: 'CA' | 'US'; areaCode?: string }): Promise<E164[]> {
    if (query.country !== 'CA' && query.country !== 'US') {
      throw vendorError('invalid_request', `numbers are searched in CA or US, not ${String(query.country)}`);
    }
    if (query.areaCode !== undefined && !/^\d{3}$/.test(query.areaCode)) {
      throw vendorError('invalid_request', 'an area code is three digits');
    }
    const api = await this.#client();
    const page = await api.get(`${api.account}/AvailablePhoneNumbers/${query.country}/Local.json`, {
      AreaCode: query.areaCode,
      VoiceEnabled: true,
      SmsEnabled: true,
      PageSize: 30,
    });
    const offers = field(page, 'available_phone_numbers');
    const numbers: E164[] = [];
    if (Array.isArray(offers)) {
      for (const offer of offers) {
        const number = stringField(offer, 'phone_number');
        if (number !== null && E164Schema.safeParse(number).success) numbers.push(number);
      }
    }
    return numbers;
  }

  async buyNumber(e164: E164, trunk: TrunkRef, smsUrl: string): Promise<{ numberId: string }> {
    checkE164(e164, 'the number');
    if (trunk.carrier !== 'twilio')
      throw vendorError('invalid_request', `the trunk is at ${trunk.carrier}, not Twilio`);
    checkUrl(smsUrl, 'the SMS URL');
    const api = await this.#client();
    const bought = await api.post(`${api.account}/IncomingPhoneNumbers.json`, {
      PhoneNumber: e164,
      TrunkSid: trunk.carrierTrunkId,
      SmsUrl: smsUrl,
      SmsMethod: 'POST',
    });
    return { numberId: requiredString(bought, 'sid', 'the bought number') };
  }

  async releaseNumber(numberId: string): Promise<void> {
    checkSid(numberId, 'the number ID');
    const api = await this.#client();
    await api.delete(`${api.account}/IncomingPhoneNumbers/${numberId}.json`);
  }

  // Caller IDs (11.3; contracts Q103) --------------------------------------------------------------

  async verifyCallerId(e164: E164): Promise<CallerIdVerification> {
    checkE164(e164, 'the caller ID');
    const api = await this.#client();
    if ((await heldNumber(api, e164)) || (await verifiedCallerId(api, e164))) return { status: 'verified' };
    try {
      const request = await api.post(`${api.account}/OutgoingCallerIds.json`, { PhoneNumber: e164 });
      // Twilio calls the owner, who enters this code on the call (11.3).
      return { status: 'pending', code: requiredString(request, 'validation_code', 'the validation request') };
    } catch (error) {
      if (error instanceof TwilioRequestError && error.code === ALREADY_VERIFIED) return { status: 'verified' };
      if (error instanceof TwilioRequestError && error.code !== null && CANT_VERIFY.has(error.code)) {
        return { status: 'unsupported' };
      }
      throw error;
    }
  }

  async confirmCallerId(e164: E164, _code: string | null): Promise<'verified' | 'pending' | 'failed'> {
    // Twilio shows the code, and the owner enters it on Twilio's call: there is nothing to submit, so
    // a code passed here is ignored and this re-checks (Carrier.confirmCallerId).
    checkE164(e164, 'the caller ID');
    const api = await this.#client();
    if (await verifiedCallerId(api, e164)) return 'verified';
    // Twilio reports a failed verification only to the validation request's status callback. Its
    // verification call is in the account's calls, so the newest call to the number tells whether
    // it is still going (pending) or over without a verified caller ID (failed). QUESTIONS.md Q6.
    const calls = field(await api.get(`${api.account}/Calls.json`, { To: e164, PageSize: 1 }), 'calls');
    const latest = Array.isArray(calls) ? calls[0] : undefined;
    const status = stringField(latest, 'status');
    if (status === null || !TERMINAL_CALL_STATUSES.has(status)) return 'pending';
    // The caller ID can appear just after the call ends: look once more before saying failed.
    return (await verifiedCallerId(api, e164)) ? 'verified' : 'failed';
  }

  // Texts (10.6, 14.4; contracts Q109, Q199) -------------------------------------------------------

  async sendText(message: { from: E164; to: E164; body: string; statusUrl?: string }): Promise<{
    id: string;
    segments: number | null;
  }> {
    checkE164(message.from, 'the sender');
    checkE164(message.to, 'the recipient');
    if (message.body.trim() === '') throw vendorError('invalid_request', 'a text needs a body');
    if (message.statusUrl !== undefined) checkUrl(message.statusUrl, 'the status URL');
    const api = await this.#client();
    if (!(await heldNumber(api, message.from))) {
      throw vendorError(
        'invalid_request',
        "the sender isn't a number this account holds; a text goes out only from its own account (Q199)",
      );
    }
    const sent = await api.post(`${api.account}/Messages.json`, {
      From: message.from,
      To: message.to,
      Body: message.body,
      StatusCallback: message.statusUrl,
    });
    return { id: requiredString(sent, 'sid', 'the text'), segments: segmentsOf(sent) };
  }

  // Out-B (9.2; contracts Q107, Q174, Q199) --------------------------------------------------------

  async dialAndBridge(input: DialAndBridgeInput): Promise<{ carrierCallId: string }> {
    checkE164(input.to, 'the callee');
    checkE164(input.from, 'the caller ID');
    if (input.amd !== true) throw vendorError('invalid_request', 'answering-machine detection is always on for Out-B');
    if (!/^sips?:/i.test(input.sipUri)) throw vendorError('invalid_request', 'the bridge needs a SIP address');
    for (const name of Object.keys(input.headers)) {
      if (!/^x-[a-z0-9-]+$/i.test(name)) {
        throw vendorError('invalid_request', `Twilio passes only X- headers on a SIP bridge, not ${name}`);
      }
    }
    checkUrl(input.statusUrl, 'the status URL');
    checkUrl(input.amdUrl, 'the AMD URL');
    checkUrl(input.voicemailAudioUrl, 'the voicemail audio URL');
    const api = await this.#client();
    if (!(await heldNumber(api, input.from)) && !(await verifiedCallerId(api, input.from))) {
      throw vendorError('invalid_request', 'the caller ID is neither held nor verified by this account (11.3; Q199)');
    }
    const call = await api.post(`${api.account}/Calls.json`, {
      To: input.to,
      From: input.from,
      // Synchronous AMD: Twilio requests this URL once it has decided, and the reply bridges or
      // plays the voicemail after the beep (9.2, 11.3). Everything the reply needs rides in it (Q3).
      Url: amdCallbackUrl(input),
      Method: 'POST',
      MachineDetection: 'DetectMessageEnd',
      StatusCallback: input.statusUrl,
      StatusCallbackMethod: 'POST',
      StatusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
    });
    return { carrierCallId: requiredString(call, 'sid', 'the call') };
  }

  // Synthetic probe calls (13.4; contracts Q270) ---------------------------------------------------

  async placeProbeCall(input: ProbeCallInput): Promise<{ carrierCallId: string }> {
    const parsed = ProbeCallInputSchema.safeParse(input);
    if (!parsed.success)
      throw vendorError('invalid_request', `the probe call is invalid: ${parsed.error.issues[0]?.message ?? ''}`);
    const probe = parsed.data;
    const api = await this.#client();
    if (!(await heldNumber(api, probe.from)) && !(await verifiedCallerId(api, probe.from))) {
      throw vendorError('invalid_request', 'the caller ID is neither held nor verified by this account (11.3; Q199)');
    }
    const call = await api.post(`${api.account}/Calls.json`, {
      To: probe.to,
      From: probe.from,
      // The script rides inline: no URL to request, no AMD, no status callback (QUESTIONS.md Q14).
      Twiml: probeTwiml(probe.script),
      Timeout: probe.ringSeconds,
      TimeLimit: probe.maxDurationSeconds,
    });
    return { carrierCallId: requiredString(call, 'sid', 'the probe call') };
  }

  async probeCallStatus(carrierCallId: string): Promise<ProbeCallStatus> {
    // An ID that can't be a Twilio SID names no call here.
    if (!/^[A-Za-z0-9]{2,64}$/.test(carrierCallId)) throw vendorError('not_found', 'no such call in this account');
    const api = await this.#client();
    const call = await api.get(`${api.account}/Calls/${carrierCallId}.json`);
    const status = CALL_STATUSES[stringField(call, 'status') ?? ''];
    if (status === undefined)
      throw vendorError('unavailable', `the call's status ${String(stringField(call, 'status'))} is unknown`);
    return {
      status,
      durationSeconds: wholeOrNull(stringOrNumber(field(call, 'duration'))),
      // Twilio's call resource holds no SIP code.
      sipCode: null,
    };
  }

  // Code calls (contracts Q280) --------------------------------------------------------------------

  async placeCodeCall(input: CodeCallInput): Promise<{ carrierCallId: string }> {
    const parsed = CodeCallInputSchema.safeParse(input);
    if (!parsed.success)
      throw vendorError('invalid_request', `the code call is invalid: ${parsed.error.issues[0]?.message ?? ''}`);
    const code = parsed.data;
    checkUrl(code.keyUrl, 'the key URL');
    checkUrl(code.statusUrl, 'the status URL');
    const api = await this.#client();
    if (!(await heldNumber(api, code.from)) && !(await verifiedCallerId(api, code.from))) {
      throw vendorError('invalid_request', 'the caller ID is neither held nor verified by this account (11.3; Q199)');
    }
    // The prompt rides inline and says no code. With no key pressed, Twilio goes on to the next verb:
    // the prompt once more, then the hang-up, so a voicemail is left with the prompt alone.
    const prompt = gather(code.prompt, code.keyUrl);
    const call = await api.post(`${api.account}/Calls.json`, {
      To: code.to,
      From: code.from,
      Twiml: `<?xml version="1.0" encoding="UTF-8"?><Response>${prompt}${prompt}<Hangup/></Response>`,
      Timeout: CODE_CALLS.RING_SECONDS,
      TimeLimit: CODE_CALLS.MAX_DURATION_SECONDS,
      StatusCallback: code.statusUrl,
      StatusCallbackMethod: 'POST',
      StatusCallbackEvent: ['completed'],
    });
    return { carrierCallId: requiredString(call, 'sid', 'the code call') };
  }

  codeCallReply(reply: CodeCallReply): WebhookResponse {
    return twiml(`${reply.keyUrl === null ? says(reply.lines) : gather(reply.lines, reply.keyUrl)}<Hangup/>`);
  }

  async hangUp(carrierCallId: string): Promise<void> {
    checkSid(carrierCallId, 'the call ID');
    const api = await this.#client();
    const url = `${api.account}/Calls/${carrierCallId}.json`;
    const status = stringField(await api.get(url), 'status');
    if (status !== null && TERMINAL_CALL_STATUSES.has(status)) return;
    try {
      // `completed` ends a call whether it is queued, ringing or connected (Calls API, Status).
      await api.post(url, { Status: 'completed' });
    } catch (error) {
      if (error instanceof TwilioRequestError && error.code === CALL_NOT_IN_PROGRESS) return;
      throw error;
    }
  }

  // Webhooks (10.1, 12; contracts Q2, Q3, Q104) ----------------------------------------------------

  async verifyWebhook(req: RawRequest, routeToken: string): Promise<VerifiedHook | null> {
    const credential = await this.#settings.credentials.byRouteToken('twilio', routeToken);
    if (credential === null || credential.vendor !== 'twilio') return null;
    const authToken = credential.authToken.reveal();
    if (authToken === '') return null;
    const signature = header(req.headers, 'x-twilio-signature');
    if (signature === undefined || signature === '') return null;
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return null;
    }
    const contentType = header(req.headers, 'content-type') ?? '';
    const isForm = contentType === '' || contentType.toLowerCase().startsWith('application/x-www-form-urlencoded');
    if (req.method.toUpperCase() === 'POST' && !isForm) return null;
    const params = req.method.toUpperCase() === 'POST' ? formParams(req.body) : [];
    const expected = await twilioSignature(authToken, req.url, params);
    if (!sameText(signature, expected)) return null;
    const segments = url.pathname.split('/');
    const last = segments.at(-1) ?? '';
    const kind = HOOK_KINDS.has(last) ? last : null;
    const payload = Object.fromEntries(params);
    return {
      adapter: ADAPTER_ID,
      kind,
      credential,
      eventId: await eventIdOf(kind, payload),
      payload,
      query: Object.fromEntries(url.searchParams),
      receivedAt: this.#now(),
      signedAt: null,
    };
  }

  async handleWebhook(hook: VerifiedHook): Promise<CarrierWebhook> {
    const payload = asRecord(hook.payload);
    switch (hook.kind) {
      case 'call-status':
        return { event: callStatusEvent(payload), response: emptyReply() };
      case 'amd':
        return amdWebhook(payload, hook.query);
      case 'code-key':
        return { event: codeKeyEvent(payload), response: twiml('<Hangup/>') };
      case 'sms':
        return { event: await this.#smsEvent(payload, hook.credential), response: emptyReply() };
      default:
        return { event: null, response: emptyReply() };
    }
  }

  async check(credential: Credential): Promise<void> {
    const api = new TwilioClient(asTwilio(credential), this.#fetch, this.#timeoutMs);
    // 7.5 "Validation": GET /Accounts/{sid}, read-only.
    const account = await api.get(`${api.account}.json`);
    const status = stringField(account, 'status');
    if (status === 'suspended') throw vendorError('quota', 'the account is suspended');
    if (status === 'closed') throw vendorError('auth', 'the account is closed');
  }

  async #smsEvent(payload: Record<string, string>, credential: Credential): Promise<CarrierEvent | null> {
    const messageId = payload.MessageSid ?? payload.SmsSid;
    const status = payload.MessageStatus ?? payload.SmsStatus;
    if (messageId === undefined || status === undefined) return null;
    if (status === 'received') {
      const to = payload.To;
      if (to === undefined || !E164Schema.safeParse(to).success) return null;
      return { type: 'sms.received', messageId, from: payload.From ?? '', to, body: payload.Body ?? '' };
    }
    const mapped = TEXT_STATUSES[status];
    if (mapped === undefined) return null;
    // Twilio's status callbacks carry no segment count; the message resource holds Twilio's own
    // (num_segments), read with the webhook's account (Q109; QUESTIONS.md Q7). If that read fails the
    // status still counts, with segments not yet known (null), and a later status settles them.
    let segments = numberOf(payload.NumSegments);
    if (segments === null) {
      try {
        const api = new TwilioClient(asTwilio(credential), this.#fetch, this.#timeoutMs);
        if (/^[A-Za-z0-9]+$/.test(messageId))
          segments = segmentsOf(await api.get(`${api.account}/Messages/${messageId}.json`));
      } catch {
        segments = null;
      }
    }
    return { type: 'sms.status', messageId, status: mapped, segments };
  }

  async #client(): Promise<TwilioClient> {
    return new TwilioClient(await this.#credential(), this.#fetch, this.#timeoutMs);
  }

  async #credential(): Promise<TwilioCredential> {
    const bind = this.#settings.bind;
    if (bind === undefined) {
      const fallback = await this.#settings.credentials.byId('env:twilio');
      if (fallback === null) throw vendorError('auth', 'no default Twilio credential (TWILIO_* settings)');
      return asTwilio(fallback);
    }
    // OwnCarrierUnavailableError passes through unchanged: the work waits for the account (Q202).
    if ('orgId' in bind) return this.#settings.credentials.credentialFor(bind.orgId, 'twilio');
    return asTwilio(bind.credential);
  }
}

/** Makes the carrier, bound as the settings say. */
export function createTwilioCarrier(settings: TwilioCarrierSettings): Carrier {
  return new TwilioCarrier(settings);
}

/**
 * The factory the adapter lookup registers as `twilio` for `carrier` and `carrier.numbers`
 * (`AdapterFactory`, packages/jobs): it makes the carrier for each binding, over the same settings.
 */
export function twilioCarrierFactory(
  settings: Omit<TwilioCarrierSettings, 'bind'>,
): (bind: CredentialBinding | undefined) => Carrier {
  return (bind) => new TwilioCarrier({ ...settings, bind });
}

// Helpers -------------------------------------------------------------------------------------------

function asTwilio(credential: Credential): TwilioCredential {
  if (credential.vendor !== 'twilio') {
    throw vendorError('invalid_request', `a ${credential.vendor} credential can't be used with Twilio`);
  }
  return credential;
}

function checkTrunkSpec(spec: TrunkSpec): void {
  if (spec.name.trim() === '' || spec.name.length > FRIENDLY_NAME_MAX) {
    throw vendorError('invalid_request', `a trunk name is 1 to ${FRIENDLY_NAME_MAX} characters`);
  }
  for (const address of spec.origination ?? []) {
    if (!/^sips?:\S+$/i.test(address.uri)) throw vendorError('invalid_request', 'an origination address is a SIP URI');
    if (!Number.isInteger(address.priority) || address.priority < 0 || address.priority > 65_535) {
      throw vendorError('invalid_request', 'an origination priority is a whole number from 0 to 65535');
    }
  }
  const uris = (spec.origination ?? []).map((address) => address.uri);
  if (new Set(uris).size !== uris.length)
    throw vendorError('invalid_request', 'an origination address is listed twice');
  if (typeof spec.disasterRecoveryUrl === 'string') checkUrl(spec.disasterRecoveryUrl, 'the disaster recovery URL');
  const termination = spec.termination;
  if (termination !== undefined && termination !== null) {
    const maxRef = FRIENDLY_NAME_MAX - FINGERPRINT_MARK.length - FINGERPRINT_HEX;
    if (!/^[A-Za-z0-9_.-]+$/.test(termination.credentialRef) || termination.credentialRef.length > maxRef) {
      throw vendorError('invalid_request', `a credentialRef is 1 to ${maxRef} letters, digits, '.', '_' or '-'`);
    }
    if (termination.username.trim() === '') throw vendorError('invalid_request', 'termination needs a username');
    if (termination.password.reveal() === '') throw vendorError('invalid_request', 'termination needs a password');
    if (termination.geo.length === 0) throw vendorError('invalid_request', 'termination needs at least one country');
  }
}

function checkE164(value: string, what: string): void {
  if (!E164Schema.safeParse(value).success) throw vendorError('invalid_request', `${what} is not an E.164 number`);
}

function checkUrl(value: string, what: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw vendorError('invalid_request', `${what} is not a URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw vendorError('invalid_request', `${what} is not an HTTP URL`);
}

/** Twilio SIDs are letters and digits; anything else would change the request's path. */
function checkSid(value: string, what: string): void {
  if (!/^[A-Za-z0-9]{2,64}$/.test(value)) throw vendorError('invalid_request', `${what} is not a Twilio SID`);
}

function requiredString(body: unknown, name: string, what: string): string {
  const value = stringField(body, name);
  if (value === null || value === '') throw vendorError('unavailable', `${what}: Twilio's answer had no ${name}`);
  return value;
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value) && Number(value) > 0) return Number(value);
  return null;
}

/** Twilio's segment count on a message resource (`num_segments`, a string), or null. */
function segmentsOf(message: unknown): number | null {
  return numberOf(field(message, 'num_segments'));
}

function header(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value;
  return undefined;
}

function asRecord(payload: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof payload !== 'object' || payload === null) return out;
  for (const [name, value] of Object.entries(payload)) if (typeof value === 'string') out[name] = value;
  return out;
}

function readTrunk(body: unknown): TwilioTrunk {
  return {
    sid: requiredString(body, 'sid', 'the trunk'),
    friendlyName: stringField(body, 'friendly_name') ?? '',
    domainName: nonEmpty(stringField(body, 'domain_name')),
    disasterRecoveryUrl: nonEmpty(stringField(body, 'disaster_recovery_url')),
  };
}

function nonEmpty(value: string | null): string | null {
  return value === null || value === '' ? null : value;
}

/** The trunk's termination domain: unique, because the trunk's SID is (QUESTIONS.md Q4). */
function terminationDomain(trunkSid: string): string {
  return `${trunkSid.toLowerCase()}.pstn.twilio.com`;
}

/**
 * Where engines dial out through the trunk: its termination domain over TLS, on Twilio's TLS port
 * (contracts Q251: engines reach the carrier over SIP/TLS, 6.1; QUESTIONS.md Q4).
 */
function terminationUri(domainName: string): string {
  return `sips:${domainName}:5061`;
}

/**
 * Makes the trunk's origination URLs the spec's: an address already there keeps its resource and gets
 * the new priority, a new one is added, and one the spec no longer lists is removed last, so the trunk
 * always has somewhere to send a call. Nothing is written when they already match.
 */
async function syncOrigination(
  api: TwilioClient,
  trunkUrl: string,
  wanted: NonNullable<TrunkSpec['origination']>,
): Promise<void> {
  const url = `${trunkUrl}/OriginationUrls`;
  const existing = (await api.list(url, 'origination_urls', { PageSize: 1000 })).map((item) => ({
    sid: requiredString(item, 'sid', 'an origination URL'),
    sipUrl: stringField(item, 'sip_url') ?? '',
    priority: numberOrNull(field(item, 'priority')),
    enabled: field(item, 'enabled') !== false,
  }));
  for (const address of wanted) {
    const found = existing.find((item) => item.sipUrl === address.uri);
    if (found === undefined) {
      await api.post(url, {
        FriendlyName: `priority ${address.priority}`,
        SipUrl: address.uri,
        Priority: address.priority,
        Weight: 10,
        Enabled: true,
      });
    } else if (found.priority !== address.priority || !found.enabled) {
      await api.post(`${url}/${encodeURIComponent(found.sid)}`, {
        FriendlyName: `priority ${address.priority}`,
        Priority: address.priority,
        Enabled: true,
      });
    }
  }
  for (const item of existing) {
    if (!wanted.some((address) => address.uri === item.sipUrl))
      await api.delete(`${url}/${encodeURIComponent(item.sid)}`);
  }
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

async function attachedCredentialLists(api: TwilioClient, trunkUrl: string): Promise<Array<{ sid: string }>> {
  return (await api.list(`${trunkUrl}/CredentialLists`, 'credential_lists', { PageSize: 1000 })).map((item) => ({
    sid: requiredString(item, 'sid', 'a credential list'),
  }));
}

/**
 * The account's credential list named by `credentialRef`, created or rotated to this username and
 * password (7.3; 12). Twilio never returns a password, so the list's FriendlyName carries a
 * fingerprint of the username and password, `<credentialRef>~<16 hex>`: the same spec again writes
 * nothing, and a new password rotates it (QUESTIONS.md Q4).
 */
async function ensureCredentialList(
  api: TwilioClient,
  termination: NonNullable<NonNullable<TrunkSpec['termination']>>,
): Promise<string> {
  const listsUrl = `${api.account}/SIP/CredentialLists`;
  const fingerprint = (
    await sha256Hex(`drv-termination-v1\n${termination.username}\n${termination.password.reveal()}`)
  ).slice(0, FINGERPRINT_HEX);
  const name = `${termination.credentialRef}${FINGERPRINT_MARK}${fingerprint}`;
  const lists = (await api.list(`${listsUrl}.json`, 'credential_lists', { PageSize: 1000 })).map((item) => ({
    sid: requiredString(item, 'sid', 'a credential list'),
    friendlyName: stringField(item, 'friendly_name') ?? '',
  }));
  const found = lists.find(
    (list) =>
      list.friendlyName === termination.credentialRef ||
      list.friendlyName.startsWith(`${termination.credentialRef}${FINGERPRINT_MARK}`),
  );
  if (found === undefined) {
    const created = await api.post(`${listsUrl}.json`, { FriendlyName: name });
    const sid = requiredString(created, 'sid', 'the credential list');
    await api.post(`${listsUrl}/${encodeURIComponent(sid)}/Credentials.json`, {
      Username: termination.username,
      Password: termination.password.reveal(),
    });
    return sid;
  }
  if (found.friendlyName === name) return found.sid;
  const credentialsUrl = `${listsUrl}/${encodeURIComponent(found.sid)}/Credentials`;
  const held = (await api.list(`${credentialsUrl}.json`, 'credentials', { PageSize: 1000 })).map((item) => ({
    sid: requiredString(item, 'sid', 'a credential'),
    username: stringField(item, 'username') ?? '',
  }));
  const same = held.find((item) => item.username === termination.username);
  if (same === undefined) {
    await api.post(`${credentialsUrl}.json`, {
      Username: termination.username,
      Password: termination.password.reveal(),
    });
  } else {
    await api.post(`${credentialsUrl}/${encodeURIComponent(same.sid)}.json`, {
      Password: termination.password.reveal(),
    });
  }
  // The old username goes only once the new one is in place, so the list is never empty.
  for (const item of held) {
    if (item.username !== termination.username)
      await api.delete(`${credentialsUrl}/${encodeURIComponent(item.sid)}.json`);
  }
  // The name last: if anything above failed, the next ensureTrunk rotates again.
  await api.post(`${listsUrl}/${encodeURIComponent(found.sid)}.json`, { FriendlyName: name });
  return found.sid;
}

/**
 * Lets the account dial the termination's countries (12, toll fraud: CA and US only). Voice dialing
 * geographic permissions are per account, so this only turns the listed countries on; turning every
 * other country off is the operator's one-time step (runbook; QUESTIONS.md Q3).
 */
async function ensureGeoPermissions(api: TwilioClient, geo: ReadonlyArray<'CA' | 'US'>): Promise<void> {
  const off: string[] = [];
  for (const country of [...new Set(geo)]) {
    const state = await api.get(`${TWILIO_VOICE}/DialingPermissions/Countries/${country}`);
    if (field(state, 'low_risk_numbers_enabled') !== true) off.push(country);
  }
  if (off.length === 0) return;
  await api.post(`${TWILIO_VOICE}/DialingPermissions/BulkCountryUpdates`, {
    UpdateRequest: JSON.stringify(off.map((iso) => ({ iso_code: iso, low_risk_numbers_enabled: 'true' }))),
  });
}

async function heldNumber(api: TwilioClient, e164: E164): Promise<boolean> {
  const page = await api.get(`${api.account}/IncomingPhoneNumbers.json`, { PhoneNumber: e164, PageSize: 20 });
  const numbers = field(page, 'incoming_phone_numbers');
  return Array.isArray(numbers) && numbers.some((number) => stringField(number, 'phone_number') === e164);
}

async function verifiedCallerId(api: TwilioClient, e164: E164): Promise<boolean> {
  const page = await api.get(`${api.account}/OutgoingCallerIds.json`, { PhoneNumber: e164, PageSize: 20 });
  const ids = field(page, 'outgoing_caller_ids');
  return Array.isArray(ids) && ids.some((id) => stringField(id, 'phone_number') === e164);
}

/** The AMD URL with what the reply needs (9.2; Q3). Appended as text, so the dialer's URL is kept as it is. */
function amdCallbackUrl(input: DialAndBridgeInput): string {
  const ours = new URLSearchParams({
    [AMD_QUERY.sip]: input.sipUri,
    [AMD_QUERY.headers]: JSON.stringify(input.headers),
    [AMD_QUERY.voicemail]: input.voicemailAudioUrl,
  });
  return `${input.amdUrl}${input.amdUrl.includes('?') ? '&' : '?'}${ours.toString()}`;
}

const CALL_STATUSES: Readonly<Record<string, CarrierCallStatus>> = {
  queued: 'queued',
  initiated: 'queued',
  ringing: 'ringing',
  'in-progress': 'answered',
  answered: 'answered',
  completed: 'completed',
  busy: 'busy',
  'no-answer': 'no_answer',
  failed: 'failed',
  canceled: 'canceled',
};

const TEXT_STATUSES: Readonly<Record<string, Extract<CarrierEvent, { type: 'sms.status' }>['status']>> = {
  accepted: 'queued',
  scheduled: 'queued',
  queued: 'queued',
  sending: 'queued',
  sent: 'sent',
  delivered: 'delivered',
  read: 'delivered',
  undelivered: 'undelivered',
  failed: 'failed',
  canceled: 'failed',
};

function callStatusEvent(payload: Record<string, string>): CarrierEvent | null {
  const carrierCallId = payload.CallSid;
  const status = CALL_STATUSES[payload.CallStatus ?? ''];
  if (carrierCallId === undefined || status === undefined) return null;
  return {
    type: 'call.status',
    carrierCallId,
    status,
    durationSeconds: wholeOrNull(payload.CallDuration),
    sipCode: wholeOrNull(payload.SipResponseCode),
  };
}

function stringOrNumber(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  return undefined;
}

/** The voice of each probe language (QUESTIONS.md Q14): none for English, so the account's mapping for en-CA applies. */
const PROBE_SAY: Readonly<Record<ProbeLanguage, { language: string; voice: string | null }>> = {
  en: { language: 'en-CA', voice: null },
  fr: { language: 'fr-CA', voice: 'Polly.Gabrielle-Neural' },
};

function codeKeyEvent(payload: Record<string, string>): CarrierEvent | null {
  const { CallSid: carrierCallId, Digits: key } = payload;
  if (carrierCallId === undefined || key === undefined || !/^[0-9*#]$/.test(key)) return null;
  return { type: 'code.key', carrierCallId, key };
}

function sayLine(step: { text: string; language: ProbeLanguage }): string {
  const say = PROBE_SAY[step.language];
  const voice = say.voice === null ? '' : ` voice="${escapeXml(say.voice)}"`;
  return `<Say language="${say.language}"${voice}>${escapeXml(step.text)}</Say>`;
}

function says(lines: CodeCallLines): string {
  return lines.map(sayLine).join('');
}

/** The lines, while waiting for one key, which Twilio posts to `keyUrl` as `Digits`. */
function gather(lines: CodeCallLines, keyUrl: string): string {
  const wait = `numDigits="1" timeout="${CODE_CALLS.KEY_WAIT_SECONDS}" action="${escapeXml(keyUrl)}" method="POST"`;
  return `<Gather ${wait}>${says(lines)}</Gather>`;
}

/** A probe's script as TwiML: each pause and line in order, then a hang-up. Every line is escaped. */
function probeTwiml(script: readonly ProbeStep[]): string {
  const steps = script.map((step) => {
    if (step.kind === 'pause') return `<Pause length="${step.seconds}"/>`;
    return sayLine(step);
  });
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${steps.join('')}<Hangup/></Response>`;
}

function wholeOrNull(value: string | undefined): number | null {
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
}

/** Twilio's AnsweredBy as the contracts read it (9.2): a fax is a machine; Q107 for unknown. */
function amdResult(answeredBy: string | undefined): 'human' | 'machine' | 'unknown' {
  if (answeredBy === 'human') return 'human';
  if (answeredBy !== undefined && (answeredBy.startsWith('machine') || answeredBy === 'fax')) return 'machine';
  return 'unknown';
}

function amdWebhook(payload: Record<string, string>, query: Readonly<Record<string, string>>): CarrierWebhook {
  const carrierCallId = payload.CallSid;
  if (carrierCallId === undefined) return { event: null, response: twiml('<Hangup/>') };
  const result = amdResult(payload.AnsweredBy);
  const event: CarrierEvent = { type: 'amd', carrierCallId, result };
  const voicemail = query[AMD_QUERY.voicemail];
  if (result === 'human') {
    const sip = query[AMD_QUERY.sip];
    const headers = parseHeaders(query[AMD_QUERY.headers]);
    // Without its bridge the call can't reach the engine: hang up rather than leave the callee waiting.
    if (sip === undefined || headers === null) return { event, response: twiml('<Hangup/>') };
    return { event, response: twiml(`<Dial><Sip>${escapeXml(sipUriWithHeaders(sip, headers))}</Sip></Dial>`) };
  }
  // A fax gets no message. A machine, and conservatively an unknown answer, get the voicemail after
  // the beep, so the agent never talks to a machine (9.2; Q107; QUESTIONS.md Q8).
  if (payload.AnsweredBy === 'fax' || voicemail === undefined) return { event, response: twiml('<Hangup/>') };
  return { event, response: twiml(`<Play>${escapeXml(voicemail)}</Play><Hangup/>`) };
}

function parseHeaders(text: string | undefined): Record<string, string> | null {
  if (text === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') return null;
      out[name] = value;
    }
    return out;
  } catch {
    return null;
  }
}

function twiml(inner: string): WebhookResponse {
  return {
    status: 200,
    headers: { 'content-type': 'text/xml' },
    body: `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`,
  };
}

function emptyReply(): WebhookResponse {
  return { status: 200, headers: { 'content-type': 'text/xml' }, body: EMPTY_TWIML };
}

/**
 * The provider's event ID, the same when Twilio sends the same webhook again (10.1; Q104): what
 * identifies the event within its kind, else a hash of every parameter (QUESTIONS.md Q2).
 */
async function eventIdOf(kind: string | null, payload: Record<string, string>): Promise<string> {
  const { CallSid, CallStatus, SequenceNumber, AnsweredBy, MessageSid, SmsSid, MessageStatus, SmsStatus } = payload;
  if (kind === 'amd' && CallSid !== undefined) return `amd:${CallSid}:${AnsweredBy ?? ''}`;
  if (kind === 'call-status' && CallSid !== undefined) {
    return `call-status:${CallSid}:${CallStatus ?? ''}:${SequenceNumber ?? ''}`;
  }
  const messageId = MessageSid ?? SmsSid;
  if (kind === 'sms' && messageId !== undefined) return `sms:${messageId}:${MessageStatus ?? SmsStatus ?? ''}`;
  const canonical = Object.keys(payload)
    .sort()
    .map((name) => `${name}=${payload[name]}`)
    .join('&');
  return `${kind ?? 'hook'}:${(await sha256Hex(canonical)).slice(0, 32)}`;
}
