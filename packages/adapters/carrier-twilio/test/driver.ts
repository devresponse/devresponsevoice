// The carrier suite's driver over FakeTwilio (CarrierDriver), with the contracts' FakeCredentialResolver
// standing in for W1-CRED's. Webhooks are signed as Twilio signs them, with the auth token of the
// account that holds the number or call. Every key and token is a made-up value built at run time.

import type {
  Carrier,
  CarrierEvent,
  CodeCallReply,
  Credential,
  CredentialBinding,
  E164,
  OrgId,
  ProbeStep,
  RawRequest,
  TwilioCredential,
  WebhookResponse,
} from '@devresponse/voice-contracts';
import { FakeCredentialResolver } from '@devresponse/voice-contracts/fakes';
import {
  CARRIER_FAILURE_POINTS,
  type CarrierAmdAction,
  type CarrierCallStatusInput,
  type CarrierDriver,
  type CarrierFailurePoint,
  type CarrierSignedHookInput,
  type CarrierTrunkState,
} from '@devresponse/voice-contracts/suites';
import { twilioCarrierFactory, twilioSignature } from '../src/index.ts';
import { FakeTwilio } from './fake-twilio.ts';

export const EDGE = 'https://edge.example.test';
export const ORG_ID: OrgId = 'org_twilio_test';
/** The time the carrier reads webhooks at: it stands still (feature `clock`). */
export const NOW = new Date('2026-12-09T12:00:00Z');
/** Short, so a planned timeout fails fast. */
export const TIMEOUT_MS = 150;

/** A made-up value from parts, so no secret-shaped literal sits in the source. */
export function madeUp(...parts: string[]): string {
  return ['test', ...parts].join('-');
}

function twilio(credential: Credential): TwilioCredential {
  if (credential.vendor !== 'twilio') throw new Error(`expected a Twilio credential, got ${credential.vendor}`);
  return credential;
}

/** A Carrier whose every method runs as itself at the fake, so its requests are logged under its name. */
export function tagged(carrier: Carrier, vendor: FakeTwilio): Carrier {
  const points = new Set<string>(CARRIER_FAILURE_POINTS);
  return new Proxy(carrier, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      if (typeof property === 'string' && points.has(property)) {
        return (...args: unknown[]) =>
          vendor.withMethod(property as CarrierFailurePoint, async () => method.apply(target, args));
      }
      return (...args: unknown[]) => method.apply(target, args);
    },
  });
}

export interface TwilioSetup {
  vendor: FakeTwilio;
  resolver: FakeCredentialResolver;
  defaultCredential: TwilioCredential;
  /** The organization's current credential. */
  org: () => TwilioCredential;
  /** Saves the organization's next key: a new API key secret on the same account and auth token. */
  saveNewKey: () => Promise<TwilioCredential>;
  bound: (binding?: CredentialBinding) => Carrier;
  driver: CarrierDriver;
}

