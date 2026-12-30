// FakeCarrier: an in-memory phone carrier (10.6) for tests: trunks, a pool of numbers for sale, caller
// IDs and their outbound registration, texts and Out-B dialing. W1-SETUP, W1-RUN, W2-DIAL and W2-CID
// test against it.
//
// PROVISIONAL (20.1 row 1): built from the provider calls in 10.2 and the webhooks in 10.1, not from
// recorded traffic. Phase 0's recordings replace this behaviour (P0-2); adapters keep passing the same
// suite. Its webhooks carry the telephony fakes' signature over URL and body
// (TELEPHONY_FAKE_SIGNATURE_HEADER). The two carriers differ the way 10.1, 10.6 and 11.3 say they do,
// in the fake's own wire format, which imitates neither vendor exactly:
// - `twilio`: form bodies, which sign no time, so its hooks' `signedAt` is null; caller-ID
//   verification shows a code the owner enters on the carrier's call; the AMD webhook's reply tells
//   the carrier what to do (FakeCarrierAmdReplySchema).
// - `telnyx`: JSON bodies (FakeCarrierJsonHookBodySchema) that sign the time they were sent
//   (`meta.sent_at`), so verifyWebhook refuses one sent more than INBOUND_WEBHOOKS.REPLAY_WINDOW_MS
//   before or after the fake's clock (12); the carrier sends the owner a code; handleWebhook sends
//   the AMD command itself, with the webhook's credential, and replies an empty 200.
// Out-B (9.2): dialAndBridge carries the bridge's SIP address, headers and voicemail in the AMD URL's
// query (`dr_sip`, `dr_headers`, `dr_voicemail`), because an adapter keeps no state, and the carrier
// calls that URL back as it was given. ensureTrunk patches (TrunkSpec): a field left out keeps its
// value, and `null` removes it.
// Probe calls (13.4; QUESTIONS.md Q270): placeProbeCall keeps the call and its script, which start
// `queued`; the test moves them on with settleProbeCall, and probeCallStatus reads them back.
//
// Credentials (7.5, Q4), as in FakeVoiceEngine: one vendor side serves every instance `bound()` makes;
// an instance is bound to an organization, to one credential or to the operator's default; every
// request is logged with the credential it used; a credential's ID is an account that holds trunks,
// numbers, verified caller IDs, registrations, texts and calls, and a request about another account's
// object fails as `not_found`; a refused credential fails as `auth`. The carrier signs a webhook with
// the current secret of the account it concerns (`byId`), or of the route token's credential for
// `signedHook`. A credential with no webhook secret verifies nothing (7.5 "Webhooks"; QUESTIONS.md Q3);
// the fake signs its webhooks with an empty key, as a forger could.
//
// The fake is also the driver of its own vendor side, so carrierContract runs against it in
// test/carrier.test.ts: it implements CarrierDriver but for the credential store (`credentials` and
// `saveNewKey`), which the test holds. Test controls are its public methods after `check`; none is
// part of the Carrier interface.

import { z } from 'zod';
import type { E164 } from '../common.ts';
import { E164Schema, TimestampSchema } from '../common.ts';
import { INBOUND_WEBHOOKS } from '../constants.ts';
import type {
  CarrierAmdAction,
  CarrierCallStatusInput,
  CarrierCodeCallRecord,
  CarrierDialRecord,
  CarrierDriver,
  CarrierFailurePoint,
  CarrierNumberState,
  CarrierOutboundRegistration,
  CarrierProbeCallRecord,
  CarrierSeedNumber,
  CarrierSentText,
  CarrierTrunkState,
  CarrierVendorRequest,
} from '../suites/carrier.ts';
import type {
  CallerIdVerification,
  Carrier,
  CarrierCallStatus,
  CarrierEvent,
  CarrierId,
  CarrierWebhook,
  CodeCallInput,
  CodeCallReply,
  DialAndBridgeInput,
  ProbeCallInput,
  ProbeCallStatus,
  TrunkRef,
  TrunkSpec,
} from '../vendors/carrier.ts';
import { CODE_CALLS, CodeCallInputSchema, CodeCallLinesSchema, ProbeCallInputSchema } from '../vendors/carrier.ts';
import type { Credential, Vendor } from '../vendors/credentials.ts';
import { credentialRef } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';
import { VendorError } from '../vendors/errors.ts';
import type { RawRequest, VerifiedHook, WebhookResponse } from '../vendors/http.ts';
import type { TelephonyFakeCredentialLookup } from './voice-engine.ts';
import {
  signedTelephonyFakeRequest,
  telephonyFakeDefaultResolver,
  telephonyFakeHookParts,
  telephonyFakeHookUrl,
  telephonyFakeWebhookSecret,
  verifyTelephonyFakeRequest,
} from './voice-engine.ts';

/**
 * The numbers a FakeCarrier offers unless told otherwise (10.6 searchNumbers). All are fictional:
 * 555-0100 to 555-0199 are reserved for fiction in North America.
 */
export const FAKE_CARRIER_NUMBERS: readonly CarrierSeedNumber[] = [
  { e164: '+15145550101', country: 'CA' },
  { e164: '+15145550102', country: 'CA' },
  { e164: '+14165550101', country: 'CA' },
  { e164: '+14165550102', country: 'CA' },
  { e164: '+12125550101', country: 'US' },
  { e164: '+12125550102', country: 'US' },
  { e164: '+14155550101', country: 'US' },
  { e164: '+14155550102', country: 'US' },
];

// The fake carrier's wire format (provisional) -----------------------------------------------------------

/**
 * The body of a `telnyx` fake webhook (10.1): the event ID, a type, the same fields a `twilio` fake
 * form carries, such as `CallSid` and `CallStatus`, and the time the carrier sent it, which the
 * signature covers (12 "5-minute replay window"; VerifiedHook.signedAt). A `twilio` fake form carries
 * the event ID as `EventSid`, and no time.
 */
export const FakeCarrierJsonHookBodySchema = z.strictObject({
  data: z.strictObject({
    /** The provider's event ID: handlers are idempotent on it (10.1). */
    id: z.string().min(1),
    event_type: z.string().min(1),
    occurred_at: TimestampSchema,
    payload: z.record(z.string(), z.string()),
  }),
  meta: z.strictObject({
    /** When the carrier sent this delivery: the signed time verifyWebhook checks against its replay window. */
    sent_at: TimestampSchema,
  }),
});
/** A `telnyx` fake webhook's JSON body (10.1): FakeCarrierJsonHookBodySchema. */
export type FakeCarrierJsonHookBody = z.infer<typeof FakeCarrierJsonHookBodySchema>;

/** The reply a `twilio` fake expects to its AMD webhook (9.2): bridge to the engine, play the voicemail, or hang up. */
export const FakeCarrierAmdReplySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('bridge'), sip_uri: z.string(), headers: z.record(z.string(), z.string()) }),
  z.strictObject({ action: z.literal('play'), url: z.string() }),
  z.strictObject({ action: z.literal('hangup') }),
]);
/** A `twilio` fake's AMD reply (9.2): FakeCarrierAmdReplySchema. */
export type FakeCarrierAmdReply = z.infer<typeof FakeCarrierAmdReplySchema>;

/** The reply the fake expects to a `code-key` webhook (contracts Q280): codeCallReply's, as JSON. */
export const FakeCarrierCodeReplySchema = z.strictObject({
  lines: CodeCallLinesSchema,
  key_url: z.string().nullable(),
});

interface CarrierStyle {
  body: 'form' | 'json';
  /** 12, VerifiedHook.signedAt: Telnyx signs the time it sends a webhook; Twilio signs none. */
  signsTime: boolean;
  /** 11.3: Twilio shows a code the owner enters on its call; Telnyx sends the owner a code. */
  callerId: 'shown-code' | 'sent-code';
  /** 9.2: Twilio takes the AMD webhook's reply; Telnyx takes a command (CarrierWebhook.response). */
  amd: 'reply' | 'command';
}

const STYLES: Readonly<Record<CarrierId, CarrierStyle>> = {
  twilio: { body: 'form', signsTime: false, callerId: 'shown-code', amd: 'reply' },
  telnyx: { body: 'json', signsTime: true, callerId: 'sent-code', amd: 'command' },
};

type TextStatus = Extract<CarrierEvent, { type: 'sms.status' }>['status'];
type AmdResult = Extract<CarrierEvent, { type: 'amd' }>['result'];
type CallerIdStatus = 'verified' | 'pending' | 'unsupported';

const TEXT_STATUSES: readonly TextStatus[] = ['queued', 'sent', 'delivered', 'failed', 'undelivered'];

/** Call statuses on the wire, in the fake's own spelling. */
const WIRE_CALL_STATUS: Readonly<Record<CarrierCallStatus, string>> = {
  queued: 'queued',
  ringing: 'ringing',
  answered: 'in-progress',
  completed: 'completed',
  busy: 'busy',
  no_answer: 'no-answer',
  failed: 'failed',
  canceled: 'canceled',
};
const CALL_STATUSES = Object.keys(WIRE_CALL_STATUS) as CarrierCallStatus[];
const OVER: ReadonlySet<CarrierCallStatus> = new Set(['completed', 'busy', 'no_answer', 'failed', 'canceled']);
const WIRE_AMD_RESULT: Readonly<Record<AmdResult, string>> = {
  human: 'human',
  machine: 'machine_start',
  unknown: 'unknown',
};

// The fake carrier -----------------------------------------------------------------------------------

const FAKE_EPOCH_MS = Date.UTC(2026, 0, 1);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** What happens once the carrier dials an Out-B call (9.2), for signedDialOutcome. */
export type FakeCarrierDialOutcome =
  /** AMD's result: human bridges to the engine, machine plays the voicemail (9.2). */
  | { answeredBy: AmdResult }
  /** The callee never answered. */
  | { status: 'busy' | 'no_answer' | 'failed' };

/** A trunk as the fake holds it (8, `trunks`), with the ID of the credential whose account holds it (7.5). */
export interface FakeCarrierTrunk extends CarrierTrunkState {
  account: Credential['id'];
}

/** A number the fake holds for us, with the ID of the credential whose account holds it (7.5). */
export interface FakeCarrierNumber extends CarrierNumberState {
  account: Credential['id'];
}

/** A number's outbound caller-ID registration (11.3, 12), with the ID of the credential whose account made it (7.5). */
export interface FakeCarrierRegistration extends CarrierOutboundRegistration {
  account: Credential['id'];
}

/** A text the fake sent, with the ID of the credential whose account sent it (7.5; 14.4). */
export interface FakeCarrierText extends CarrierSentText {
  account: Credential['id'];
}

/** An Out-B dial as the fake holds it (9.2): its account, whether it is up, and its scripted outcome. */
export interface FakeCarrierDial extends CarrierDialRecord {
  account: Credential['id'];
  up: boolean;
  outcome: FakeCarrierDialOutcome;
}

/** A probe call as the fake holds it (13.4): its account, whether it is up, and what the carrier reports of it. */
export interface FakeCarrierProbeCall extends CarrierProbeCallRecord, ProbeCallStatus {
  account: Credential['id'];
  up: boolean;
}

/** A code call as the fake holds it (Q280): its account and whether it is up. */
export interface FakeCarrierCodeCall extends CarrierCodeCallRecord {
  account: Credential['id'];
  up: boolean;
}

/** How a FakeCarrier (10.6) is set up. */
export interface FakeCarrierOptions {
  /** The carrier to imitate (default `twilio`): its id and vendor, its webhook bodies, caller-ID and AMD flows. */
  carrier?: CarrierId;
  /** The credentials (7.5): see TelephonyFakeCredentialLookup. Default: telephonyFakeDefaultResolver(). */
  credentials?: TelephonyFakeCredentialLookup;
  /** Whose credential this instance's requests use (Q4, CredentialBinding). Default: the operator's. */
  bind?: CredentialBinding;
  /** The numbers for sale (default FAKE_CARRIER_NUMBERS). */
  numbers?: readonly CarrierSeedNumber[];
  /**
   * The clock for the times webhooks are sent and received, and for the replay window (12). Default:
   * stopped at 2026-01-01T00:00:00Z.
   */
  now?: () => Date;
  /**
   * Whether the carrier registers numbers for outbound caller ID (registerOutboundNumber; 11.3).
   * False answers `unsupported`, as a carrier with no equivalent yet does (QUESTIONS.md Q12). Default true.
   */
  outboundRegistration?: boolean;
}

/** A webhook for the fake to sign (10.1), to the route's path. */
export interface FakeCarrierHookInput {
  /** Names the credential whose secret signs it (10.1). */
  routeToken: string;
  /** The path's `{kind}` segment (10.1): `sms`, `call-status`, `amd`. */
  kind: string;
  /** The webhook's fields, such as `CallSid` and `CallStatus`. Default: a plausible set for the kind. */
  fields?: Readonly<Record<string, string>>;
  /** The provider's event ID. Default: a fresh one. */
  eventId?: string;
  /** When the carrier sends it, which `telnyx` signs (`meta.sent_at`) and `twilio` doesn't. Default: the fake's clock. */
  sentAt?: Date;
}

interface TrunkRecord {
  carrierTrunkId: string;
  account: Credential['id'];
  name: string;
  origination: Array<{ uri: string; priority: number }>;
  termination: { credentialRef: string; username: string; password: string; geo: Array<'CA' | 'US'> } | null;
  disasterRecoveryUrl: string | null;
}

interface Verification {
  e164: E164;
  code: string;
  /** The code the owner entered on the carrier's call (`shown-code`). */
  entered: string | null;
}

/** The vendor's side, shared by every instance `bound()` makes. */
interface VendorSide {
  available: CarrierSeedNumber[];
  /** By account and name. */
  trunks: Map<string, TrunkRecord>;
  held: Map<string, FakeCarrierNumber>;
  texts: FakeCarrierText[];
  dials: Map<string, FakeCarrierDial>;
  outcomes: FakeCarrierDialOutcome[];
  /** Probe calls (13.4), by carrier call ID. */
  probes: Map<string, FakeCarrierProbeCall>;
  /** Code calls (Q280), by carrier call ID. */
  codeCalls: Map<string, FakeCarrierCodeCall>;
  /** What the carrier says for a caller ID in any account (setCallerIdStatus). */
  dispositions: Map<E164, CallerIdStatus>;
  /** Verifications in progress, by account and number. */
  verifications: Map<string, Verification>;
  /** Caller IDs verified, by account and number. */
  verified: Set<string>;
  /** Whether the carrier registers outbound numbers at all (FakeCarrierOptions.outboundRegistration). */
  registersOutbound: boolean;
  /** Outbound caller-ID registrations, by account and number (11.3). */
  registrations: Map<string, FakeCarrierRegistration>;
  /** Numbers whose registrations the vendor holds for review (holdRegistration). */
  underReview: Set<E164>;
  /** The AMD commands handleWebhook sent (`command` style), by call. */
  amdActions: Map<string, CarrierAmdAction>;
  failures: Map<CarrierFailurePoint, Array<{ kind: VendorFailureKind; detail: string }>>;
  /** `{id}#{version}` of every credential the vendor refuses. */
  refused: Set<string>;
  requests: CarrierVendorRequest[];
  counts: {
    trunks: number;
    numbers: number;
    texts: number;
    inbound: number;
    calls: number;
    hooks: number;
    codes: number;
  };
}

/**
 * An in-memory Carrier (10.6), provisional (20.1 row 1), and the driver of its own vendor side. See
 * the file's header for the two carriers' styles, credentials and accounts.
 */
export class FakeCarrier implements Carrier, Omit<CarrierDriver, 'credentials' | 'saveNewKey'> {
  readonly id: CarrierId;
  readonly vendor: Vendor;