export async function setup(): Promise<TwilioSetup> {
  const vendor = new FakeTwilio();
  const resolver = new FakeCredentialResolver({ now: () => NOW });
  const defaultCredential = twilio(resolver.defaultCredential('twilio'));
  vendor.accept(defaultCredential);
  let version = 0;
  const saveKey = async (): Promise<TwilioCredential> => {
    version += 1;
    resolver.save({
      orgId: ORG_ID,
      vendor: 'twilio',
      accountSid: madeUp('AC', 'org'),
      apiKeySid: madeUp('SK', 'org', `v${version}`),
      apiKeySecret: madeUp('key', 'secret', `v${version}`),
      authToken: madeUp('auth', 'token', 'org'),
    });
    const saved = twilio(await resolver.credentialFor(ORG_ID, 'twilio'));
    vendor.accept(saved);
    return saved;
  };
  let org = await saveKey();
  const factory = twilioCarrierFactory({
    credentials: resolver,
    fetch: vendor.fetch,
    timeoutMs: TIMEOUT_MS,
    now: () => NOW,
  });
  const bound = (binding?: CredentialBinding): Carrier => tagged(factory(binding), vendor);
  const sequences = new Map<string, number>();

  const signed = async (url: string, params: Record<string, string>, accountSid: string): Promise<RawRequest> => {
    const entries = Object.entries(params);
    const signature = await twilioSignature(vendor.authTokenOf(accountSid), url, entries);
    return {
      method: 'POST',
      url,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature },
      body: new TextEncoder().encode(new URLSearchParams(entries).toString()),
    };
  };
  const accountOfRoute = async (routeToken: string): Promise<string> => {
    const credential = await resolver.byRouteToken('twilio', routeToken);
    if (credential === null) throw new Error(`no credential has route token ${routeToken}`);
    return twilio(credential).accountSid;
  };
  let hookCount = 0;

  const driver: CarrierDriver = {
    credentials: () => ({ default: defaultCredential, org, withoutWebhookSecret: null }),
    bound: (binding) => bound(binding),
    saveNewKey: async () => {
      org = await saveKey();
      return org;
    },
    refuseCredential: (credential) => vendor.refuse(twilio(credential)),
    requests: () => vendor.requests,
    signsWebhookTime: () => false,
    async signedHook(input: CarrierSignedHookInput) {
      // Twilio signs no time, so `sentAt` changes nothing.
      const accountSid = await accountOfRoute(input.routeToken);
      const url = `${EDGE}/hooks/twilio/${encodeURIComponent(input.routeToken)}/${input.kind}`;
      hookCount += 1;
      const n = String(hookCount).padStart(32, '0');
      const params: Record<string, string> =
        input.kind === 'sms'
          ? {
              MessageSid: `SM${n}`,
              SmsSid: `SM${n}`,
              AccountSid: accountSid,
              From: '+15145550142',
              To: '+15145550100',
              Body: 'Hello',
              NumSegments: '1',
              SmsStatus: 'received',
            }
          : input.kind === 'call-status'
            ? { CallSid: `CA${n}`, AccountSid: accountSid, CallStatus: 'ringing', SequenceNumber: '0' }
            : { CallSid: `CA${n}`, AccountSid: accountSid, AnsweredBy: 'human', CallStatus: 'in-progress' };
      return signed(url, params, accountSid);
    },
    async signedIncomingText({ to, from, body }) {
      const held = vendor.numberByE164(to);
      if (held === null || held.number.smsUrl === null) throw new Error(`no number ${to} with an SMS URL is held`);
      hookCount += 1;
      const sid = `SM${String(hookCount).padStart(32, 'f')}`;
      return signed(
        held.number.smsUrl,
        {
          MessageSid: sid,
          SmsSid: sid,
          SmsMessageSid: sid,
          AccountSid: held.accountSid,
          From: from,
          To: to,
          Body: body,
          NumMedia: '0',
          NumSegments: '1',
          SmsStatus: 'received',
        },
        held.accountSid,
      );
    },
    async signedTextStatus({
      messageId,
      status,
    }: {
      messageId: string;
      status: Extract<CarrierEvent, { type: 'sms.status' }>['status'];
    }) {
      const found = vendor.message(messageId);
      if (found === null || found.message.statusCallback === null)
        throw new Error(`no text ${messageId} with a status URL`);
      // Twilio's status callbacks carry no segment count (QUESTIONS.md Q7).
      return signed(
        found.message.statusCallback,
        {
          MessageSid: messageId,
          SmsSid: messageId,
          AccountSid: found.accountSid,
          From: found.message.from,
          To: found.message.to,
          MessageStatus: status,
          SmsStatus: status,
          ApiVersion: '2010-04-01',
        },
        found.accountSid,
      );
    },
    async signedCallStatus(input: CarrierCallStatusInput) {
      const found = vendor.call(input.carrierCallId);
      if (found === null || found.call.statusCallback === null) throw new Error(`no call ${input.carrierCallId}`);
      const status = { answered: 'in-progress', no_answer: 'no-answer' }[input.status as string] ?? input.status;
      vendor.setCallStatus(input.carrierCallId, status);
      const sequence = sequences.get(input.carrierCallId) ?? 0;
      sequences.set(input.carrierCallId, sequence + 1);
      return signed(
        found.call.statusCallback,
        {
          CallSid: input.carrierCallId,
          AccountSid: found.accountSid,
          From: found.call.from,
          To: found.call.to,
          CallStatus: status,
          Direction: 'outbound-api',
          SequenceNumber: String(sequence),
          ...(input.durationSeconds === undefined ? {} : { CallDuration: String(input.durationSeconds) }),
          ...(input.sipCode === undefined ? {} : { SipResponseCode: String(input.sipCode) }),
        },
        found.accountSid,
      );
    },
    async signedAmd({ carrierCallId, result }) {
      const found = vendor.call(carrierCallId);
      if (found === null || found.call.url === null) throw new Error(`no call ${carrierCallId}`);
      vendor.setCallStatus(carrierCallId, 'in-progress');
      const answeredBy = { human: 'human', machine: 'machine_end_beep', unknown: 'unknown' }[result];
      return signed(
        found.call.url,
        {
          CallSid: carrierCallId,
          AccountSid: found.accountSid,
          From: found.call.from,
          To: found.call.to,
          CallStatus: 'in-progress',
          Direction: 'outbound-api',
          AnsweredBy: answeredBy,
          MachineDetectionDuration: '2100',
        },
        found.accountSid,
      );
    },
    afterAmd: (_carrierCallId: string, response: WebhookResponse) => readTwiml(response),
    seedNumbers: (numbers) => vendor.seedNumbers(numbers),
    setCallerIdStatus: (e164, status) => vendor.setCallerIdStatus(e164, status),
    ownerEntersCode: (e164, code) => vendor.ownerEntersCode(e164, code),
    sentCode: () => null,
    failNext: (point, kind) => {
      // Twilio takes replies, not commands: handleWebhook makes no request on the AMD, call-status or
      // incoming-text webhooks the suite tries (QUESTIONS.md Q7 covers the text status's one read).
      if (point === 'handleWebhook') return false;
      vendor.failNext(point, kind);
      return true;
    },
    now: () => NOW,
    trunk: (sid) => trunkState(vendor, sid),
    number: (sid) => {
      const number = vendor.number(sid);
      if (number === null) return null;
      return {
        numberId: number.sid,
        e164: number.e164,
        carrierTrunkId: number.trunkSid ?? '',
        smsUrl: number.smsUrl ?? '',
      };
    },
    outbox: () =>
      vendor.messages.map((message) => ({
        id: message.sid,
        from: message.from,
        to: message.to,
        body: message.body,
        statusUrl: message.statusCallback,
        segments: message.segments,
      })),
    dials: () =>
      vendor.dials.map((call) => ({
        carrierCallId: call.sid,
        to: call.to as E164,
        from: call.from as E164,
        amd: call.machineDetection !== null,
        statusUrl: call.statusCallback ?? '',
        amdUrl: call.url ?? '',
      })),
    probeCalls: () =>
      vendor.probeCalls.map((call) => ({
        carrierCallId: call.sid,
        from: call.from as E164,
        to: call.to as E164,
        script: probeSteps(call.twiml ?? ''),
        ringSeconds: call.timeout ?? 0,
        maxDurationSeconds: call.timeLimit ?? 0,
        amd: call.machineDetection !== null,
      })),
    settleProbeCall: (input: CarrierCallStatusInput) => {
      const status = { answered: 'in-progress', no_answer: 'no-answer' }[input.status as string] ?? input.status;
      vendor.setCallStatus(input.carrierCallId, status);
      // Twilio's call resource holds the billed duration, but no SIP code.
      vendor.setCallDuration(input.carrierCallId, input.durationSeconds ?? null);
    },
    codeCalls: () =>
      vendor.codeCalls.map((call) => {
        const asked = codeSteps(call.twiml ?? '');
        if (asked.length !== 2 || JSON.stringify(asked[0]) !== JSON.stringify(asked[1])) {
          throw new Error('a code call asks twice, with the same prompt');
        }
        const [{ lines, keyUrl }] = asked as [CodeCallReply];
        return {
          carrierCallId: call.sid,
          from: call.from as E164,
          to: call.to as E164,
          prompt: lines,
          keyUrl: keyUrl ?? '',
          statusUrl: call.statusCallback ?? '',
          ringSeconds: call.timeout ?? 0,
          maxDurationSeconds: call.timeLimit ?? 0,
        };
      }),
    async signedCodeKey({ carrierCallId, key }) {
      const found = vendor.call(carrierCallId);
      const keyUrl = found === null ? null : (codeSteps(found.call.twiml ?? '')[0]?.keyUrl ?? null);
      if (found === null || keyUrl === null) throw new Error(`no code call ${carrierCallId}`);
      vendor.setCallStatus(carrierCallId, 'in-progress');
      return signed(
        keyUrl,
        {
          CallSid: carrierCallId,
          AccountSid: found.accountSid,
          From: found.call.from,
          To: found.call.to,
          CallStatus: 'in-progress',
          Direction: 'outbound-api',
          Digits: key,
          FinishedOnKey: '',
          msg: 'Gather End',
        },
        found.accountSid,
      );
    },
    afterCodeKey: (response) => codeSteps(response.body ?? '')[0] as CodeCallReply,
    callIsUp: (sid) => {
      const status = vendor.call(sid)?.call.status;
      return status === 'queued' || status === 'ringing' || status === 'in-progress';
    },
  };

  return {
    vendor,
    resolver,
    defaultCredential,
    org: () => org,
    saveNewKey: () => driver.saveNewKey() as Promise<TwilioCredential>,
    bound,
    driver,
  };
}