  readonly #style: CarrierStyle;
  readonly #credentials: TelephonyFakeCredentialLookup;
  readonly #binding: CredentialBinding | undefined;
  readonly #now: () => Date;
  #vendor: VendorSide;

  constructor(options: FakeCarrierOptions = {}) {
    this.id = options.carrier ?? 'twilio';
    this.vendor = this.id;
    this.#style = STYLES[this.id];
    this.#credentials = options.credentials ?? telephonyFakeDefaultResolver();
    this.#binding = options.bind;
    this.#now = options.now ?? (() => new Date(FAKE_EPOCH_MS));
    this.#vendor = newVendorSide(options.outboundRegistration ?? true);
    this.seedNumbers(options.numbers ?? FAKE_CARRIER_NUMBERS);
  }

  // Carrier ----------------------------------------------------------------------------------------

  /**
   * Creates the trunk named `spec.name` in the bound credential's account, or patches the one of that
   * account with that name (TrunkSpec): a field the spec leaves out keeps its value, and `null`
   * removes it. A patched trunk keeps its carrierTrunkId and termination URI; termination credentials
   * given replace the old ones (rotation, 7.3). Creating a trunk needs origination: without it,
   * `invalid_request`, as for a blank name, an origination address that isn't a SIP URI, a disaster
   * recovery URL that isn't a URL, or termination with an empty list name, username or password.
   */
  async ensureTrunk(spec: TrunkSpec): Promise<TrunkRef> {
    const credential = await this.#request('ensureTrunk');
    if (spec.name.trim().length === 0) throw this.#error('invalid_request', 'a trunk needs a name');
    for (const address of spec.origination ?? []) {
      if (!isSipUri(address.uri)) throw this.#error('invalid_request', `${address.uri} is not a SIP URI`);
    }
    const { termination, disasterRecoveryUrl } = spec;
    if (typeof disasterRecoveryUrl === 'string' && !URL.canParse(disasterRecoveryUrl)) {
      throw this.#error('invalid_request', `${disasterRecoveryUrl} is not a URL`);
    }
    if (termination !== undefined && termination !== null) {
      const { credentialRef: list, username, password } = termination;
      if (list.length === 0 || username.length === 0 || password.reveal().length === 0) {
        throw this.#error('invalid_request', 'termination needs a credential list, a username and a password');
      }
    }
    const key = accountKey(credential.id, spec.name);
    const existing = this.#vendor.trunks.get(key);
    const origination = spec.origination ?? existing?.origination;
    if (origination === undefined) {
      throw this.#error(
        'invalid_request',
        `creating trunk ${spec.name} in the account of ${credential.id} needs origination`,
      );
    }
    const record: TrunkRecord = {
      carrierTrunkId: existing?.carrierTrunkId ?? `${this.id}-trunk-${++this.#vendor.counts.trunks}`,
      account: credential.id,
      name: spec.name,
      origination: origination.map((address) => ({ ...address })),
      termination:
        termination === undefined
          ? (existing?.termination ?? null)
          : termination === null
            ? null
            : {
                credentialRef: termination.credentialRef,
                username: termination.username,
                password: termination.password.reveal(),
                geo: [...termination.geo],
              },
      disasterRecoveryUrl:
        disasterRecoveryUrl === undefined ? (existing?.disasterRecoveryUrl ?? null) : disasterRecoveryUrl,
    };
    this.#vendor.trunks.set(key, record);
    return this.#ref(record);
  }

  /** The numbers for sale in the country, and in the area code when given, in the order they were offered. */
  async searchNumbers(query: { country: 'CA' | 'US'; areaCode?: string }): Promise<E164[]> {
    await this.#request('searchNumbers');
    const { areaCode } = query;
    if (areaCode !== undefined && !/^\d{3}$/.test(areaCode)) {
      throw this.#error('invalid_request', `${areaCode} is not an area code`);
    }
    return this.#vendor.available
      .filter((offer) => offer.country === query.country)
      .filter((offer) => areaCode === undefined || offer.e164.startsWith(`+1${areaCode}`))
      .map((offer) => offer.e164);
  }

  /**
   * Takes a number off sale and puts it on the trunk, in the bound credential's account. A trunk of
   * another account or carrier, or none: `not_found` or `invalid_request`; a number not for sale:
   * `invalid_request`.
   */
  async buyNumber(e164: E164, trunk: TrunkRef, smsUrl: string): Promise<{ numberId: string }> {
    const credential = await this.#request('buyNumber');
    if (trunk.carrier !== this.id) {
      throw this.#error('invalid_request', `trunk ${trunk.carrierTrunkId} is at ${trunk.carrier}`);
    }
    const record = [...this.#vendor.trunks.values()].find(
      (candidate) => candidate.carrierTrunkId === trunk.carrierTrunkId && candidate.account === credential.id,
    );
    if (record === undefined) {
      throw this.#error('not_found', `no trunk ${trunk.carrierTrunkId} in the account of ${credential.id}`);
    }
    if (!URL.canParse(smsUrl)) throw this.#error('invalid_request', `${smsUrl} is not a URL`);
    const index = this.#vendor.available.findIndex((offer) => offer.e164 === e164);
    if (index < 0) throw this.#error('invalid_request', `${e164} is not for sale`);
    this.#vendor.available.splice(index, 1);
    const numberId = `${this.id}-number-${++this.#vendor.counts.numbers}`;
    this.#vendor.held.set(numberId, {
      numberId,
      account: credential.id,
      e164,
      carrierTrunkId: trunk.carrierTrunkId,
      smsUrl,
    });
    return { numberId };
  }

  /**
   * Gives the number up, with its outbound registration; it doesn't go back on sale. A number the
   * account doesn't hold: `not_found`.
   */
  async releaseNumber(numberId: string): Promise<void> {
    const credential = await this.#request('releaseNumber');
    const held = this.#vendor.held.get(numberId);
    if (held === undefined || held.account !== credential.id) {
      throw this.#error('not_found', `no number ${numberId} in the account of ${credential.id}`);
    }
    this.#vendor.held.delete(numberId);
    this.#vendor.registrations.delete(accountKey(credential.id, held.e164));
  }

  /**
   * The status set with setCallerIdStatus; otherwise `verified` for a number the account holds or has
   * verified, and a new verification for any other: `pending` with a fresh six-digit code to show
   * (`twilio`), or with none because the carrier sent it (`telnyx`; read it with sentCode).
   */
  async verifyCallerId(e164: E164): Promise<CallerIdVerification> {
    const credential = await this.#request('verifyCallerId');
    if (!E164Schema.safeParse(e164).success) throw this.#error('invalid_request', `${e164} is not E.164`);
    const key = accountKey(credential.id, e164);
    const disposition =
      this.#vendor.dispositions.get(e164) ?? (this.#holds(credential.id, e164) ? 'verified' : 'pending');
    if (disposition === 'unsupported') return { status: 'unsupported' };
    if (disposition === 'verified' || this.#vendor.verified.has(key)) return { status: 'verified' };
    const code = String(100000 + ++this.#vendor.counts.codes);
    this.#vendor.verifications.set(key, { e164, code, entered: null });
    return { status: 'pending', code: this.#style.callerId === 'shown-code' ? code : null };
  }

  /**
   * Completes the account's pending verification: with the code the owner entered on the carrier's
   * call (`twilio`; `code` is ignored), or with `code` (`telnyx`). No code yet: `pending`; the wrong
   * one: `failed`, which ends the verification; no verification in progress: `failed`.
   */
  async confirmCallerId(e164: E164, code: string | null): Promise<'verified' | 'pending' | 'failed'> {
    const credential = await this.#request('confirmCallerId');
    const key = accountKey(credential.id, e164);
    if (this.#vendor.verified.has(key) || this.#vendor.dispositions.get(e164) === 'verified') return 'verified';
    const pending = this.#vendor.verifications.get(key);
    if (pending === undefined) return 'failed';
    const given = this.#style.callerId === 'shown-code' ? pending.entered : code;
    if (given === null) return 'pending';
    this.#vendor.verifications.delete(key);
    if (given !== pending.code) return 'failed';
    this.#vendor.verified.add(key);
    return 'verified';
  }

  /**
   * Registers a number the bound credential's account holds for outbound caller ID, with the caller
   * name (11.3; 12 "Outbound spam labelling"): `registered` at once, or `pending` while the vendor
   * holds the number for review (holdRegistration), until approveRegistration. Asking again answers
   * the state, with the name given. A number the account doesn't hold: `not_found`; a blank caller
   * name or a number that isn't E.164: `invalid_request`. Set up with `outboundRegistration: false`,
   * it answers `unsupported` and asks the vendor nothing.
   */
  async registerOutboundNumber(e164: E164, callerName: string): Promise<'registered' | 'pending' | 'unsupported'> {
    if (!this.#vendor.registersOutbound) return 'unsupported';
    const credential = await this.#request('registerOutboundNumber');
    if (!E164Schema.safeParse(e164).success) throw this.#error('invalid_request', `${e164} is not E.164`);
    if (callerName.trim().length === 0) throw this.#error('invalid_request', 'a registration needs a caller name');
    if (!this.#holds(credential.id, e164)) {
      throw this.#error('not_found', `no number ${e164} in the account of ${credential.id}`);
    }
    const status = this.#vendor.underReview.has(e164) ? 'pending' : 'registered';
    this.#vendor.registrations.set(accountKey(credential.id, e164), {
      e164,
      account: credential.id,
      callerName,
      status,
    });
    return status;
  }

  /**
   * Puts the text in the outbox and returns its segments at once (14.4: GSM-7, 160 a segment or 153
   * when split; otherwise UCS-2, 70 or 67). Numbers must be E.164, the body not empty and statusUrl a
   * URL. `from` must be a number the bound credential's account holds (buyNumber): any other sender is
   * refused as `invalid_request`, as real carriers refuse it (Carrier.sendText; QUESTIONS.md Q199).
   */
  async sendText(message: { from: E164; to: E164; body: string; statusUrl?: string }): Promise<{
    id: string;
    segments: number | null;
  }> {
    const credential = await this.#request('sendText');
    for (const number of [message.from, message.to]) {
      if (!E164Schema.safeParse(number).success) throw this.#error('invalid_request', `${number} is not E.164`);
    }
    if (!this.#holds(credential.id, message.from)) {
      throw this.#error(
        'invalid_request',
        `the account of ${credential.id} holds no number ${message.from} to text from`,
      );
    }
    if (message.body.trim().length === 0) throw this.#error('invalid_request', 'a text needs a body');
    if (message.statusUrl !== undefined && !URL.canParse(message.statusUrl)) {
      throw this.#error('invalid_request', `${message.statusUrl} is not a URL`);
    }
    const id = `${this.id}-text-${++this.#vendor.counts.texts}`;
    const segments = textSegments(message.body);
    this.#vendor.texts.push({
      id,
      account: credential.id,
      from: message.from,
      to: message.to,
      body: message.body,
      statusUrl: message.statusUrl ?? null,
      segments,
    });
    return { id, segments };
  }

  /**
   * Dials with AMD, in the bound credential's account, with the next scripted outcome
   * (scriptDialOutcome; default: a human answers). The carrier sends the call's statuses to the
   * status URL as given, query included (QUESTIONS.md Q174). The AMD URL the carrier calls back
   * carries the bridge's SIP address, headers and voicemail in its query. `from` must be a number the
   * account holds or has verified as caller ID (verifyCallerId, setCallerIdStatus): any other is
   * refused as `invalid_request` (Carrier.dialAndBridge; 11.3; QUESTIONS.md Q199).
   */
  async dialAndBridge(input: DialAndBridgeInput): Promise<{ carrierCallId: string }> {
    const credential = await this.#request('dialAndBridge');
    for (const number of [input.to, input.from]) {
      if (!E164Schema.safeParse(number).success) throw this.#error('invalid_request', `${number} is not E.164`);
    }
    if (!this.#mayShow(credential.id, input.from)) {
      throw this.#error(
        'invalid_request',
        `the account of ${credential.id} neither holds nor has verified ${input.from} as caller ID`,
      );
    }
    if (!isSipUri(input.sipUri)) throw this.#error('invalid_request', `${input.sipUri} is not a SIP URI`);
    if (input.amd !== true) throw this.#error('invalid_request', 'Out-B always asks for answering-machine detection');
    for (const url of [input.statusUrl, input.amdUrl, input.voicemailAudioUrl]) {
      if (!URL.canParse(url)) throw this.#error('invalid_request', `${url} is not a URL`);
    }
    const carrierCallId = `${this.id}-call-${++this.#vendor.counts.calls}`;
    this.#vendor.dials.set(carrierCallId, {
      carrierCallId,
      account: credential.id,
      to: input.to,
      from: input.from,
      amd: input.amd,
      statusUrl: input.statusUrl,
      amdUrl: withQuery(input.amdUrl, {
        dr_sip: input.sipUri,
        dr_headers: JSON.stringify(input.headers),
        dr_voicemail: input.voicemailAudioUrl,
      }),
      up: true,
      outcome: this.#vendor.outcomes.shift() ?? { answeredBy: 'human' },
    });
    return { carrierCallId };
  }

  /**
   * Ends the call, an Out-B dial or a probe call. Ending one that is over does nothing; an unknown call,
   * or another account's: `not_found`. A probe call ends `canceled` before it is answered, `completed`
   * after.
   */
  async hangUp(carrierCallId: string): Promise<void> {
    const credential = await this.#request('hangUp');
    const probe = this.#vendor.probes.get(carrierCallId);
    if (probe !== undefined && probe.account === credential.id) {
      if (!OVER.has(probe.status)) probe.status = probe.status === 'answered' ? 'completed' : 'canceled';
      probe.up = false;
      return;
    }
    const code = this.#vendor.codeCalls.get(carrierCallId);
    if (code !== undefined && code.account === credential.id) {
      code.up = false;
      return;
    }
    this.#dialIn(carrierCallId, credential).up = false;
  }

  /**
   * A probe call (13.4) in the bound credential's account, `queued` until settleProbeCall moves it on.
   * An input ProbeCallInputSchema refuses fails as `invalid_request` before any request; so does a
   * `from` the account neither holds nor has verified as caller ID, after it (Q199).
   */
  async placeProbeCall(input: ProbeCallInput): Promise<{ carrierCallId: string }> {
    const parsed = ProbeCallInputSchema.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
      throw this.#error('invalid_request', `a probe call's input: ${issues.join('; ')}`);
    }
    const probe = parsed.data;
    const credential = await this.#request('placeProbeCall');
    if (!this.#mayShow(credential.id, probe.from)) {
      throw this.#error(
        'invalid_request',
        `the account of ${credential.id} neither holds nor has verified ${probe.from} as caller ID`,
      );
    }
    const carrierCallId = `${this.id}-call-${++this.#vendor.counts.calls}`;
    this.#vendor.probes.set(carrierCallId, {
      carrierCallId,
      account: credential.id,
      from: probe.from,
      to: probe.to,
      script: probe.script.map((step) => ({ ...step })),
      ringSeconds: probe.ringSeconds,
      maxDurationSeconds: probe.maxDurationSeconds,
      amd: false,
      up: true,
      status: 'queued',
      durationSeconds: null,
      sipCode: null,
    });
    return { carrierCallId };
  }

  /** The probe call as the carrier reports it now; an unknown call, or another account's: `not_found`. */
  async probeCallStatus(carrierCallId: string): Promise<ProbeCallStatus> {
    const credential = await this.#request('probeCallStatus');
    const probe = this.#vendor.probes.get(carrierCallId);
    if (probe === undefined || probe.account !== credential.id) {
      throw this.#error('not_found', `no probe call ${carrierCallId} in the account of ${credential.id}`);
    }
    return { status: probe.status, durationSeconds: probe.durationSeconds, sipCode: probe.sipCode };
  }

  /** A code call (Q280) in the bound credential's account, up until hangUp or a status that is over. */
  async placeCodeCall(input: CodeCallInput): Promise<{ carrierCallId: string }> {
    const parsed = CodeCallInputSchema.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
      throw this.#error('invalid_request', `a code call's input: ${issues.join('; ')}`);
    }
    const credential = await this.#request('placeCodeCall');
    if (!this.#mayShow(credential.id, parsed.data.from)) {
      throw this.#error(
        'invalid_request',
        `the account of ${credential.id} neither holds nor has verified ${parsed.data.from} as caller ID`,
      );
    }
    const carrierCallId = `${this.id}-call-${++this.#vendor.counts.calls}`;
    this.#vendor.codeCalls.set(carrierCallId, {
      ...parsed.data,
      carrierCallId,
      ringSeconds: CODE_CALLS.RING_SECONDS,
      maxDurationSeconds: CODE_CALLS.MAX_DURATION_SECONDS,
      account: credential.id,
      up: true,
    });
    return { carrierCallId };
  }

  /** The reply as JSON (FakeCarrierCodeReplySchema), whichever carrier it imitates. */
  codeCallReply(reply: CodeCallReply): WebhookResponse {
    return jsonResponse({ lines: reply.lines, key_url: reply.keyUrl });
  }

  /**
   * Checks the fake signature over URL and body with the secret of the credential the route token
   * names (10.1); a credential with no webhook secret verifies nothing. `telnyx` reads the signed
   * time from the body and refuses a webhook sent more than INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before
   * or after the fake's clock (12); `twilio` signs none, so its hooks' `signedAt` is null.
   */
  async verifyWebhook(req: RawRequest, routeToken: string): Promise<VerifiedHook | null> {
    const credential = await this.#credentials.byRouteToken(this.vendor, routeToken);
    if (credential === null || credential.vendor !== this.vendor) return null;
    const secret = telephonyFakeWebhookSecret(credential);
    if (secret === null || secret.length === 0 || !(await verifyTelephonyFakeRequest(secret, req))) return null;
    const read = this.#readBody(req.body);
    if (read === null) return null;
    const now = this.#now();
    if (
      read.signedAt !== null &&
      Math.abs(now.getTime() - read.signedAt.getTime()) > INBOUND_WEBHOOKS.REPLAY_WINDOW_MS
    ) {
      return null;
    }
    const { kind, query } = telephonyFakeHookParts(req.url, routeToken);
    return {
      adapter: this.id,
      kind,
      credential,
      eventId: read.eventId,
      payload: read.payload,
      query,
      receivedAt: now,
      signedAt: read.signedAt,
    };
  }

  /**
   * Reads `sms` (a text received, or a text's status when it carries MessageStatus), `call-status`,
   * `code-key` and `amd`; anything else has no event. On `amd`, `twilio` replies with what to do; `telnyx` sends the
   * command with the webhook's credential and replies an empty 200. A human is bridged; a machine or
   * an unknown result gets the voicemail.
   */
  async handleWebhook(hook: VerifiedHook): Promise<CarrierWebhook> {
    const fields = hook.adapter === this.id ? this.#fields(hook.payload) : null;
    if (fields === null) return { event: null, response: emptyResponse() };
    switch (hook.kind) {
      case 'sms':
        return { event: textEvent(fields), response: emptyResponse() };
      case 'call-status':
        return { event: callStatusEvent(fields), response: emptyResponse() };
      case 'code-key': {
        const { CallSid: carrierCallId, Digits: key } = fields;
        if (carrierCallId === undefined || key === undefined) return { event: null, response: emptyResponse() };
        return { event: { type: 'code.key', carrierCallId, key }, response: emptyResponse() };
      }
      case 'amd':
        return this.#amd(hook, fields);
      default:
        return { event: null, response: emptyResponse() };
    }
  }

  /** One request with the credential given (7.5 "Validation"). */
  async check(credential: Credential): Promise<void> {
    await this.#request('check', credential);
  }

  // Test controls: credentials, requests and the clock ------------------------------------------------

  /** Test control: this carrier bound as the adapter lookup binds it (Q4), over the same vendor side. */
  bound(binding?: CredentialBinding): FakeCarrier {
    const sibling = new FakeCarrier({
      carrier: this.id,
      credentials: this.#credentials,
      bind: binding,
      numbers: [],
      now: this.#now,
    });
    sibling.#vendor = this.#vendor;
    return sibling;
  }

  /** Test control: the vendor refuses this credential, at this version, from now on (`auth`). */
  refuseCredential(credential: Credential): void {
    this.#vendor.refused.add(`${credential.id}#${credential.version}`);
  }

  /** Test control: every request made to the vendor, by any bound instance, oldest first (7.5). */
  requests(): CarrierVendorRequest[] {
    return this.#vendor.requests.map((request) => ({ method: request.method, credential: { ...request.credential } }));
  }

  /**
   * Test control: makes the next request of this method fail with this kind (7.3), whichever bound
   * instance makes it. Failures queue. Returns false, and queues nothing, for handleWebhook on
   * `twilio`, which makes no request.
   */
  failNext(point: CarrierFailurePoint, kind: VendorFailureKind, detail?: string): boolean {
    if (point === 'handleWebhook' && this.#style.amd === 'reply') return false;
    const queue = this.#vendor.failures.get(point) ?? [];
    queue.push({ kind, detail: detail ?? `injected ${kind} failure in ${point}` });
    this.#vendor.failures.set(point, queue);
    return true;
  }

  /** Test control: the fake's clock now, which webhooks are sent at and checked against (12). */
  now(): Date {
    return this.#now();
  }

  /** Test control: whether the carrier signs the time it sends a webhook: `telnyx` does, `twilio` doesn't (12). */
  signsWebhookTime(): boolean {
    return this.#style.signsTime;
  }

  // Test controls: the vendor side -----------------------------------------------------------------------

  /** Test control: puts numbers up for sale, after those already offered. A number already offered or held is skipped. */
  seedNumbers(numbers: readonly CarrierSeedNumber[]): void {
    for (const offer of numbers) {
      if (!E164Schema.safeParse(offer.e164).success) throw new Error(`FakeCarrier: ${offer.e164} is not E.164`);
      const known =
        this.#vendor.available.some((available) => available.e164 === offer.e164) ||
        [...this.#vendor.held.values()].some((held) => held.e164 === offer.e164);
      if (!known) this.#vendor.available.push({ e164: offer.e164, country: offer.country });
    }
  }

  /**
   * Test control: the account of the credential this instance is bound to holds the number from now
   * on, as after buyNumber but with no vendor request and on no trunk (`carrierTrunkId` is empty), so
   * the account can text from it and show it as caller ID (sendText, dialAndBridge; QUESTIONS.md Q199).
   * `smsUrl` is where its incoming texts go; default: none, an empty string. A number on sale is
   * taken off sale. Returns the number's ID; a number the account holds already keeps its ID.
   */
  async holdNumber(e164: E164, smsUrl = ''): Promise<string> {
    if (!E164Schema.safeParse(e164).success) throw new Error(`FakeCarrier: ${e164} is not E.164`);
    const credential = await this.#bound();
    const already = [...this.#vendor.held.values()].find(
      (held) => held.account === credential.id && held.e164 === e164,
    );
    if (already !== undefined) return already.numberId;
    this.#vendor.available = this.#vendor.available.filter((offer) => offer.e164 !== e164);
    const numberId = `${this.id}-number-${++this.#vendor.counts.numbers}`;
    this.#vendor.held.set(numberId, { numberId, account: credential.id, e164, carrierTrunkId: '', smsUrl });
    return numberId;
  }

  /** Test control: what verifyCallerId answers for the number in any account (11.3). */
  setCallerIdStatus(e164: E164, status: CallerIdStatus): void {
    this.#vendor.dispositions.set(e164, status);
  }

  /** Test control: the owner enters this code on the carrier's verification call for the number (11.3, `twilio`). */
  ownerEntersCode(e164: E164, code: string): void {
    for (const verification of this.#vendor.verifications.values()) {
      if (verification.e164 === e164) verification.entered = code;
    }
  }

  /** Test control: the code the carrier last sent the owner for the number (11.3, `telnyx`), or null. */
  sentCode(e164: E164): string | null {
    if (this.#style.callerId !== 'sent-code') return null;
    let code: string | null = null;
    for (const verification of this.#vendor.verifications.values()) {
      if (verification.e164 === e164) code = verification.code;
    }
    return code;
  }

  /** Test control: the vendor holds the number's registrations for review, `pending`, until approveRegistration (11.3). */
  holdRegistration(e164: E164): void {
    this.#vendor.underReview.add(e164);
  }

  /** Test control: the vendor approves the number's registration, in any account: a pending one is registered (11.3). */
  approveRegistration(e164: E164): void {
    this.#vendor.underReview.delete(e164);
    for (const registration of this.#vendor.registrations.values()) {
      if (registration.e164 === e164) registration.status = 'registered';
    }
  }

  /** Test control: queues what happens on the next dials, in order. Unscripted dials are answered by a human. */
  scriptDialOutcome(...outcomes: FakeCarrierDialOutcome[]): void {
    this.#vendor.outcomes.push(...outcomes.map((outcome) => ({ ...outcome })));
  }

  // Test controls: webhooks ----------------------------------------------------------------------------

  /**
   * Test control: signs a webhook to the route's path, through the credential the route token names;
   * one with no webhook secret signs with an empty key, as a forger could (verifyWebhook refuses it).
   * Throws when no credential has the token.
   */
  async signedHook(input: FakeCarrierHookInput): Promise<RawRequest> {
    const credential = await this.#credentials.byRouteToken(this.vendor, input.routeToken);
    if (credential === null) {
      throw new Error(`FakeCarrier: no ${this.vendor} credential has route token ${input.routeToken}`);
    }
    const url = telephonyFakeHookUrl(this.vendor, input.routeToken, input.kind);
    const fields = input.fields ?? this.#plausibleFields(input.kind);
    return this.#signed(url, signingSecret(credential), input.kind, fields, {
      eventId: input.eventId,
      sentAt: input.sentAt,
    });
  }

  /** Test control: a text to a number the carrier holds, to its SMS URL, signed by the account that holds it. */
  async signedIncomingText(input: { to: E164; from: string; body: string }): Promise<RawRequest> {
    const number = [...this.#vendor.held.values()].find((held) => held.e164 === input.to);
    if (number === undefined) throw new Error(`FakeCarrier: no number ${input.to} is held`);
    const fields = {
      MessageSid: `${this.id}-inbound-text-${++this.#vendor.counts.inbound}`,
      From: input.from,
      To: input.to,
      Body: input.body,
    };
    return this.#signed(number.smsUrl, await this.#accountSecret(number.account), 'sms', fields);
  }

  /** Test control: a status of a text sent, to its statusUrl, with its segments, signed by the account that sent it. */
  async signedTextStatus(input: { messageId: string; status: TextStatus; segments?: number }): Promise<RawRequest> {
    const text = this.#vendor.texts.find((candidate) => candidate.id === input.messageId);
    if (text === undefined) throw new Error(`FakeCarrier: no text ${input.messageId}`);
    if (text.statusUrl === null) throw new Error(`FakeCarrier: text ${input.messageId} has no status URL`);
    const fields = {
      MessageSid: text.id,
      MessageStatus: input.status,
      NumSegments: String(input.segments ?? text.segments),
    };
    return this.#signed(text.statusUrl, await this.#accountSecret(text.account), 'sms', fields);
  }

  /**
   * Test control: a status of a call dialled, to its status URL, signed by the account that dialled
   * it. A status that says the call is over ends it at the carrier.
   */
  async signedCallStatus(input: CarrierCallStatusInput): Promise<RawRequest> {
    const dial = this.#vendor.codeCalls.get(input.carrierCallId) ?? this.#dial(input.carrierCallId);
    const fields: Record<string, string> = { CallSid: dial.carrierCallId, CallStatus: WIRE_CALL_STATUS[input.status] };
    if (input.durationSeconds !== undefined) fields.CallDuration = String(input.durationSeconds);
    if (input.sipCode !== undefined) fields.SipResponseCode = String(input.sipCode);
    if (OVER.has(input.status)) dial.up = false;
    return this.#signed(dial.statusUrl, await this.#accountSecret(dial.account), 'call-status', fields);
  }

  /** Test control: the AMD result of a call dialled, to its AMD URL as given, signed by the account that dialled it. */
  async signedAmd(input: { carrierCallId: string; result: AmdResult }): Promise<RawRequest> {
    const dial = this.#dial(input.carrierCallId);
    const fields = { CallSid: dial.carrierCallId, AnsweredBy: WIRE_AMD_RESULT[input.result] };
    return this.#signed(dial.amdUrl, await this.#accountSecret(dial.account), 'amd', fields);
  }

  /** Test control: the callee of a code call pressed this key (Q280), signed by the account that placed it. */
  async signedCodeKey(input: { carrierCallId: string; key: string }): Promise<RawRequest> {
    const call = this.#vendor.codeCalls.get(input.carrierCallId);
    if (call === undefined) throw new Error(`FakeCarrier: no code call ${input.carrierCallId}`);
    const fields = { CallSid: call.carrierCallId, Digits: input.key };
    return this.#signed(call.keyUrl, await this.#accountSecret(call.account), 'code-key', fields);
  }

  /** Test control: what the call does with the edge's answer to its `code-key` webhook (Q280). */
  afterCodeKey(response: WebhookResponse): CodeCallReply {
    const reply = response.body === null ? null : parseJsonText(response.body, FakeCarrierCodeReplySchema);
    if (reply === null) throw new Error('FakeCarrier: the answer is not a code call reply');
    return { lines: reply.lines, keyUrl: reply.key_url };
  }

  /** Test control: every code call, in any account, oldest first (Q280). */
  codeCalls(): CarrierCodeCallRecord[] {
    return [...this.#vendor.codeCalls.values()].map(({ account: _account, up: _up, ...record }) => record);
  }

  /** Test control: the webhook that reports the dial's scripted outcome (9.2): `amd`, or `call-status` when nobody answered. */
  async signedDialOutcome(carrierCallId: string): Promise<RawRequest> {
    const { outcome } = this.#dial(carrierCallId);
    if ('answeredBy' in outcome) return this.signedAmd({ carrierCallId, result: outcome.answeredBy });
    return this.signedCallStatus({ carrierCallId, status: outcome.status });
  }

  // Test controls: reading what happened ---------------------------------------------------------------

  /**
   * Test control: what the carrier did after the call's AMD webhook (9.2): from the reply passed
   * (`twilio`), or from the command handleWebhook sent (`telnyx`).
   */
  afterAmd(carrierCallId: string, response: WebhookResponse): CarrierAmdAction {
    if (this.#style.amd === 'command')
      return copyAction(this.#vendor.amdActions.get(carrierCallId) ?? { action: 'none' });
    const reply = response.body === null ? null : parseJsonText(response.body, FakeCarrierAmdReplySchema);
    switch (reply?.action) {
      case 'bridge':
        return { action: 'bridge', sipUri: reply.sip_uri, headers: { ...reply.headers } };
      case 'play':
        return { action: 'voicemail', audioUrl: reply.url };
      default:
        return { action: 'none' };
    }
  }

  /** Test control: the trunk with this carrier ID, in any account, or null. */
  trunk(carrierTrunkId: string): FakeCarrierTrunk | null {
    const record = [...this.#vendor.trunks.values()].find((candidate) => candidate.carrierTrunkId === carrierTrunkId);
    return record === undefined ? null : this.#trunkState(record);
  }

  /** Test control: every trunk, in the order they were created. */
  get trunks(): FakeCarrierTrunk[] {
    return [...this.#vendor.trunks.values()].map((record) => this.#trunkState(record));
  }

  /** Test control: the number with this ID while the carrier holds it, or null. */
  number(numberId: string): FakeCarrierNumber | null {
    const held = this.#vendor.held.get(numberId);
    return held === undefined ? null : { ...held };
  }

  /** Test control: the numbers held for us, oldest first. */
  get numbers(): FakeCarrierNumber[] {
    return [...this.#vendor.held.values()].map((held) => ({ ...held }));
  }

  /** Test control: the numbers still for sale, in the order they were offered. */
  get available(): CarrierSeedNumber[] {
    return this.#vendor.available.map((offer) => ({ ...offer }));
  }

  /** Test control: the number's outbound registration, in any account, or null (11.3). */
  registration(e164: E164): FakeCarrierRegistration | null {
    const found = [...this.#vendor.registrations.values()].find((registration) => registration.e164 === e164);
    return found === undefined ? null : { ...found };
  }

  /** Test control: every outbound registration, oldest first (11.3). */
  get registrations(): FakeCarrierRegistration[] {
    return [...this.#vendor.registrations.values()].map((registration) => ({ ...registration }));
  }

  /** Test control: every text sent, oldest first. */
  outbox(): FakeCarrierText[] {
    return this.#vendor.texts.map((text) => ({ ...text }));
  }

  /** Test control: every Out-B dial, oldest first. */
  dials(): FakeCarrierDial[] {
    return [...this.#vendor.dials.values()].map((dial) => ({ ...dial, outcome: { ...dial.outcome } }));
  }

  /** Test control: whether a call the carrier dialled, an Out-B dial or a probe call, is up. */
  callIsUp(carrierCallId: string): boolean {
    return (
      this.#vendor.dials.get(carrierCallId)?.up ??
      this.#vendor.probes.get(carrierCallId)?.up ??
      this.#vendor.codeCalls.get(carrierCallId)?.up ??
      false
    );
  }

  /** Test control: every probe call, in any account, oldest first (13.4). */
  probeCalls(): FakeCarrierProbeCall[] {
    return [...this.#vendor.probes.values()].map((probe) => ({
      ...probe,
      script: probe.script.map((step) => ({ ...step })),
    }));
  }

  /** Test control: the probe call reaches this status at the carrier; a status that is over ends it (13.4). */
  settleProbeCall(input: CarrierCallStatusInput): void {
    const probe = this.#vendor.probes.get(input.carrierCallId);
    if (probe === undefined) throw new Error(`FakeCarrier: no probe call ${input.carrierCallId}`);
    probe.status = input.status;
    probe.durationSeconds = input.durationSeconds ?? null;
    probe.sipCode = input.sipCode ?? null;
    probe.up = !OVER.has(input.status);
  }

  // Internals ------------------------------------------------------------------------------------------

  async #amd(hook: VerifiedHook, fields: Readonly<Record<string, string>>): Promise<CarrierWebhook> {
    const carrierCallId = fields.CallSid;
    if (carrierCallId === undefined || carrierCallId.length === 0) return { event: null, response: emptyResponse() };
    const result = amdResultFromWire(fields.AnsweredBy ?? '');
    const event: CarrierEvent = { type: 'amd', carrierCallId, result };
    const action = amdAction(result, hook.query);
    if (this.#style.amd === 'reply') return { event, response: jsonResponse(amdReply(action)) };
    const credential = await this.#request('handleWebhook', hook.credential);
    this.#dialIn(carrierCallId, credential);
    this.#vendor.amdActions.set(carrierCallId, action);
    return { event, response: emptyResponse() };
  }

  #ref(record: TrunkRecord): TrunkRef {
    return {
      carrier: this.id,
      carrierTrunkId: record.carrierTrunkId,
      terminationUri:
        record.termination === null ? null : `sips:${record.carrierTrunkId}.pstn.${this.id}.example.test:5061`,
      credentialId: record.account,
    };
  }

  #trunkState(record: TrunkRecord): FakeCarrierTrunk {
    return {
      carrierTrunkId: record.carrierTrunkId,
      account: record.account,
      name: record.name,
      // Lower priorities first; a stable sort keeps the spec's order among equals.
      origination: [...record.origination].sort((a, b) => a.priority - b.priority).map((address) => ({ ...address })),
      termination: record.termination === null ? null : { ...record.termination, geo: [...record.termination.geo] },
      terminationUri: this.#ref(record).terminationUri,
      disasterRecoveryUrl: record.disasterRecoveryUrl,
    };
  }

  #holds(account: Credential['id'], e164: E164): boolean {
    return [...this.#vendor.held.values()].some((held) => held.account === account && held.e164 === e164);
  }

  /** Whether the account may show the number as caller ID: it holds it, or has verified it (11.3). */
  #mayShow(account: Credential['id'], e164: E164): boolean {
    return (
      this.#holds(account, e164) ||
      this.#vendor.verified.has(accountKey(account, e164)) ||
      this.#vendor.dispositions.get(e164) === 'verified'
    );
  }

  #dial(carrierCallId: string): FakeCarrierDial {
    const dial = this.#vendor.dials.get(carrierCallId);
    if (dial === undefined) throw new Error(`FakeCarrier: no dial ${carrierCallId}`);
    return dial;
  }

  /** The dial, when it is in the credential's account; `not_found` otherwise, as the vendor answers 404. */
  #dialIn(carrierCallId: string, credential: Credential): FakeCarrierDial {
    const dial = this.#vendor.dials.get(carrierCallId);
    if (dial === undefined || dial.account !== credential.id) {
      throw this.#error('not_found', `no call ${carrierCallId} in the account of ${credential.id}`);
    }
    return dial;
  }

  /** The current secret of the account's credential, which the carrier signs that account's webhooks with (signingSecret). */
  async #accountSecret(account: Credential['id']): Promise<string> {
    const credential = await this.#credentials.byId(account);
    if (credential === null) throw new Error(`FakeCarrier: no credential ${account}`);
    return signingSecret(credential);
  }

  async #signed(
    url: string,
    secret: string,
    kind: string,
    fields: Readonly<Record<string, string>>,
    options: { eventId?: string | undefined; sentAt?: Date | undefined } = {},
  ): Promise<RawRequest> {
    const id = options.eventId ?? `${this.id}-event-${++this.#vendor.counts.hooks}`;
    if (this.#style.body === 'form') {
      const form = new URLSearchParams({ EventSid: id, ...fields });
      return signedTelephonyFakeRequest({
        url,
        contentType: 'application/x-www-form-urlencoded',
        body: encoder.encode(form.toString()),
        secret,
      });
    }
    const sentAt = (options.sentAt ?? this.#now()).toISOString();
    const body: FakeCarrierJsonHookBody = {
      data: { id, event_type: eventType(kind, fields), occurred_at: sentAt, payload: { ...fields } },
      meta: { sent_at: sentAt },
    };
    return signedTelephonyFakeRequest({
      url,
      contentType: 'application/json',
      body: encoder.encode(JSON.stringify(body)),
      secret,
    });
  }

  #plausibleFields(kind: string): Record<string, string> {
    const n = ++this.#vendor.counts.hooks;
    switch (kind) {
      case 'sms':
        return { MessageSid: `${this.id}-hook-text-${n}`, From: '+15145550142', To: '+15145550100', Body: 'Hello' };
      case 'call-status':
        return { CallSid: `${this.id}-hook-call-${n}`, CallStatus: 'completed', CallDuration: '30' };
      case 'amd':
        return { CallSid: `${this.id}-hook-call-${n}`, AnsweredBy: 'human' };
      default:
        return {};
    }
  }

  /**
   * The event ID, payload and signed time of a webhook body: a form with EventSid and no time, or
   * FakeCarrierJsonHookBodySchema with the time it was sent.
   */
  #readBody(body: Uint8Array): { eventId: string; payload: unknown; signedAt: Date | null } | null {
    let text: string;
    try {
      text = decoder.decode(body);
    } catch {
      return null;
    }
    if (this.#style.body === 'form') {
      const fields = Object.fromEntries(new URLSearchParams(text));
      const eventId = fields.EventSid;
      return eventId === undefined || eventId.length === 0 ? null : { eventId, payload: fields, signedAt: null };
    }
    const parsed = parseJsonText(text, FakeCarrierJsonHookBodySchema);
    return parsed === null
      ? null
      : { eventId: parsed.data.id, payload: parsed, signedAt: new Date(parsed.meta.sent_at) };
  }

  #fields(payload: unknown): Readonly<Record<string, string>> | null {
    if (this.#style.body === 'form') {
      const fields = z.record(z.string(), z.string()).safeParse(payload);
      return fields.success ? fields.data : null;
    }
    const body = FakeCarrierJsonHookBodySchema.safeParse(payload);
    return body.success ? body.data.data.payload : null;
  }

  /** The credential this instance's requests use now (CredentialBinding). */
  async #bound(): Promise<Credential> {
    const binding = this.#binding;
    if (binding === undefined) {
      const fallback = await this.#credentials.byId(`env:${this.vendor}`);
      if (fallback === null) throw new Error(`FakeCarrier: no default ${this.vendor} credential`);
      return fallback;
    }
    if ('orgId' in binding) return this.#credentials.credentialFor(binding.orgId, this.vendor);
    return binding.credential;
  }

  /** One vendor request: logged with its credential, then an injected failure, then a refused credential. */
  async #request(point: CarrierFailurePoint, given?: Credential): Promise<Credential> {
    const credential = given ?? (await this.#bound());
    if (credential.vendor !== this.vendor) {
      throw this.#error('invalid_request', `${this.id} can't use a ${credential.vendor} credential`);
    }
    this.#vendor.requests.push({ method: point, credential: credentialRef(credential) });
    const failure = this.#vendor.failures.get(point)?.shift();
    if (failure !== undefined) throw this.#error(failure.kind, failure.detail);
    if (this.#vendor.refused.has(`${credential.id}#${credential.version}`)) {
      throw this.#error('auth', `the vendor refused ${credential.id} at version ${credential.version}`);
    }
    return credential;
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: this.id, message });
  }
}

function newVendorSide(registersOutbound: boolean): VendorSide {
  return {
    available: [],
    trunks: new Map(),
    held: new Map(),
    texts: [],
    dials: new Map(),
    outcomes: [],
    probes: new Map(),
    codeCalls: new Map(),
    dispositions: new Map(),
    verifications: new Map(),
    verified: new Set(),
    registersOutbound,
    registrations: new Map(),
    underReview: new Set(),
    amdActions: new Map(),
    failures: new Map(),
    refused: new Set(),
    requests: [],
    counts: { trunks: 0, numbers: 0, texts: 0, inbound: 0, calls: 0, hooks: 0, codes: 0 },
  };
}

function accountKey(account: Credential['id'], name: string): string {
  return `${account}\n${name}`;
}

/**
 * The secret the carrier signs a credential's webhooks with (telephonyFakeWebhookSecret): its webhook
 * secret, or Twilio's auth token. An empty key for a credential with none, as a forger could sign:
 * verifyWebhook never checks with one (7.5 "Webhooks"; Q2).
 */
function signingSecret(credential: Credential): string {
  return telephonyFakeWebhookSecret(credential) ?? '';
}

function textEvent(fields: Readonly<Record<string, string>>): CarrierEvent | null {
  const messageId = fields.MessageSid;
  if (messageId === undefined || messageId.length === 0) return null;
  const status = fields.MessageStatus;
  if (status !== undefined) {
    const known = TEXT_STATUSES.find((candidate) => candidate === status);
    if (known === undefined) return null;
    return { type: 'sms.status', messageId, status: known, segments: wholeNumber(fields.NumSegments) };
  }
  const { From: from, To: to, Body: body } = fields;
  if (from === undefined || body === undefined || to === undefined || !E164Schema.safeParse(to).success) return null;
  return { type: 'sms.received', messageId, from, to, body };
}