/** The trunk as the contract reads it, from Twilio's state (CarrierTrunkState). */
export function trunkState(vendor: FakeTwilio, sid: string): CarrierTrunkState | null {
  const trunk = vendor.trunk(sid);
  if (trunk === null) return null;
  const listSid = trunk.credentialLists[0];
  const list = listSid === undefined ? null : vendor.credentialList(trunk.accountSid, listSid);
  const credential = list === null ? undefined : [...list.credentials.values()][0];
  const geo = vendor
    .dialingCountries(trunk.accountSid)
    .filter((iso): iso is 'CA' | 'US' => iso === 'CA' || iso === 'US');
  return {
    carrierTrunkId: trunk.sid,
    name: trunk.friendlyName,
    origination: [...trunk.origination.values()]
      .filter((item) => item.enabled)
      .map((item) => ({ uri: item.sipUrl, priority: item.priority })),
    termination:
      list === null || credential === undefined
        ? null
        : {
            credentialRef: list.friendlyName.split('~')[0] ?? '',
            username: credential.username,
            password: credential.password,
            geo,
          },
    terminationUri: list !== null && trunk.domainName !== null ? `sips:${trunk.domainName}:5061` : null,
    disasterRecoveryUrl: trunk.disasterRecoveryUrl,
  };
}