function callStatusEvent(fields: Readonly<Record<string, string>>): CarrierEvent | null {
  const carrierCallId = fields.CallSid;
  if (carrierCallId === undefined || carrierCallId.length === 0) return null;
  const entry = Object.entries(WIRE_CALL_STATUS).find(([, wire]) => wire === fields.CallStatus);
  const status = CALL_STATUSES.find((candidate) => candidate === entry?.[0]);
  if (status === undefined) return null;
  return {
    type: 'call.status',
    carrierCallId,
    status,
    durationSeconds: wholeNumber(fields.CallDuration),
    sipCode: wholeNumber(fields.SipResponseCode),
  };
}

function amdResultFromWire(answeredBy: string): AmdResult {
  if (answeredBy === 'human') return 'human';
  if (answeredBy.startsWith('machine') || answeredBy === 'fax') return 'machine';
  return 'unknown';
}

/** A human is bridged to the engine; a machine, or a result AMD couldn't give, gets the voicemail (9.2). */
function amdAction(result: AmdResult, query: Readonly<Record<string, string>>): CarrierAmdAction {
  if (result === 'human') {
    const sipUri = query.dr_sip;
    const headers = parseJsonText(query.dr_headers ?? '', z.record(z.string(), z.string()));
    return sipUri === undefined || headers === null ? { action: 'none' } : { action: 'bridge', sipUri, headers };
  }
  const audioUrl = query.dr_voicemail;
  return audioUrl === undefined ? { action: 'none' } : { action: 'voicemail', audioUrl };
}