/** What Twilio does with the call after the AMD reply's TwiML (9.2). */
export function readTwiml(response: WebhookResponse): CarrierAmdAction {
  const body = response.body ?? '';
  const sip = body.match(/<Dial><Sip>([^<]*)<\/Sip><\/Dial>/);
  if (sip !== null) {
    const uri = unescapeXml(sip[1] ?? '');
    const at = uri.indexOf('?');
    const headers: Record<string, string> = {};
    if (at >= 0) for (const [name, value] of new URLSearchParams(uri.slice(at + 1))) headers[name] = value;
    return { action: 'bridge', sipUri: at >= 0 ? uri.slice(0, at) : uri, headers };
  }
  const play = body.match(/<Play>([^<]*)<\/Play>/);
  if (play !== null) return { action: 'voicemail', audioUrl: unescapeXml(play[1] ?? '') };
  return { action: 'none' };
}

/** A probe's inline TwiML read back as ProbeSteps (13.4): Pause by length, Say by language, Hangup ends it. */
export function probeSteps(twiml: string): ProbeStep[] {
  const steps: ProbeStep[] = [];
  const body = twiml.match(/<Response>([\s\S]*)<\/Response>/)?.[1] ?? '';
  const pattern =
    /<Pause length="(\d+)"\/>|<Say language="([a-z]{2})-CA"(?: voice="[^"]*")?>([^<]*)<\/Say>|<Hangup\/>/g;
  let consumed = 0;
  for (const match of body.matchAll(pattern)) {
    if (match.index !== consumed) throw new Error(`unexpected TwiML at ${consumed}: ${body.slice(consumed)}`);
    consumed = match.index + match[0].length;
    if (match[1] !== undefined) steps.push({ kind: 'pause', seconds: Number(match[1]) });
    else if (match[2] !== undefined) {
      const language = match[2];
      if (language !== 'en' && language !== 'fr') throw new Error(`a probe speaks en or fr, not ${language}`);
      steps.push({ kind: 'say', text: unescapeXml(match[3] ?? ''), language });
    } else if (consumed !== body.length) throw new Error('the script goes on after its Hangup');
  }
  if (consumed !== body.length || !body.endsWith('<Hangup/>')) throw new Error('a probe script ends with Hangup');
  return steps;
}

/** A code call's TwiML read back (contracts Q280): each Gather with its lines, or the lines alone; then Hangup. */
export function codeSteps(xml: string): CodeCallReply[] {
  const body = xml.match(/<Response>([\s\S]*)<Hangup\/><\/Response>$/)?.[1];
  if (body === undefined) throw new Error('a code call ends with Hangup');
  const lines = (says: string): CodeCallReply['lines'] =>
    probeSteps(`<Response>${says}<Hangup/></Response>`).map((step) => {
      if (step.kind !== 'say') throw new Error('a code call only speaks');
      return { text: step.text, language: step.language };
    });
  if (!body.includes('<Gather')) return [{ lines: lines(body), keyUrl: null }];
  const asked: CodeCallReply[] = [];
  const rest = body.replace(
    /<Gather numDigits="1" timeout="\d+" action="([^"]*)" method="POST">([\s\S]*?)<\/Gather>/g,
    (_all, url: string, says: string) => {
      asked.push({ lines: lines(says), keyUrl: unescapeXml(url) });
      return '';
    },
  );
  if (rest !== '') throw new Error(`unexpected TwiML: ${rest}`);
  return asked;
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