function amdReply(action: CarrierAmdAction): FakeCarrierAmdReply {
  switch (action.action) {
    case 'bridge':
      return { action: 'bridge', sip_uri: action.sipUri, headers: { ...action.headers } };
    case 'voicemail':
      return { action: 'play', url: action.audioUrl };
    case 'none':
      return { action: 'hangup' };
  }
}

function copyAction(action: CarrierAmdAction): CarrierAmdAction {
  return action.action === 'bridge' ? { ...action, headers: { ...action.headers } } : { ...action };
}

function eventType(kind: string, fields: Readonly<Record<string, string>>): string {
  switch (kind) {
    case 'sms':
      return fields.MessageStatus === undefined ? 'message.received' : 'message.finalized';
    case 'call-status':
      return 'call.status';
    case 'amd':
      return 'call.machine.detection.ended';
    default:
      return 'webhook.test';
  }
}

// GSM 03.38's default alphabet and its extension table, whose characters take two septets.
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXTENDED = '^{}\\[~]|€';

/** The segments a text takes (14.4): GSM-7 when every character has one, 160 septets or 153 a part; else UCS-2, 70 or 67. */
function textSegments(body: string): number {
  let septets = 0;
  for (const char of body) {
    if (GSM_BASIC.includes(char)) septets += 1;
    else if (GSM_EXTENDED.includes(char)) septets += 2;
    else return body.length <= 70 ? 1 : Math.ceil(body.length / 67);
  }
  return septets <= 160 ? 1 : Math.ceil(septets / 153);
}

function wholeNumber(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  return Number.parseInt(value, 10);
}

function withQuery(url: string, params: Readonly<Record<string, string>>): string {
  const parsed = new URL(url);
  for (const [name, value] of Object.entries(params)) parsed.searchParams.set(name, value);
  return parsed.toString();
}

function emptyResponse(): WebhookResponse {
  return { status: 200, headers: {}, body: null };
}

function jsonResponse(body: unknown): WebhookResponse {
  return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function isSipUri(uri: string): boolean {
  return /^sips?:\S+$/.test(uri);
}

function parseJsonText<T>(text: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
