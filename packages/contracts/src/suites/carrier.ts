// The Carrier contract suite (10.6). The carrier adapters run it against their own HTTP-level vendor
// fakes (W1-TW for Twilio, W3-TX for Telnyx); FakeCarrier runs it against itself in
// test/carrier.test.ts. Each test states one rule of the interface, with its design section.
//
// The suite uses only the interface and a driver. The driver is the carrier's vendor side and the
// credentials around it: it does what the interface can't express (offer numbers, send a webhook the
// way the carrier does, at a given time, set a caller ID's status, fail the next request, save a new
// key, refuse a key) and reads back what the carrier holds, sent and did, and which credential each
// request used. `options.create()` returns a fresh SuiteInstance for every test (instance.ts): the
// carrier as the adapter lookup returns it with no binding, so on the operator's default credential
// (Q4), and the driver of its vendor side. An implementation lists the features it can't support in
// `options.skip` (CarrierFeature); their tests are reported as skipped.
//
//   carrierContract('telnyx', {
//     create: () => {
//       const vendor = new TelnyxVendorFake();
//       const carrier = createTelnyxCarrier({ fetch: vendor.fetch, credentials: vendor.resolver, now: vendor.now });
//       return { subject: carrier, driver: vendor.driverFor(carrier) };
//     },
//     skip: ['outbound-registration'], // no equivalent yet: registerOutboundNumber answers unsupported
//     // and 'probe-calls' for a carrier without placeProbeCall and probeCallStatus (13.4)
//   });

import { describe, expect } from '@devresponse/voice-testing';
import type { CallId, CallTaskId, E164, OrgId } from '../common.ts';
import { E164Schema } from '../common.ts';
import { INBOUND_WEBHOOKS } from '../constants.ts';
import type {
  Carrier,
  CarrierCallStatus,
  CarrierEvent,
  CarrierWebhook,
  CodeCallInput,
  CodeCallReply,
  DialAndBridgeInput,
  ProbeCallInput,
  ProbeCallStatus,
  ProbeStep,
  TrunkSpec,
} from '../vendors/carrier.ts';
import { CODE_CALLS, PROBE_CALLS } from '../vendors/carrier.ts';
import type { Credential, CredentialRef } from '../vendors/credentials.ts';
import { CREDENTIAL_VENDORS, credentialRef, Secret } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';
import { VENDOR_FAILURE_KINDS, VendorError } from '../vendors/errors.ts';
import type { RawRequest, VerifiedHook, WebhookResponse } from '../vendors/http.ts';
import type { CreateInstance, SkipOption, SuiteInstance } from './instance.ts';
import { driverMethod, testOrSkip } from './instance.ts';
import type { TelephonyContractCredentials } from './voice-engine.ts';

// The driver ---------------------------------------------------------------------------------------

type Awaitable<T> = T | Promise<T>;

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs something an
 * implementation may be unable to give; one that can't lists the feature in `skip`, and the feature's
 * tests are reported as skipped.
 * - `failures`: the driver's `failNext`, to make the vendor's next request fail (7.3).
 * - `clock`: the driver's `now`, the time the carrier checks webhooks against, standing still during
 *   the test, for the replay window's exact edges (12). Without it, the suite checks the window with a
 *   margin of a minute.
 * - `outbound-registration`: the carrier's optional `registerOutboundNumber` (11.3, 12), with the
 *   driver's `registration`, `holdRegistration` and `approveRegistration`. A carrier with no
 *   equivalent yet, which answers `unsupported` (QUESTIONS.md Q12), lists it.
 * - `probe-calls`: the carrier's optional `placeProbeCall` and `probeCallStatus` (13.4 synthetic probe
 *   calls; QUESTIONS.md Q270), with the driver's `probeCalls` and `settleProbeCall`. A carrier without
 *   them lists it.
 * - `code-calls`: the carrier's optional `placeCodeCall` and `codeCallReply` (QUESTIONS.md Q280), with
 *   the driver's `codeCalls`, `signedCodeKey` and `afterCodeKey`. A carrier without them lists it.
 */
export type CarrierFeature = 'failures' | 'clock' | 'outbound-registration' | 'probe-calls' | 'code-calls';

/** A number the carrier's vendor side offers for sale (10.6 searchNumbers). */
export interface CarrierSeedNumber {
  e164: E164;
  /** NANP numbers don't tell Canada from the United States, so the offer says which. */
  country: 'CA' | 'US';
}

/** A trunk as the carrier holds it (8, `trunks`; 7.1, 7.3). */
export interface CarrierTrunkState {
  carrierTrunkId: string;
  name: string;
  /** Engine SIP addresses. A lower `priority` is tried first (TrunkSpec.origination). */
  origination: ReadonlyArray<{ uri: string; priority: number }>;
  /**
   * The termination's credential list as the carrier holds it, the password read back as text (7.3
   * "termination credentials"; 12), or null when the trunk has no termination.
   */
  termination: { credentialRef: string; username: string; password: string; geo: ReadonlyArray<'CA' | 'US'> } | null;
  terminationUri: string | null;
  /** The safety net's URL (9.1, IN-10), or null. */
  disasterRecoveryUrl: string | null;
}

/** A number the carrier holds for us (10.6 buyNumber). */
export interface CarrierNumberState {
  numberId: string;
  e164: E164;
  /** The trunk its calls go to. */
  carrierTrunkId: string;
  /** Where the carrier sends its texts (10.1 `sms`). */
  smsUrl: string;
}

/** A number's outbound caller-ID registration as the vendor holds it (11.3; 12 "Outbound spam labelling"). */
export interface CarrierOutboundRegistration {
  e164: E164;
  /** The branded name (CNAM) shown to callees. */
  callerName: string;
  /** `pending` while the vendor reviews it. */
  status: 'registered' | 'pending';
}

/** A text the carrier sent (10.6 sendText; 14.4). */
export interface CarrierSentText {
  id: string;
  from: E164;
  to: E164;
  body: string;
  /** Where the carrier sends the text's status webhooks, or null when none was given. */
  statusUrl: string | null;
  /** The segments the carrier counts for it (14.4 "Text segments"). */
  segments: number;
}

/** An Out-B dial as the carrier received it (9.2). */
export interface CarrierDialRecord {
  carrierCallId: string;
  to: E164;
  from: E164;
  /** Whether answering-machine detection was asked for. */
  amd: boolean;
  /**
   * Where the carrier sends the call's statuses: DialAndBridgeInput.statusUrl with its query kept, the
   * dialer's `call` included (QUESTIONS.md Q174), and any query the adapter adds.
   */
  statusUrl: string;
  /** Where the carrier sends the AMD result: DialAndBridgeInput.amdUrl, with any query the adapter adds (9.2). */
  amdUrl: string;
}

/** A probe call as the carrier received it (13.4; Carrier.placeProbeCall). */
export interface CarrierProbeCallRecord {
  carrierCallId: string;
  from: E164;
  to: E164;
  /** The script as the carrier will run it, read back as ProbeSteps: lines word for word. */
  script: readonly ProbeStep[];
  /** How long the carrier lets it ring. */
  ringSeconds: number;
  /** When the carrier ends it after it is answered. */
  maxDurationSeconds: number;
  /** Whether answering-machine detection was asked for: never, for a probe. */
  amd: boolean;
}

/** A code call as the carrier received it (Q280; Carrier.placeCodeCall). */
export interface CarrierCodeCallRecord extends CodeCallInput {
  carrierCallId: string;
  /** How long the carrier lets it ring, and when it ends it after it is answered. */
  ringSeconds: number;
  maxDurationSeconds: number;
}

/** What the carrier did with a dialled call after its AMD webhook (9.2). */
export type CarrierAmdAction =
  /** Bridged the call to the engine's SIP address, with these SIP headers. */
  | { action: 'bridge'; sipUri: string; headers: Readonly<Record<string, string>> }
  /** Played this recording; the call never reaches the engine. */
  | { action: 'voicemail'; audioUrl: string }
  /** Nothing yet. */
  | { action: 'none' };

/** A status the carrier reports for a call it dialled, for the driver to send (4.2; 10.1 `call-status`). */
export interface CarrierCallStatusInput {
  carrierCallId: string;
  status: CarrierCallStatus;
  /** Billed seconds, which the carrier sends once the call is over. Absent: none sent. */
  durationSeconds?: number;
  /** The SIP response code. Absent: none sent. */
  sipCode?: number;
}

/**
 * The credentials a carrier driver sets up (7.5): TelephonyContractCredentials, and one with no
 * webhook secret where the carrier's credential type allows one.
 */
export interface CarrierContractCredentials extends TelephonyContractCredentials {
  /**
   * An organization's credential whose webhook secret is null (`webhookSecret`; QUESTIONS.md Q3, Q5),
   * with its own route token, which `byRouteToken` returns. Null exactly where the carrier's credential
   * type has no optional webhook secret: Twilio's `authToken` always signs (7.5). The driver signs its
   * webhooks with an empty key, as a forger could.
   */
  withoutWebhookSecret: Credential | null;
}

/** A webhook for the driver to sign, with plausible content of its kind, to the route's 10.1 path. */
export interface CarrierSignedHookInput {
  /**
   * Names the credential whose secret signs it (10.1). For a credential with no webhook secret, the
   * driver signs with an empty key, as anyone could (CarrierContractCredentials).
   */
  routeToken: string;
  /** The path's `{kind}` segment (10.1). */
  kind: 'sms' | 'call-status' | 'amd';
  /**
   * When the vendor sends it, which the signature covers where the vendor signs a time
   * (`signsWebhookTime`; VerifiedHook.signedAt). Default: now, by the clock the carrier checks
   * webhooks against.
   */
  sentAt?: Date;
}

/**
 * The methods that may make a request to the carrier's vendor: each request is logged with the
 * credential it used (7.5), and the driver can make the next one fail (7.3).
 */
export type CarrierFailurePoint =
  | 'ensureTrunk'
  | 'searchNumbers'
  | 'buyNumber'
  | 'releaseNumber'
  | 'verifyCallerId'
  | 'confirmCallerId'
  | 'registerOutboundNumber'
  | 'sendText'
  | 'dialAndBridge'
  | 'hangUp'
  | 'placeProbeCall'
  | 'probeCallStatus'
  | 'placeCodeCall'
  | 'handleWebhook'
  | 'check';

/** Every failure point (7.3), in the order the suite tests them. */
export const CARRIER_FAILURE_POINTS: readonly CarrierFailurePoint[] = [
  'ensureTrunk',
  'searchNumbers',
  'buyNumber',
  'releaseNumber',
  'verifyCallerId',
  'confirmCallerId',
  'registerOutboundNumber',
  'sendText',
  'dialAndBridge',
  'hangUp',
  'placeProbeCall',
  'probeCallStatus',
  'placeCodeCall',
  'handleWebhook',
  'check',
];

/** One request the carrier made to its vendor, as the vendor side saw it (7.5). */
export interface CarrierVendorRequest {
  /** The Carrier method that made it. */
  method: CarrierFailurePoint;
  /** The credential it was made with, by ID and version. */
  credential: CredentialRef;
}

/**
 * The carrier's vendor side and the credentials around it (7.5, 10.2, 10.6), for what the Carrier
 * interface can't express. An adapter implements it over its HTTP-level vendor fake and its test
 * resolver; FakeCarrier implements all of it but the credential store. Optional methods belong to a
 * CarrierFeature. Commands may return a promise, which the suite awaits; their results are not used
 * unless documented.
 */
export interface CarrierDriver {
  /** The credentials the carrier's resolver holds now, each at its current version (7.5). */
  credentials(): Awaitable<CarrierContractCredentials>;
  /**
   * The subject as the adapter lookup returns it for this binding (Q4, CredentialBinding), over the
   * same vendor side: bound to the organization, to exactly one credential, or to nothing (the default).
   */
  bound(binding?: CredentialBinding): Awaitable<Carrier>;
  /**
   * The organization saves a new key (7.5): its credential's next version, with a new key and the
   * same route token and webhook secret, which `credentialFor` and `byRouteToken` return from now on.
   * The vendor still takes the old key. Returns the new version.
   */
  saveNewKey(): Awaitable<Credential>;
  /** The vendor refuses this credential, at this version, from now on: every request made with it fails as a 401. */
  refuseCredential(credential: Credential): unknown;
  /** Every request the carrier made to its vendor, oldest first, with the credential it used (7.5). */
  requests(): Awaitable<readonly CarrierVendorRequest[]>;
  /**
   * Whether the vendor signs the time it sends a webhook (VerifiedHook.signedAt; 12 "5-minute replay
   * window"). Where it signs none, as Twilio, verifyWebhook gives `signedAt: null`, and event-ID
   * de-duplication alone guards against a replay.
   */
  signsWebhookTime(): Awaitable<boolean>;
  /** A correctly signed webhook of this kind, sent at `sentAt` (CarrierSignedHookInput). */
  signedHook(input: CarrierSignedHookInput): Promise<RawRequest>;
  /**
   * A text someone sent to a number the carrier holds for us, as the carrier sends it: to the SMS URL
   * buyNumber gave, signed by the account that holds the number (10.1 `sms`).
   */
  signedIncomingText(input: { to: E164; from: string; body: string }): Promise<RawRequest>;
  /** A status of a text sendText sent, as the carrier sends it: to the text's statusUrl, with its segment count (14.4). */
  signedTextStatus(input: {
    messageId: string;
    status: Extract<CarrierEvent, { type: 'sms.status' }>['status'];
  }): Promise<RawRequest>;
  /** A status of a call dialAndBridge dialled, as the carrier sends it: to the dial's status URL (10.1 `call-status`). */
  signedCallStatus(input: CarrierCallStatusInput): Promise<RawRequest>;
  /** The AMD result of a call dialAndBridge dialled, as the carrier sends it: to the dial's AMD URL (9.2; 10.1 `amd`). */
  signedAmd(input: {
    carrierCallId: string;
    result: Extract<CarrierEvent, { type: 'amd' }>['result'];
  }): Promise<RawRequest>;
  /**
   * What the carrier did with the call after its AMD webhook: from the reply the edge sent back,
   * passed here, or from the commands handleWebhook sent (CarrierWebhook.response; 9.2).
   */
  afterAmd(carrierCallId: string, response: WebhookResponse): Awaitable<CarrierAmdAction>;
  /** Offers these numbers for sale. */
  seedNumbers(numbers: readonly CarrierSeedNumber[]): unknown;
  /**
   * What the carrier says when asked to verify this caller ID (11.3): already `verified`, `pending`
   * until the owner completes the carrier's verification, or `unsupported`.
   */
  setCallerIdStatus(e164: E164, status: 'verified' | 'pending' | 'unsupported'): unknown;
  /** The owner answers the carrier's verification call and enters this code (11.3: the code verifyCallerId showed). */
  ownerEntersCode(e164: E164, code: string): unknown;
  /** The code the carrier sent the owner for this caller ID, where it sends one rather than showing it; else null (11.3). */
  sentCode(e164: E164): Awaitable<string | null>;
  /**
   * Feature `failures`: makes the next vendor request of this method fail with this kind, as the
   * vendor really answers it (7.3): `quota` in the form the vendor sends it, such as a 402, a 429
   * whose body names the quota as OpenAI's `insufficient_quota` does, or another status whose body
   * says so (QUESTIONS.md Q6, Q80, Q194), so an adapter that reads every 429 as `rate_limited` fails;
   * `rate_limited` as a plain 429. Returns false, and changes nothing, when the method makes no
   * vendor request on this carrier (handleWebhook on a carrier that takes replies rather than
   * commands): the suite then checks that the method indeed makes none.
   */
  failNext?(point: CarrierFailurePoint, kind: VendorFailureKind): Awaitable<boolean>;
  /** Feature `clock`: the time the carrier checks webhooks against now, which stands still during a test. */
  now?(): Awaitable<Date>;
  /** Feature `outbound-registration`: the number's outbound caller-ID registration at the vendor, in any account, or null. */
  registration?(e164: E164): Awaitable<CarrierOutboundRegistration | null>;
  /** Feature `outbound-registration`: the vendor holds the number's registrations for review, pending, until approveRegistration. */
  holdRegistration?(e164: E164): unknown;
  /** Feature `outbound-registration`: the vendor approves the number's registration: a pending one is registered. */
  approveRegistration?(e164: E164): unknown;
  /** Feature `probe-calls`: every probe call the carrier received, in any account, oldest first (13.4). */
  probeCalls?(): Awaitable<readonly CarrierProbeCallRecord[]>;
  /**
   * Feature `probe-calls`: the probe call reaches this status at the carrier, with this billed duration
   * and SIP code where given, which probeCallStatus then reads (13.4). A status that is over ends the call.
   */
  settleProbeCall?(input: CarrierCallStatusInput): unknown;
  /** Feature `code-calls`: every code call the carrier received, in any account, oldest first (Q280). */
  codeCalls?(): Awaitable<readonly CarrierCodeCallRecord[]>;
  /** Feature `code-calls`: the callee pressed this key, as the carrier sends it to the call's keyUrl. */
  signedCodeKey?(input: { carrierCallId: string; key: string }): Promise<RawRequest>;
  /** Feature `code-calls`: what the carrier does with the edge's answer to a `code-key` webhook. */
  afterCodeKey?(response: WebhookResponse): Awaitable<CodeCallReply>;
  /** The trunk with this carrier ID, in any account, or null. */
  trunk(carrierTrunkId: string): Awaitable<CarrierTrunkState | null>;
  /** The number with this ID while the carrier holds it for us, or null. */
  number(numberId: string): Awaitable<CarrierNumberState | null>;
  /** Every text sent, oldest first. */
  outbox(): Awaitable<readonly CarrierSentText[]>;
  /** Every Out-B dial, oldest first. */
  dials(): Awaitable<readonly CarrierDialRecord[]>;
  /** Whether a call the carrier dialled is still up: ringing, or connected and not ended. */
  callIsUp(carrierCallId: string): Awaitable<boolean>;
}

/** How carrierContract (10.6) reaches the carrier under test, and the features it can't support. */
export interface CarrierContractOptions extends SkipOption<CarrierFeature> {
  /** A fresh carrier, unbound (the operator's default credential), and the driver of its vendor side, for every test. */
  create: CreateInstance<Carrier, CarrierDriver>;
}

// Fixtures -----------------------------------------------------------------------------------------
// Numbers are fictional: 555-0100 to 555-0199 are reserved for fiction in North America.

const EDGE_URL = 'https://edge.example.test';
const ORG_NUMBER: E164 = '+15145550100';
const CALLER: E164 = '+15145550142';
const PRIMARY = 'sip:primary-engine.example.test';
const FALLBACK = 'sip:fallback-engine.example.test';
const BRIDGE_SIP = 'sip:bridge@primary-engine.example.test';
const TASK_ID: CallTaskId = 'task_contract_1';
/** The call a dial is for, which the dialer adds to the status URL as `call` (DialAndBridgeInput.statusUrl; Q174). */
const CALL_ID: CallId = 'call_contract_1';
const VOICEMAIL_URL = `${EDGE_URL}/audio/voicemail.wav`;
const DISASTER_RECOVERY_URL = 'https://safety-net.example.test/inbound';
const INBOUND_TRUNK = 'contract-inbound';
const OUTBOUND_TRUNK = 'contract-outbound';
const CALLER_NAME = 'Contract Dental';
/** The test organization's number a probe rings (13.4). Any carrier may hold it, or none in the test. */
const PROBE_TO: E164 = '+15145550150';
/**
 * A probe's script (13.4): silence through the greeting, a question that needs a tool, the answer,
 * goodbye. Its French line has accents, an apostrophe and every punctuation mark a line may hold, so
 * an adapter that drops or mangles one fails.
 */
const PROBE_SCRIPT: readonly ProbeStep[] = [
  { kind: 'pause', seconds: 6 },
  { kind: 'say', text: 'What is the probe passphrase?', language: 'en' },
  { kind: 'pause', seconds: 8 },
  { kind: 'say', text: "Merci, c\u2019est noté: 10-12! Où est l'été? Au revoir.", language: 'fr' },
  { kind: 'pause', seconds: 2 },
];
const HOOK_KINDS = ['sms', 'call-status', 'amd'] as const;
const REPLAY_WINDOW_MS = INBOUND_WEBHOOKS.REPLAY_WINDOW_MS;
/** Well inside or outside the replay window, whatever the clocks do while a test runs. */
const REPLAY_MARGIN_MS = 60_000;
/** Vendors sign whole seconds. */
const SECOND_MS = 1_000;
const TEST_OPTIONS = { timeout: 10_000 };

/** A webhook URL on the carrier's 10.1 path: `/hooks/{carrier}/{routeToken}/{kind}`. */
function hookUrl(carrier: Carrier, routeToken: string, kind: (typeof HOOK_KINDS)[number]): string {
  return `${EDGE_URL}/hooks/${carrier.id}/${encodeURIComponent(routeToken)}/${kind}`;
}

function trunkSpec(overrides: Partial<TrunkSpec> = {}): TrunkSpec {
  // Listed out of order on purpose: the priority decides, not the position.
  return {
    name: INBOUND_TRUNK,
    origination: [
      { uri: FALLBACK, priority: 20 },
      { uri: PRIMARY, priority: 10 },
    ],
    ...overrides,
  };
}

/** The origination of a failover: the fallback engine first (7.3). */
const FAILED_OVER: NonNullable<TrunkSpec['origination']> = [
  { uri: PRIMARY, priority: 20 },
  { uri: FALLBACK, priority: 10 },
];

function termination(username: string, password: string): NonNullable<TrunkSpec['termination']> {
  return { credentialRef: 'contract-termination', username, password: new Secret(password), geo: ['US', 'CA'] };
}

/**
 * An Out-B dial from a number the dialling account holds (`sender`), with its webhooks on the route of
 * `routeToken`, the dialling account's credential.
 */
async function bridge(driver: CarrierDriver, carrier: Carrier, routeToken: string): Promise<DialAndBridgeInput> {
  return {
    to: CALLER,
    from: await sender(driver, routeToken),
    sipUri: BRIDGE_SIP,
    headers: { 'X-DR-Task': TASK_ID },
    amd: true,
    // With the call's ID as the dialer adds it, which the adapter keeps (Q174).
    statusUrl: `${hookUrl(carrier, routeToken, 'call-status')}?call=${CALL_ID}`,
    amdUrl: hookUrl(carrier, routeToken, 'amd'),
    voicemailAudioUrl: VOICEMAIL_URL,
  };
}

/** A probe call from a number the account of `routeToken`'s credential holds (`sender`), to PROBE_TO. */
async function probeInput(driver: CarrierDriver, routeToken: string): Promise<ProbeCallInput> {
  return {
    from: await sender(driver, routeToken),
    to: PROBE_TO,
    script: PROBE_SCRIPT.map((step) => ({ ...step })),
    ringSeconds: 20,
    maxDurationSeconds: 60,
  };
}

/** A code call from a number the account of `routeToken`'s credential holds, to CALLER. */
async function codeCallInput(driver: CarrierDriver, carrier: Carrier, routeToken: string): Promise<CodeCallInput> {
  return {
    from: await sender(driver, routeToken),
    to: CALLER,
    prompt: [
      { text: "This is Contract Dental. Press 1 to hear the code. If this isn't for you, press 9.", language: 'en' },
      { text: 'Appuyez sur le 1 pour entendre le code.', language: 'fr' },
    ],
    keyUrl: `${EDGE_URL}/hooks/${carrier.id}/${encodeURIComponent(routeToken)}/code-key?code=cdm_1`,
    statusUrl: `${hookUrl(carrier, routeToken, 'call-status')}?code=cdm_1`,
  };
}

// Helpers ------------------------------------------------------------------------------------------

type Instance = SuiteInstance<Carrier, CarrierDriver>;
type Registration = 'registered' | 'pending' | 'unsupported';

interface ContractCredentials extends CarrierContractCredentials {
  orgId: OrgId;
}

async function contractCredentials(driver: CarrierDriver): Promise<ContractCredentials> {
  const credentials = await driver.credentials();
  return { ...credentials, orgId: present(credentials.org.orgId, "the organization credential's orgId") };
}

function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}, got ${String(value)}`);
  return value;
}

/** The carrier's optional registerOutboundNumber, bound to it. Throws, naming it, when the carrier has none. */
function registerOn(carrier: Carrier): (e164: E164, callerName: string) => Promise<Registration> {
  const register = carrier.registerOutboundNumber;
  if (register === undefined) {
    throw new Error(
      "The carrier has no registerOutboundNumber. Implement it, or list 'outbound-registration' in the suite's skip option.",
    );
  }
  return register.bind(carrier);
}

interface ProbeMethods {
  place(input: ProbeCallInput): Promise<{ carrierCallId: string }>;
  status(carrierCallId: string): Promise<ProbeCallStatus>;
}

/** The carrier's optional probe-call methods, bound to it. Throws, naming them, when the carrier lacks either. */
function probesOn(carrier: Carrier): ProbeMethods {
  const place = carrier.placeProbeCall;
  const status = carrier.probeCallStatus;
  if (place === undefined || status === undefined) {
    throw new Error(
      "The carrier lacks placeProbeCall or probeCallStatus. Implement both, or list 'probe-calls' in the suite's skip option.",
    );
  }
  return { place: place.bind(carrier), status: status.bind(carrier) };
}

/** The carrier's code-call methods (feature `code-calls`). */
function codesOn(carrier: Carrier): Required<Pick<Carrier, 'placeCodeCall' | 'codeCallReply'>> {
  const { placeCodeCall, codeCallReply } = carrier;
  if (placeCodeCall === undefined || codeCallReply === undefined) {
    throw new Error(
      "The carrier lacks placeCodeCall or codeCallReply. Implement both, or list 'code-calls' in the suite's skip option.",
    );
  }
  return { placeCodeCall: placeCodeCall.bind(carrier), codeCallReply: codeCallReply.bind(carrier) };
}

/** The first of a test's features that `skip` lists, or its first: a test that needs several is skipped when any is. */
function neededFeature(
  skip: readonly CarrierFeature[] | undefined,
  features: readonly [CarrierFeature, ...CarrierFeature[]],
): CarrierFeature {
  return features.find((feature) => skip?.includes(feature) === true) ?? features[0];
}

function inPriorityOrder(origination: ReadonlyArray<{ uri: string; priority: number }>): string[] {
  return [...origination].sort((a, b) => a.priority - b.priority).map((address) => address.uri);
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name.toLowerCase()) return value;
  return undefined;
}

async function vendorError(run: () => Promise<unknown>): Promise<VendorError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof VendorError) return error;
    throw error;
  }
  throw new Error('expected a VendorError, but the call succeeded');
}

/** The request with one byte of its body changed: the last digit, or a space added when there is none. */
function tampered(request: RawRequest): RawRequest {
  const body = new Uint8Array(request.body);
  for (let i = body.length - 1; i >= 0; i--) {
    const byte = body[i] ?? 0;
    if (byte >= 0x30 && byte <= 0x39) {
      body[i] = 0x30 + ((byte - 0x30 + 1) % 10);
      return { ...request, body };
    }
  }
  const longer = new Uint8Array(body.length + 1);
  longer.set(body);
  longer[body.length] = 0x20;
  return { ...request, body: longer };
}

/** The request with every header but its content type removed, signature headers included. */
function unsigned(request: RawRequest): RawRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.toLowerCase() === 'content-type') headers[name] = value;
  }
  return { ...request, headers };
}

/** A response the edge can send as it is: an HTTP status, lower-case header names, a text body or none (10.1). */
function expectWebhookResponse(response: WebhookResponse): void {
  expect(Number.isInteger(response.status)).toBe(true);
  expect(response.status).toBeGreaterThanOrEqual(200);
  expect(response.status).toBeLessThan(300);
  for (const name of Object.keys(response.headers)) expect(name).toBe(name.toLowerCase());
  expect(response.body === null || typeof response.body === 'string').toBe(true);
}

/** Returns a reader of the requests the carrier makes from now on. */
async function requestsFromNow(driver: CarrierDriver): Promise<() => Promise<CarrierVendorRequest[]>> {
  const start = (await driver.requests()).length;
  return async () => (await driver.requests()).slice(start);
}

/** Every request used this credential, and the listed methods each made at least one. */
function expectAllUsed(
  requests: readonly CarrierVendorRequest[],
  credential: CredentialRef,
  methods: readonly CarrierFailurePoint[],
): void {
  for (const method of methods) expect(requests.map((request) => request.method)).toContain(method);
  for (const request of requests) {
    expect({ method: request.method, credential: request.credential }).toEqual({ method: request.method, credential });
  }
}

async function handled(
  carrier: Carrier,
  request: RawRequest,
  routeToken: string,
): Promise<{ hook: VerifiedHook; webhook: CarrierWebhook }> {
  const hook = present(await carrier.verifyWebhook(request, routeToken), 'a verified webhook');
  return { hook, webhook: await carrier.handleWebhook(hook) };
}

/** Puts a number on sale and buys it onto a trunk of the carrier's account. Returns its numberId. */
async function holdNumber(carrier: Carrier, driver: CarrierDriver, e164: E164, routeToken: string): Promise<string> {
  const trunk = await carrier.ensureTrunk(trunkSpec());
  await driver.seedNumbers([{ e164, country: 'CA' }]);
  return (await carrier.buyNumber(e164, trunk, hookUrl(carrier, routeToken, 'sms'))).numberId;
}

/** The numbers `sender` buys, one per account: 555-0100 to 555-0199 are reserved for fiction. */
const SENDER_NUMBERS: readonly E164[] = [ORG_NUMBER, '+15145550101', '+15145550102'];
const heldSenders = new WeakMap<CarrierDriver, Map<string, E164>>();

/**
 * A number held by the account of the credential this route token names, bought once for each
 * instance: a carrier texts and shows caller ID only from numbers its own account holds (7.1, 11.3;
 * Carrier.sendText, Carrier.dialAndBridge; QUESTIONS.md Q199).
 */
async function sender(driver: CarrierDriver, routeToken: string): Promise<E164> {
  const held = heldSenders.get(driver) ?? new Map<string, E164>();
  heldSenders.set(driver, held);
  const known = held.get(routeToken);
  if (known !== undefined) return known;
  const credentials = await driver.credentials();
  const credential = present(
    [credentials.default, credentials.org].find((candidate) => candidate.routeToken === routeToken),
    'the credential the route token names',
  );
  const number = present(SENDER_NUMBERS[held.size], 'a sender number for the account');
  await holdNumber(await driver.bound({ credential }), driver, number, routeToken);
  held.set(routeToken, number);
  return number;
}

/** Sets up what a failure point needs and returns the call that should fail. */
async function attemptAt(
  carrier: Carrier,
  driver: CarrierDriver,
  point: CarrierFailurePoint,
  index: number,
): Promise<() => Promise<unknown>> {
  const credential = (await driver.credentials()).default;
  // A number of its own for each attempt, so an attempt that wrongly succeeds can't spoil the next.
  const number: E164 = `+1514555016${index}`;
  const smsUrl = hookUrl(carrier, credential.routeToken, 'sms');
  switch (point) {
    case 'ensureTrunk':
      return () => carrier.ensureTrunk(trunkSpec());
    case 'searchNumbers':
      return () => carrier.searchNumbers({ country: 'CA', areaCode: '514' });
    case 'buyNumber': {
      const trunk = await carrier.ensureTrunk(trunkSpec());
      await driver.seedNumbers([{ e164: number, country: 'CA' }]);
      return () => carrier.buyNumber(number, trunk, smsUrl);
    }
    case 'releaseNumber': {
      const numberId = await holdNumber(carrier, driver, number, credential.routeToken);
      return () => carrier.releaseNumber(numberId);
    }
    case 'verifyCallerId':
      return () => carrier.verifyCallerId(number);
    case 'confirmCallerId': {
      await driver.setCallerIdStatus(number, 'pending');
      await carrier.verifyCallerId(number);
      return () => carrier.confirmCallerId(number, null);
    }
    case 'registerOutboundNumber': {
      const register = registerOn(carrier);
      await holdNumber(carrier, driver, number, credential.routeToken);
      return () => register(number, CALLER_NAME);
    }
    case 'sendText': {
      const from = await sender(driver, credential.routeToken);
      return () => carrier.sendText({ from, to: CALLER, body: 'Your code is 4321.' });
    }
    case 'dialAndBridge': {
      const input = await bridge(driver, carrier, credential.routeToken);
      return () => carrier.dialAndBridge(input);
    }
    case 'hangUp': {
      const { carrierCallId } = await carrier.dialAndBridge(await bridge(driver, carrier, credential.routeToken));
      return () => carrier.hangUp(carrierCallId);
    }
    case 'placeProbeCall': {
      const probes = probesOn(carrier);
      const input = await probeInput(driver, credential.routeToken);
      return () => probes.place(input);
    }
    case 'probeCallStatus': {
      const probes = probesOn(carrier);
      const { carrierCallId } = await probes.place(await probeInput(driver, credential.routeToken));
      return () => probes.status(carrierCallId);
    }
    case 'placeCodeCall': {
      const codes = codesOn(carrier);
      const input = await codeCallInput(driver, carrier, credential.routeToken);
      return () => codes.placeCodeCall(input);
    }
    case 'handleWebhook': {
      const { carrierCallId } = await carrier.dialAndBridge(await bridge(driver, carrier, credential.routeToken));
      const request = await driver.signedAmd({ carrierCallId, result: 'human' });
      const hook = present(await carrier.verifyWebhook(request, credential.routeToken), 'a verified webhook');
      return () => carrier.handleWebhook(hook);
    }
    case 'check':
      return () => carrier.check(credential);
  }
}

// The suite ----------------------------------------------------------------------------------------

/** Runs the Carrier contract (10.6) against a carrier and the driver of its vendor side. */
export function carrierContract(subject: string, options: CarrierContractOptions): void {
  /** One test on a fresh instance, disposed of after it: with `it`, or `it.skip` when its feature is skipped. */
  const test = (name: string, body: (instance: Instance) => Promise<void>, feature: CarrierFeature | null = null) => {
    testOrSkip(
      options.skip,
      feature,
      name,
      async () => {
        const instance = await options.create();
        try {
          await body(instance);
        } finally {
          await instance.dispose?.();
        }
      },
      TEST_OPTIONS,
    );
  };

  describe(`Carrier contract: ${subject}`, () => {
    test('id names a carrier, and vendor the vendor whose credentials it uses (10.6, 7.5)', async ({
      subject: carrier,
      driver,
    }) => {
      expect(['twilio', 'telnyx']).toContain(carrier.id);
      expect(CREDENTIAL_VENDORS).toContain(carrier.vendor);
      const credentials = await driver.credentials();
      expect(credentials.default.vendor).toBe(carrier.vendor);
      expect(credentials.org.vendor).toBe(carrier.vendor);
    });

    describe('trunks (7.1, 7.3, 7.5; TrunkSpec)', () => {
      test("ensureTrunk creates a trunk whose origination addresses are tried in the spec's priority order, lowest first (7.1)", async ({
        subject: carrier,
        driver,
      }) => {
        const ref = await carrier.ensureTrunk(trunkSpec());
        expect(ref.carrier).toBe(carrier.id);
        expect(ref.carrierTrunkId.length).toBeGreaterThan(0);
        const state = present(await driver.trunk(ref.carrierTrunkId), 'the trunk at the carrier');
        expect(state.name).toBe(INBOUND_TRUNK);
        expect(inPriorityOrder(state.origination)).toEqual([PRIMARY, FALLBACK]);
      });

      test('ensureTrunk is idempotent: the same spec, or one that sets nothing, keeps the trunk as it is and returns the same reference (7.3)', async ({
        subject: carrier,
        driver,
      }) => {
        const spec = trunkSpec({
          termination: termination('contract-sip-user', 'contract-sip-password-1'),
          disasterRecoveryUrl: DISASTER_RECOVERY_URL,
        });
        const first = await carrier.ensureTrunk(spec);
        const before = await driver.trunk(first.carrierTrunkId);
        expect(await carrier.ensureTrunk(spec)).toEqual(first);
        expect(await carrier.ensureTrunk({ name: INBOUND_TRUNK })).toEqual(first);
        expect(await driver.trunk(first.carrierTrunkId)).toEqual(before);
      });

      test('creating a trunk needs origination: without it, ensureTrunk fails with invalid_request for a name the account has no trunk by (TrunkSpec.origination)', async ({
        subject: carrier,
      }) => {
        const refused = await vendorError(() =>
          carrier.ensureTrunk({
            name: OUTBOUND_TRUNK,
            termination: termination('contract-sip-user', 'contract-sip-password-1'),
            disasterRecoveryUrl: DISASTER_RECOVERY_URL,
          }),
        );
        expect(refused.kind).toBe('invalid_request');
        expect(refused.adapter).toBe(carrier.id);
      });

      test('ensureTrunk reorders the origination of an existing trunk, which is how inbound fails over (7.3)', async ({
        subject: carrier,
        driver,
      }) => {
        const before = await carrier.ensureTrunk(trunkSpec());
        const after = await carrier.ensureTrunk(trunkSpec({ origination: FAILED_OVER }));
        expect(after.carrierTrunkId).toBe(before.carrierTrunkId);
        const state = present(await driver.trunk(after.carrierTrunkId), 'the trunk at the carrier');
        expect(inPriorityOrder(state.origination)).toEqual([FALLBACK, PRIMARY]);
      });

      test('a patch that leaves origination out keeps it: a rotation or a safety-net change never moves inbound calls (TrunkSpec)', async ({
        subject: carrier,
        driver,
      }) => {
        const created = await carrier.ensureTrunk(trunkSpec({ origination: FAILED_OVER }));
        await carrier.ensureTrunk({ name: INBOUND_TRUNK, termination: termination('contract-sip-user', 'p-1') });
        await carrier.ensureTrunk({ name: INBOUND_TRUNK, disasterRecoveryUrl: DISASTER_RECOVERY_URL });
        await carrier.ensureTrunk({ name: INBOUND_TRUNK, termination: null, disasterRecoveryUrl: null });
        const state = present(await driver.trunk(created.carrierTrunkId), 'the trunk at the carrier');
        expect(inPriorityOrder(state.origination)).toEqual([FALLBACK, PRIMARY]);
      });

      test('ensureTrunk sets termination with its credential list, and returns its URI, only when the spec asks for it (Out-A, 4.2; 7.3)', async ({
        subject: carrier,
        driver,
      }) => {
        const plain = await carrier.ensureTrunk(trunkSpec());
        expect(plain.terminationUri).toBeNull();
        expect(present(await driver.trunk(plain.carrierTrunkId), 'the trunk').termination).toBeNull();
        const spec = trunkSpec({
          name: OUTBOUND_TRUNK,
          termination: termination('contract-sip-user', 'contract-sip-password-1'),
        });
        const dialling = await carrier.ensureTrunk(spec);
        const terminationUri = present(dialling.terminationUri, 'the termination URI');
        // Engines dial out over SIP/TLS (6.1, 9.1): a `sips:` URI (QUESTIONS.md Q251).
        expect(terminationUri).toMatch(/^sips:[^\s]+$/);
        const state = present(await driver.trunk(dialling.carrierTrunkId), 'the trunk at the carrier');
        expect(state.terminationUri).toBe(terminationUri);
        const held = present(state.termination, 'the termination at the carrier');
        expect({ credentialRef: held.credentialRef, username: held.username, password: held.password }).toEqual({
          credentialRef: 'contract-termination',
          username: 'contract-sip-user',
          password: 'contract-sip-password-1',
        });
        expect([...held.geo].sort()).toEqual(['CA', 'US']);
      });

      test('ensureTrunk rotates the termination credentials to the new username and password on the same trunk (7.3; 12 rotated monthly)', async ({
        subject: carrier,
        driver,
      }) => {
        const first = await carrier.ensureTrunk(
          trunkSpec({ name: OUTBOUND_TRUNK, termination: termination('contract-sip-user', 'contract-sip-password-1') }),
        );
        const rotated = await carrier.ensureTrunk({
          name: OUTBOUND_TRUNK,
          termination: termination('contract-sip-user-2', 'contract-sip-password-2'),
        });
        expect(rotated).toEqual(first);
        const state = present(await driver.trunk(rotated.carrierTrunkId), 'the trunk at the carrier');
        const held = present(state.termination, 'the termination');
        expect({ username: held.username, password: held.password }).toEqual({
          username: 'contract-sip-user-2',
          password: 'contract-sip-password-2',
        });
        expect(inPriorityOrder(state.origination)).toEqual([PRIMARY, FALLBACK]);
      });

      test('a patch that leaves termination out keeps it, with its credentials and URI: a failover leaves Out-A dialling (TrunkSpec; 7.3)', async ({
        subject: carrier,
        driver,
      }) => {
        const created = await carrier.ensureTrunk(
          trunkSpec({ name: OUTBOUND_TRUNK, termination: termination('contract-sip-user', 'contract-sip-password-1') }),
        );
        const before = present(await driver.trunk(created.carrierTrunkId), 'the trunk at the carrier');
        expect(await carrier.ensureTrunk({ name: OUTBOUND_TRUNK, origination: FAILED_OVER })).toEqual(created);
        expect(await carrier.ensureTrunk({ name: OUTBOUND_TRUNK, disasterRecoveryUrl: DISASTER_RECOVERY_URL })).toEqual(
          created,
        );
        const after = present(await driver.trunk(created.carrierTrunkId), 'the trunk at the carrier');
        expect(after.termination).toEqual(before.termination);
        expect(after.terminationUri).toBe(created.terminationUri);
      });

      test('termination null removes it: the trunk keeps no termination and no termination URI, and nothing else changes (TrunkSpec)', async ({
        subject: carrier,
        driver,
      }) => {
        const created = await carrier.ensureTrunk(
          trunkSpec({
            name: OUTBOUND_TRUNK,
            termination: termination('contract-sip-user', 'contract-sip-password-1'),
            disasterRecoveryUrl: DISASTER_RECOVERY_URL,
          }),
        );
        const removed = await carrier.ensureTrunk({ name: OUTBOUND_TRUNK, termination: null });
        expect(removed).toEqual({ ...created, terminationUri: null });
        const state = present(await driver.trunk(created.carrierTrunkId), 'the trunk at the carrier');
        expect({ termination: state.termination, terminationUri: state.terminationUri }).toEqual({
          termination: null,
          terminationUri: null,
        });
        expect(inPriorityOrder(state.origination)).toEqual([PRIMARY, FALLBACK]);
        expect(state.disasterRecoveryUrl).toBe(DISASTER_RECOVERY_URL);
      });

      test('ensureTrunk sets the disaster recovery URL of the safety net (9.1, IN-10)', async ({
        subject: carrier,
        driver,
      }) => {
        const ref = await carrier.ensureTrunk(trunkSpec({ disasterRecoveryUrl: DISASTER_RECOVERY_URL }));
        const state = present(await driver.trunk(ref.carrierTrunkId), 'the trunk at the carrier');
        expect(state.disasterRecoveryUrl).toBe(DISASTER_RECOVERY_URL);
      });

      test('a patch that leaves disasterRecoveryUrl out keeps the safety net: neither a failover nor a rotation drops it (TrunkSpec; 9.1, IN-10)', async ({
        subject: carrier,
        driver,
      }) => {
        const created = await carrier.ensureTrunk(trunkSpec({ disasterRecoveryUrl: DISASTER_RECOVERY_URL }));
        await carrier.ensureTrunk({ name: INBOUND_TRUNK, origination: FAILED_OVER });
        await carrier.ensureTrunk({ name: INBOUND_TRUNK, termination: termination('contract-sip-user', 'p-1') });
        await carrier.ensureTrunk({ name: INBOUND_TRUNK, termination: termination('contract-sip-user', 'p-2') });
        await carrier.ensureTrunk({ name: INBOUND_TRUNK, termination: null });
        const state = present(await driver.trunk(created.carrierTrunkId), 'the trunk at the carrier');
        expect(state.disasterRecoveryUrl).toBe(DISASTER_RECOVERY_URL);
      });

      test('disasterRecoveryUrl null removes the safety net, and nothing else changes (TrunkSpec; 9.1)', async ({
        subject: carrier,
        driver,
      }) => {
        const created = await carrier.ensureTrunk(
          trunkSpec({
            name: OUTBOUND_TRUNK,
            termination: termination('contract-sip-user', 'contract-sip-password-1'),
            disasterRecoveryUrl: DISASTER_RECOVERY_URL,
          }),
        );
        const before = present(await driver.trunk(created.carrierTrunkId), 'the trunk at the carrier');
        expect(await carrier.ensureTrunk({ name: OUTBOUND_TRUNK, disasterRecoveryUrl: null })).toEqual(created);
        expect(await driver.trunk(created.carrierTrunkId)).toEqual({ ...before, disasterRecoveryUrl: null });
      });

      test("ensureTrunk creates the trunk in the bound credential's account and names that credential in credentialId (7.5 Trunks; 8)", async ({
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const cases: Array<{ binding: CredentialBinding | undefined; account: Credential }> = [
          { binding: undefined, account: credentials.default },
          { binding: { orgId: credentials.orgId }, account: credentials.org },
          { binding: { credential: credentials.org }, account: credentials.org },
        ];
        for (const { binding, account } of cases) {
          const carrier = await driver.bound(binding);
          const made = await requestsFromNow(driver);
          const ref = await carrier.ensureTrunk(trunkSpec());
          expect(ref.credentialId).toBe(account.id);
          expectAllUsed(await made(), credentialRef(account), ['ensureTrunk']);
        }
      });

      test("a patch reaches only the trunk of that name in the bound credential's account: elsewhere it is a create, which needs origination (7.5 Trunks; TrunkSpec)", async ({
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const forOrg = await driver.bound({ orgId: credentials.orgId });
        const orgTrunk = await forOrg.ensureTrunk(
          trunkSpec({ name: OUTBOUND_TRUNK, termination: termination('contract-sip-user', 'contract-sip-password-1') }),
        );
        const forDefault = await driver.bound();
        const refused = await vendorError(() => forDefault.ensureTrunk({ name: OUTBOUND_TRUNK, termination: null }));
        expect(refused.kind).toBe('invalid_request');
        const own = await forDefault.ensureTrunk(trunkSpec({ name: OUTBOUND_TRUNK }));
        expect(own.carrierTrunkId).not.toBe(orgTrunk.carrierTrunkId);
        expect({ credentialId: own.credentialId, terminationUri: own.terminationUri }).toEqual({
          credentialId: credentials.default.id,
          terminationUri: null,
        });
        const orgState = present(await driver.trunk(orgTrunk.carrierTrunkId), "the organization's trunk");
        expect(orgState.termination?.username).toBe('contract-sip-user');
        expect(orgState.terminationUri).toBe(orgTrunk.terminationUri);
      });

      test("work on a trunk binds to the credential that holds it: another account's carrier can't put a number on it (7.5 Trunks)", async ({
        subject,
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const trunk = await (await driver.bound({ orgId: credentials.orgId })).ensureTrunk(trunkSpec());
        const smsUrl = hookUrl(subject, credentials.org.routeToken, 'sms');
        await driver.seedNumbers([{ e164: '+15145550176', country: 'CA' }]);
        const elsewhere = await driver.bound({ credential: credentials.default });
        const refused = await vendorError(() => elsewhere.buyNumber('+15145550176', trunk, smsUrl));
        expect(['not_found', 'invalid_request']).toContain(refused.kind);
        const holder = await driver.bound({ credential: credentials.org });
        const { numberId } = await holder.buyNumber('+15145550176', trunk, smsUrl);
        expect((await driver.number(numberId))?.carrierTrunkId).toBe(trunk.carrierTrunkId);
      });
    });

    describe('numbers (10.6)', () => {
      test('searchNumbers offers available numbers in the country and area code asked for (10.6)', async ({
        subject: carrier,
        driver,
      }) => {
        await driver.seedNumbers([
          { e164: '+15145550171', country: 'CA' },
          { e164: '+15145550172', country: 'CA' },
          { e164: '+14165550171', country: 'CA' },
          { e164: '+12125550171', country: 'US' },
        ]);
        const montreal = await carrier.searchNumbers({ country: 'CA', areaCode: '514' });
        expect(montreal).toContain('+15145550171');
        expect(montreal).toContain('+15145550172');
        for (const number of montreal) expect(number.startsWith('+1514')).toBe(true);
        const canada = await carrier.searchNumbers({ country: 'CA' });
        expect(canada).toContain('+14165550171');
        expect(canada).not.toContain('+12125550171');
        const unitedStates = await carrier.searchNumbers({ country: 'US' });
        expect(unitedStates).toContain('+12125550171');
        expect(unitedStates).not.toContain('+15145550171');
        for (const number of [...canada, ...unitedStates]) expect(E164Schema.safeParse(number).success).toBe(true);
      });

      test('buyNumber puts the number on the trunk with its SMS webhook and returns its ID (10.6)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const smsUrl = hookUrl(carrier, routeToken, 'sms');
        const trunk = await carrier.ensureTrunk(trunkSpec());
        await driver.seedNumbers([{ e164: '+15145550173', country: 'CA' }]);
        const { numberId } = await carrier.buyNumber('+15145550173', trunk, smsUrl);
        expect(numberId.length).toBeGreaterThan(0);
        expect(await driver.number(numberId)).toMatchObject({
          numberId,
          e164: '+15145550173',
          carrierTrunkId: trunk.carrierTrunkId,
          smsUrl,
        });
      });

      test('releaseNumber gives the number up: the carrier no longer holds it for us (10.6)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const numberId = await holdNumber(carrier, driver, '+15145550174', routeToken);
        await carrier.releaseNumber(numberId);
        expect(await driver.number(numberId)).toBeNull();
      });
    });

    describe('caller ID (11.3)', () => {
      test("verifyCallerId reports the carrier's answer: verified, pending with a code to show or none, or unsupported (11.3)", async ({
        subject: carrier,
        driver,
      }) => {
        await driver.setCallerIdStatus('+15145550181', 'verified');
        await driver.setCallerIdStatus('+15145550182', 'pending');
        await driver.setCallerIdStatus('+15145550183', 'unsupported');
        expect(await carrier.verifyCallerId('+15145550181')).toEqual({ status: 'verified' });
        const pending = await carrier.verifyCallerId('+15145550182');
        expect(pending.status).toBe('pending');
        if (pending.status === 'pending' && pending.code !== null) expect(pending.code.length).toBeGreaterThan(0);
        expect(await carrier.verifyCallerId('+15145550183')).toEqual({ status: 'unsupported' });
      });

      test('confirmCallerId stays pending until the owner completes the verification, then reports verified (11.3)', async ({
        subject: carrier,
        driver,
      }) => {
        const number: E164 = '+15145550184';
        await driver.setCallerIdStatus(number, 'pending');
        const started = await carrier.verifyCallerId(number);
        if (started.status !== 'pending') throw new Error(`expected a pending verification, got ${started.status}`);
        expect(await carrier.confirmCallerId(number, null)).toBe('pending');
        if (started.code !== null) {
          // The carrier showed a code: the owner enters it during the carrier's call, then we re-check.
          await driver.ownerEntersCode(number, started.code);
          expect(await carrier.confirmCallerId(number, null)).toBe('verified');
        } else {
          // The carrier sent the owner a code, which the owner gives us to submit.
          const code = present(await driver.sentCode(number), 'the code the carrier sent');
          expect(await carrier.confirmCallerId(number, code)).toBe('verified');
        }
        expect(await carrier.verifyCallerId(number)).toEqual({ status: 'verified' });
      });

      test('confirmCallerId reports failed when the wrong code was entered or submitted (11.3)', async ({
        subject: carrier,
        driver,
      }) => {
        const number: E164 = '+15145550185';
        await driver.setCallerIdStatus(number, 'pending');
        const started = await carrier.verifyCallerId(number);
        if (started.status !== 'pending') throw new Error(`expected a pending verification, got ${started.status}`);
        if (started.code !== null) {
          await driver.ownerEntersCode(number, `${started.code}0`);
          expect(await carrier.confirmCallerId(number, null)).toBe('failed');
        } else {
          const code = present(await driver.sentCode(number), 'the code the carrier sent');
          expect(await carrier.confirmCallerId(number, `${code}0`)).toBe('failed');
        }
      });
    });

    describe('outbound caller ID registration (11.3; 12 Outbound spam labelling)', () => {
      test(
        "registerOutboundNumber registers a number the bound account holds, with the caller name, and answers the vendor's state, the same when asked again (11.3, 12)",
        async ({ driver }) => {
          const registration = driverMethod(driver, 'registration');
          const credentials = await contractCredentials(driver);
          const cases: Array<{ binding: CredentialBinding | undefined; account: Credential; number: E164 }> = [
            { binding: undefined, account: credentials.default, number: '+15145550191' },
            { binding: { orgId: credentials.orgId }, account: credentials.org, number: '+15145550192' },
          ];
          for (const { binding, account, number } of cases) {
            const carrier = await driver.bound(binding);
            const register = registerOn(carrier);
            await holdNumber(carrier, driver, number, account.routeToken);
            const made = await requestsFromNow(driver);
            const answer = await register(number, CALLER_NAME);
            expect(['registered', 'pending']).toContain(answer);
            expect(await registration(number)).toMatchObject({ e164: number, callerName: CALLER_NAME, status: answer });
            expectAllUsed(await made(), credentialRef(account), ['registerOutboundNumber']);
            expect(await register(number, CALLER_NAME)).toBe(answer);
            expect(await registration(number)).toMatchObject({ e164: number, callerName: CALLER_NAME, status: answer });
          }
        },
        'outbound-registration',
      );

      test(
        'a registration the vendor holds for review answers pending, asked again too, until the vendor approves it; then registered (11.3)',
        async ({ subject: carrier, driver }) => {
          const register = registerOn(carrier);
          const registration = driverMethod(driver, 'registration');
          const holdRegistration = driverMethod(driver, 'holdRegistration');
          const approveRegistration = driverMethod(driver, 'approveRegistration');
          const number: E164 = '+15145550193';
          await holdNumber(carrier, driver, number, (await driver.credentials()).default.routeToken);
          await holdRegistration(number);
          expect(await register(number, CALLER_NAME)).toBe('pending');
          expect(await registration(number)).toMatchObject({
            e164: number,
            callerName: CALLER_NAME,
            status: 'pending',
          });
          expect(await register(number, CALLER_NAME)).toBe('pending');
          await approveRegistration(number);
          expect(await register(number, CALLER_NAME)).toBe('registered');
          expect(await registration(number)).toMatchObject({
            e164: number,
            callerName: CALLER_NAME,
            status: 'registered',
          });
        },
        'outbound-registration',
      );

      test(
        "registerOutboundNumber refuses a number the bound account doesn't hold, another account's or nobody's, and registers nothing (11.3)",
        async ({ driver }) => {
          const registration = driverMethod(driver, 'registration');
          const credentials = await contractCredentials(driver);
          const theirs: E164 = '+15145550194';
          await holdNumber(
            await driver.bound({ orgId: credentials.orgId }),
            driver,
            theirs,
            credentials.org.routeToken,
          );
          const register = registerOn(await driver.bound());
          for (const number of [theirs, '+15145550195'] as const) {
            const refused = await vendorError(() => register(number, CALLER_NAME));
            expect(['not_found', 'invalid_request']).toContain(refused.kind);
            expect(await registration(number)).toBeNull();
          }
        },
        'outbound-registration',
      );
    });

    describe('texts (10.6, 14.4)', () => {
      test('sendText sends each text, returns an ID of its own and the segments when the carrier knows them at once (10.6, 14.4)', async ({
        subject: carrier,
        driver,
      }) => {
        const from = await sender(driver, (await driver.credentials()).default.routeToken);
        const first = await carrier.sendText({ from, to: CALLER, body: 'Your code is 4321.' });
        const second = await carrier.sendText({ from, to: CALLER, body: 'See you at 10:30.' });
        expect(first.id.length).toBeGreaterThan(0);
        expect(second.id).not.toBe(first.id);
        const outbox = await driver.outbox();
        for (const [sent, body] of [
          [first, 'Your code is 4321.'],
          [second, 'See you at 10:30.'],
        ] as const) {
          const text = present(
            outbox.find((candidate) => candidate.id === sent.id),
            'the text at the carrier',
          );
          expect({ from: text.from, to: text.to, body: text.body }).toEqual({ from, to: CALLER, body });
          expect(text.segments).toBe(1);
          expect(sent.segments === null || sent.segments === text.segments).toBe(true);
        }
      });

      test('a text longer than one segment counts as several (14.4 Text segments)', async ({
        subject: carrier,
        driver,
      }) => {
        const body = 'Your cleaning at Contract Dental is booked for Friday 11 December at 10:30. '.repeat(3);
        const from = await sender(driver, (await driver.credentials()).default.routeToken);
        const sent = await carrier.sendText({ from, to: CALLER, body });
        const text = present(
          (await driver.outbox()).find((candidate) => candidate.id === sent.id),
          'the text at the carrier',
        );
        expect(text.segments).toBeGreaterThanOrEqual(2);
        expect(sent.segments === null || sent.segments === text.segments).toBe(true);
      });

      test("a text's status webhook goes to its statusUrl and reads as sms.status with the carrier's segment count (10.1, 14.4)", async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const statusUrl = hookUrl(carrier, routeToken, 'sms');
        const from = await sender(driver, routeToken);
        const sent = await carrier.sendText({ from, to: CALLER, body: 'Booked.', statusUrl });
        const text = present(
          (await driver.outbox()).find((candidate) => candidate.id === sent.id),
          'the text at the carrier',
        );
        expect(text.statusUrl?.startsWith(statusUrl)).toBe(true);
        const request = await driver.signedTextStatus({ messageId: sent.id, status: 'delivered' });
        const { webhook } = await handled(carrier, request, routeToken);
        expect(webhook.event).toEqual({
          type: 'sms.status',
          messageId: sent.id,
          status: 'delivered',
          segments: text.segments,
        });
        expectWebhookResponse(webhook.response);
      });

      test("a text to one of our numbers arrives at the number's SMS URL and reads as sms.received (10.1)", async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const smsUrl = hookUrl(carrier, routeToken, 'sms');
        const number: E164 = '+15145550175';
        await holdNumber(carrier, driver, number, routeToken);
        const body = 'Can I move my appointment to Monday?';
        const request = await driver.signedIncomingText({ to: number, from: CALLER, body });
        expect(request.url.startsWith(smsUrl)).toBe(true);
        const { webhook } = await handled(carrier, request, routeToken);
        expect(webhook.event).toMatchObject({ type: 'sms.received', from: CALLER, to: number, body });
        const event = present(webhook.event, 'the event');
        if (event.type === 'sms.received') expect(event.messageId.length).toBeGreaterThan(0);
        expectWebhookResponse(webhook.response);
      });

      test('sendText refuses a sender the account does not hold, and sends nothing: a text goes out only through the account that holds its number (7.1, 11.3; Q199)', async ({
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const ofOrg = await sender(driver, credentials.org.routeToken);
        const ofDefault = await sender(driver, credentials.default.routeToken);
        const cases: Array<{ through: Credential; from: E164 }> = [
          // The operator's account, as `credentialFor` answers when the organization's own credential fails (7.5).
          { through: credentials.default, from: ofOrg },
          { through: credentials.org, from: ofDefault },
          // A number no account holds.
          { through: credentials.default, from: '+15145550109' },
        ];
        for (const { through, from } of cases) {
          const carrier = await driver.bound({ credential: through });
          const refused = await vendorError(() => carrier.sendText({ from, to: CALLER, body: 'Your code is 4321.' }));
          expect({ from, kind: refused.kind }).toEqual({ from, kind: 'invalid_request' });
          expect(refused.adapter).toBe(carrier.id);
        }
        expect(await driver.outbox()).toEqual([]);
        const holder = await driver.bound({ credential: credentials.org });
        const sent = await holder.sendText({ from: ofOrg, to: CALLER, body: 'Your code is 4321.' });
        expect((await driver.outbox()).map((text) => text.id)).toEqual([sent.id]);
      });
    });

    describe('Out-B: the carrier dials (9.2)', () => {
      test('dialAndBridge refuses a caller ID the account neither holds nor has verified, and dials nothing (11.3; Q199)', async ({
        subject,
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const ofOrg = await sender(driver, credentials.org.routeToken);
        const input = await bridge(driver, subject, credentials.default.routeToken);
        for (const from of [ofOrg, '+15145550109'] as const) {
          const refused = await vendorError(() => subject.dialAndBridge({ ...input, from }));
          expect({ from, kind: refused.kind }).toEqual({ from, kind: 'invalid_request' });
          expect(refused.adapter).toBe(subject.id);
        }
        expect(await driver.dials()).toEqual([]);
      });

      test('dialAndBridge shows a caller ID the account has verified, though another carrier holds the number (11.3)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const input = await bridge(driver, carrier, routeToken);
        const elsewhere: E164 = '+15145550108';
        await driver.setCallerIdStatus(elsewhere, 'verified');
        expect(await carrier.verifyCallerId(elsewhere)).toEqual({ status: 'verified' });
        const { carrierCallId } = await carrier.dialAndBridge({ ...input, from: elsewhere });
        const dial = present(
          (await driver.dials()).find((candidate) => candidate.carrierCallId === carrierCallId),
          'the dial at the carrier',
        );
        expect(dial.from).toBe(elsewhere);
      });

      test("dialAndBridge dials the callee from the caller ID with answering-machine detection, status and AMD webhooks, and keeps the status URL's query (9.2; Q174)", async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const input = await bridge(driver, carrier, routeToken);
        const { carrierCallId } = await carrier.dialAndBridge(input);
        expect(carrierCallId.length).toBeGreaterThan(0);
        const dial = present(
          (await driver.dials()).find((candidate) => candidate.carrierCallId === carrierCallId),
          'the dial at the carrier',
        );
        expect({ to: dial.to, from: dial.from, amd: dial.amd }).toEqual({ to: CALLER, from: input.from, amd: true });
        // The route's call-status URL, with the dialer's `call` kept: the adapter may add a query of its own (Q174).
        const route = new URL(hookUrl(carrier, routeToken, 'call-status'));
        const statusUrl = new URL(dial.statusUrl);
        expect(`${statusUrl.origin}${statusUrl.pathname}`).toBe(`${route.origin}${route.pathname}`);
        expect(statusUrl.searchParams.get('call')).toBe(CALL_ID);
        expect(dial.amdUrl.startsWith(input.amdUrl)).toBe(true);
        expect(await driver.callIsUp(carrierCallId)).toBe(true);
      });

      test("AMD human: the webhook reads as amd human, and the carrier bridges to the engine's SIP address with the X-DR-Task header (9.2)", async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const { carrierCallId } = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        const request = await driver.signedAmd({ carrierCallId, result: 'human' });
        const { webhook } = await handled(carrier, request, routeToken);
        expect(webhook.event).toEqual({ type: 'amd', carrierCallId, result: 'human' });
        expectWebhookResponse(webhook.response);
        const action = await driver.afterAmd(carrierCallId, webhook.response);
        expect(action).toMatchObject({ action: 'bridge', sipUri: BRIDGE_SIP });
        if (action.action === 'bridge') expect(headerValue(action.headers, 'X-DR-Task')).toBe(TASK_ID);
      });

      test('AMD machine: the webhook reads as amd machine, and the carrier plays the voicemail; the call never reaches the engine (9.2)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const { carrierCallId } = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        const request = await driver.signedAmd({ carrierCallId, result: 'machine' });
        const { webhook } = await handled(carrier, request, routeToken);
        expect(webhook.event).toEqual({ type: 'amd', carrierCallId, result: 'machine' });
        expectWebhookResponse(webhook.response);
        expect(await driver.afterAmd(carrierCallId, webhook.response)).toEqual({
          action: 'voicemail',
          audioUrl: VOICEMAIL_URL,
        });
      });

      test('AMD unknown: the webhook reads as amd unknown (9.2)', async ({ subject: carrier, driver }) => {
        const { routeToken } = (await driver.credentials()).default;
        const { carrierCallId } = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        const request = await driver.signedAmd({ carrierCallId, result: 'unknown' });
        const { webhook } = await handled(carrier, request, routeToken);
        expect(webhook.event).toEqual({ type: 'amd', carrierCallId, result: 'unknown' });
        expectWebhookResponse(webhook.response);
      });

      test('the AMD webhook is handled by any instance: the adapter carries what its reply needs in its own callback (9.2; VerifiedHook.query)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const { carrierCallId } = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        const another = await driver.bound();
        const request = await driver.signedAmd({ carrierCallId, result: 'human' });
        const { webhook } = await handled(another, request, routeToken);
        expect(await driver.afterAmd(carrierCallId, webhook.response)).toMatchObject({
          action: 'bridge',
          sipUri: BRIDGE_SIP,
        });
      });

      test("call-status webhooks carry the status URL's query, the dialer's call ID included, and read as call.status with the status, the billed duration and the SIP code (4.2, OUT-4; LegProgress; Q174)", async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const expectStatus = async (input: CarrierCallStatusInput): Promise<void> => {
          const { hook, webhook } = await handled(carrier, await driver.signedCallStatus(input), routeToken);
          // The carrier sends the status URL back with every status, so call setup finds the call (Q174).
          expect({ status: input.status, call: hook.query.call }).toEqual({ status: input.status, call: CALL_ID });
          expect(webhook.event).toEqual({
            type: 'call.status',
            carrierCallId: input.carrierCallId,
            status: input.status,
            durationSeconds: input.durationSeconds ?? null,
            sipCode: input.sipCode ?? null,
          });
          expectWebhookResponse(webhook.response);
        };
        const answered = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        await expectStatus({ carrierCallId: answered.carrierCallId, status: 'ringing' });
        await expectStatus({ carrierCallId: answered.carrierCallId, status: 'answered' });
        await expectStatus({ carrierCallId: answered.carrierCallId, status: 'completed', durationSeconds: 37 });
        const busy = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        await expectStatus({ carrierCallId: busy.carrierCallId, status: 'busy', sipCode: 486 });
        const unanswered = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        await expectStatus({ carrierCallId: unanswered.carrierCallId, status: 'no_answer', sipCode: 480 });
        const failed = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        await expectStatus({ carrierCallId: failed.carrierCallId, status: 'failed', sipCode: 503 });
        const canceled = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        await expectStatus({ carrierCallId: canceled.carrierCallId, status: 'canceled' });
      });

      test('handleWebhook keeps no state: another instance reads the same call-status webhook the same way (10.6)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const { carrierCallId } = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        const request = await driver.signedCallStatus({ carrierCallId, status: 'completed', durationSeconds: 12 });
        const once = await handled(carrier, request, routeToken);
        const another = await handled(await driver.bound(), request, routeToken);
        expect(another.webhook.event).toEqual(once.webhook.event);
      });

      test('hangUp ends a call the carrier dialled, before the bridge, and is idempotent (9.2, 10.4)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const { carrierCallId } = await carrier.dialAndBridge(await bridge(driver, carrier, routeToken));
        expect(await driver.callIsUp(carrierCallId)).toBe(true);
        await carrier.hangUp(carrierCallId);
        expect(await driver.callIsUp(carrierCallId)).toBe(false);
        await carrier.hangUp(carrierCallId);
        expect(await driver.callIsUp(carrierCallId)).toBe(false);
      });

      test("a dial's webhooks come signed for the account that dialled, and verify with its credential's route token only (10.1, 7.5)", async ({
        subject,
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const dialler = await driver.bound({ credential: credentials.org });
        const { carrierCallId } = await dialler.dialAndBridge(
          await bridge(driver, subject, credentials.org.routeToken),
        );
        const request = await driver.signedCallStatus({ carrierCallId, status: 'ringing' });
        expect(await subject.verifyWebhook(request, credentials.default.routeToken)).toBeNull();
        const hook = present(await subject.verifyWebhook(request, credentials.org.routeToken), 'a verified webhook');
        expect(hook.credential.id).toBe(credentials.org.id);
      });
    });

    describe('code calls (Q280)', () => {
      test('a carrier has placeCodeCall and codeCallReply both, or neither', async ({ subject: carrier }) => {
        expect(carrier.placeCodeCall === undefined).toBe(carrier.codeCallReply === undefined);
      });

      test(
        'placeCodeCall rings the number with the prompt word for word, both URLs as given, and short limits',
        async ({ subject: carrier, driver }) => {
          const codeCalls = driverMethod(driver, 'codeCalls');
          const input = await codeCallInput(driver, carrier, (await driver.credentials()).default.routeToken);
          const { carrierCallId } = await codesOn(carrier).placeCodeCall(input);
          expect(await codeCalls()).toEqual([
            {
              ...input,
              carrierCallId,
              ringSeconds: CODE_CALLS.RING_SECONDS,
              maxDurationSeconds: CODE_CALLS.MAX_DURATION_SECONDS,
            },
          ]);
          expect(await driver.callIsUp(carrierCallId)).toBe(true);
          expect((await driver.dials()).map((dial) => dial.carrierCallId)).not.toContain(carrierCallId);
          await carrier.hangUp(carrierCallId);
          expect(await driver.callIsUp(carrierCallId)).toBe(false);
        },
        'code-calls',
      );

      test(
        'placeCodeCall refuses a caller ID the account does not hold, and a line with markup, and rings nothing (Q199)',
        async ({ subject: carrier, driver }) => {
          const codeCalls = driverMethod(driver, 'codeCalls');
          const codes = codesOn(carrier);
          const input = await codeCallInput(driver, carrier, (await driver.credentials()).default.routeToken);
          for (const bad of [
            { ...input, from: '+15145550109' as E164 },
            { ...input, prompt: [{ text: 'Hello <Dial>', language: 'en' as const }] },
            { ...input, prompt: [] },
          ]) {
            expect((await vendorError(() => codes.placeCodeCall(bad))).kind).toBe('invalid_request');
          }
          expect(await codeCalls()).toEqual([]);
        },
        'code-calls',
      );

      test(
        'a keypress comes back as code.key, and codeCallReply says the lines, then hangs up or waits for a key',
        async ({ subject: carrier, driver }) => {
          const signedCodeKey = driverMethod(driver, 'signedCodeKey');
          const afterCodeKey = driverMethod(driver, 'afterCodeKey');
          const codes = codesOn(carrier);
          const { routeToken } = (await driver.credentials()).default;
          const input = await codeCallInput(driver, carrier, routeToken);
          const { carrierCallId } = await codes.placeCodeCall(input);
          const request = await signedCodeKey({ carrierCallId, key: '1' });
          expect(request.url).toBe(input.keyUrl);
          const { hook, webhook } = await handled(carrier, request, routeToken);
          expect(hook.kind).toBe('code-key');
          expect(hook.query).toEqual({ code: 'cdm_1' });
          expect(webhook.event).toEqual({ type: 'code.key', carrierCallId, key: '1' });
          expect(await carrier.verifyWebhook(tampered(request), routeToken)).toBeNull();
          const lines = [{ text: "The code is 4, 0, 7. C'est tout.", language: 'en' as const }];
          for (const keyUrl of [null, input.keyUrl]) {
            expect(await afterCodeKey(codes.codeCallReply({ lines, keyUrl }))).toEqual({ lines, keyUrl });
          }
        },
        'code-calls',
      );

      test(
        "a code call's statuses go to its status URL (10.1 `call-status`)",
        async ({ subject: carrier, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { carrierCallId } = await codesOn(carrier).placeCodeCall(
            await codeCallInput(driver, carrier, routeToken),
          );
          const request = await driver.signedCallStatus({ carrierCallId, status: 'completed', durationSeconds: 21 });
          const { hook, webhook } = await handled(carrier, request, routeToken);
          expect(hook.query).toEqual({ code: 'cdm_1' });
          expect(webhook.event).toMatchObject({ type: 'call.status', carrierCallId, status: 'completed' });
        },
        'code-calls',
      );
    });

    describe('probe calls (13.4 synthetic probe calls; Q270)', () => {
      test('a carrier has placeProbeCall and probeCallStatus both, or neither (13.4)', async ({ subject: carrier }) => {
        expect(carrier.placeProbeCall === undefined).toBe(carrier.probeCallStatus === undefined);
      });

      test(
        'placeProbeCall rings the number from a number the account holds, with the script word for word, the ring and duration limits, and no answering-machine detection (13.4)',
        async ({ subject: carrier, driver }) => {
          const probes = probesOn(carrier);
          const probeCalls = driverMethod(driver, 'probeCalls');
          const input = await probeInput(driver, (await driver.credentials()).default.routeToken);
          const { carrierCallId } = await probes.place(input);
          expect(carrierCallId.length).toBeGreaterThan(0);
          const record = present(
            (await probeCalls()).find((candidate) => candidate.carrierCallId === carrierCallId),
            'the probe call at the carrier',
          );
          expect({
            from: record.from,
            to: record.to,
            script: record.script,
            ringSeconds: record.ringSeconds,
            maxDurationSeconds: record.maxDurationSeconds,
            amd: record.amd,
          }).toEqual({
            from: input.from,
            to: PROBE_TO,
            script: PROBE_SCRIPT,
            ringSeconds: 20,
            maxDurationSeconds: 60,
            amd: false,
          });
          expect(await driver.callIsUp(carrierCallId)).toBe(true);
          // A probe isn't an Out-B dial: nothing bridges it to an engine, and no AMD webhook comes.
          expect((await driver.dials()).map((dial) => dial.carrierCallId)).not.toContain(carrierCallId);
          const second = await probes.place(input);
          expect(second.carrierCallId).not.toBe(carrierCallId);
        },
        'probe-calls',
      );

      test(
        "placeProbeCall refuses a caller ID the account neither holds nor has verified, another account's or nobody's, and rings nothing (11.3; Q199)",
        async ({ driver }) => {
          const probeCalls = driverMethod(driver, 'probeCalls');
          const credentials = await contractCredentials(driver);
          const ofOrg = await sender(driver, credentials.org.routeToken);
          const probes = probesOn(await driver.bound());
          const input = await probeInput(driver, credentials.default.routeToken);
          for (const from of [ofOrg, '+15145550109'] as const) {
            const refused = await vendorError(() => probes.place({ ...input, from }));
            expect({ from, kind: refused.kind }).toEqual({ from, kind: 'invalid_request' });
          }
          expect(await probeCalls()).toEqual([]);
        },
        'probe-calls',
      );

      test(
        'placeProbeCall refuses an input outside ProbeCallInputSchema with invalid_request, and rings nothing (13.4; PROBE_CALLS)',
        async ({ subject: carrier, driver }) => {
          const probes = probesOn(carrier);
          const probeCalls = driverMethod(driver, 'probeCalls');
          const input = await probeInput(driver, (await driver.credentials()).default.routeToken);
          const say = (text: string): ProbeStep => ({ kind: 'say', text, language: 'en' });
          const pause = (seconds: number): ProbeStep => ({ kind: 'pause', seconds });
          const invalid: Array<{ why: string; input: ProbeCallInput }> = [
            { why: 'no steps', input: { ...input, script: [] } },
            {
              why: 'too many steps',
              input: { ...input, script: Array.from({ length: PROBE_CALLS.MAX_STEPS + 1 }, () => pause(1)) },
            },
            { why: 'a pause of 0 s', input: { ...input, script: [pause(0)] } },
            { why: 'a pause too long', input: { ...input, script: [pause(PROBE_CALLS.MAX_PAUSE_SECONDS + 1)] } },
            { why: 'a pause not whole', input: { ...input, script: [pause(1.5)] } },
            { why: 'an empty line', input: { ...input, script: [say('')] } },
            { why: 'a line too long', input: { ...input, script: [say('a'.repeat(PROBE_CALLS.MAX_LINE_CHARS + 1))] } },
            { why: 'markup in a line', input: { ...input, script: [say('Hello <Hangup/>')] } },
            { why: 'an ampersand in a line', input: { ...input, script: [say('Smith & Sons')] } },
            {
              why: 'a language no probe speaks',
              input: { ...input, script: [{ kind: 'say', text: 'Hallo', language: 'de' } as unknown as ProbeStep] },
            },
            { why: 'a ring too short', input: { ...input, ringSeconds: PROBE_CALLS.MIN_RING_SECONDS - 1 } },
            { why: 'a ring too long', input: { ...input, ringSeconds: PROBE_CALLS.MAX_RING_SECONDS + 1 } },
            {
              why: 'a duration too short',
              input: { ...input, maxDurationSeconds: PROBE_CALLS.MIN_DURATION_SECONDS - 1 },
            },
            {
              why: 'a duration too long',
              input: { ...input, maxDurationSeconds: PROBE_CALLS.MAX_DURATION_SECONDS + 1 },
            },
            { why: 'a number that is not E.164', input: { ...input, to: '5145550150' as E164 } },
          ];
          for (const { why, input: bad } of invalid) {
            const refused = await vendorError(() => probes.place(bad));
            expect({ why, kind: refused.kind }).toEqual({ why, kind: 'invalid_request' });
          }
          expect(await probeCalls()).toEqual([]);
        },
        'probe-calls',
      );

      test(
        'probeCallStatus reads the status the carrier reports, the billed duration once the call is over, and the SIP code where the carrier gives one (13.4)',
        async ({ subject: carrier, driver }) => {
          const probes = probesOn(carrier);
          const settleProbeCall = driverMethod(driver, 'settleProbeCall');
          const { routeToken } = (await driver.credentials()).default;
          const answered = await probes.place(await probeInput(driver, routeToken));
          await settleProbeCall({ carrierCallId: answered.carrierCallId, status: 'ringing' });
          expect(await probes.status(answered.carrierCallId)).toMatchObject({
            status: 'ringing',
            durationSeconds: null,
          });
          await settleProbeCall({ carrierCallId: answered.carrierCallId, status: 'answered' });
          expect((await probes.status(answered.carrierCallId)).status).toBe('answered');
          expect(await driver.callIsUp(answered.carrierCallId)).toBe(true);
          await settleProbeCall({ carrierCallId: answered.carrierCallId, status: 'completed', durationSeconds: 37 });
          expect(await probes.status(answered.carrierCallId)).toMatchObject({
            status: 'completed',
            durationSeconds: 37,
          });
          expect(await driver.callIsUp(answered.carrierCallId)).toBe(false);
          for (const [status, sipCode] of [
            ['busy', 486],
            ['no_answer', 480],
            ['failed', 503],
          ] as const) {
            const { carrierCallId } = await probes.place(await probeInput(driver, routeToken));
            await settleProbeCall({ carrierCallId, status, sipCode });
            const read = await probes.status(carrierCallId);
            expect({ status: read.status, sipCodeKnown: read.sipCode === sipCode || read.sipCode === null }).toEqual({
              status,
              sipCodeKnown: true,
            });
            expect(await driver.callIsUp(carrierCallId)).toBe(false);
          }
        },
        'probe-calls',
      );

      test(
        "probeCallStatus answers not_found for another account's call and for an unknown ID (7.5)",
        async ({ driver }) => {
          const credentials = await contractCredentials(driver);
          const theirs = probesOn(await driver.bound({ credential: credentials.org }));
          const { carrierCallId } = await theirs.place(await probeInput(driver, credentials.org.routeToken));
          const ours = probesOn(await driver.bound());
          for (const id of [carrierCallId, 'no-such-call']) {
            const refused = await vendorError(() => ours.status(id));
            expect({ id, kind: refused.kind }).toEqual({ id, kind: 'not_found' });
          }
          expect((await theirs.status(carrierCallId)).status).not.toBe('completed');
        },
        'probe-calls',
      );

      test(
        'hangUp ends a probe call, ringing or answered, and is idempotent; its status is then over (13.4)',
        async ({ subject: carrier, driver }) => {
          const probes = probesOn(carrier);
          const settleProbeCall = driverMethod(driver, 'settleProbeCall');
          const { routeToken } = (await driver.credentials()).default;
          const ringing = await probes.place(await probeInput(driver, routeToken));
          await carrier.hangUp(ringing.carrierCallId);
          expect(await driver.callIsUp(ringing.carrierCallId)).toBe(false);
          expect(['canceled', 'completed']).toContain((await probes.status(ringing.carrierCallId)).status);
          const answered = await probes.place(await probeInput(driver, routeToken));
          await settleProbeCall({ carrierCallId: answered.carrierCallId, status: 'answered' });
          await carrier.hangUp(answered.carrierCallId);
          await carrier.hangUp(answered.carrierCallId);
          expect(await driver.callIsUp(answered.carrierCallId)).toBe(false);
          expect((await probes.status(answered.carrierCallId)).status).toBe('completed');
        },
        'probe-calls',
      );

      test(
        "a probe call is placed, read and hung up with the bound credential, the organization's included (7.5)",
        async ({ driver }) => {
          const credentials = await contractCredentials(driver);
          for (const through of [credentials.default, credentials.org]) {
            const carrier = await driver.bound({ credential: through });
            const probes = probesOn(carrier);
            const input = await probeInput(driver, through.routeToken);
            const made = await requestsFromNow(driver);
            const { carrierCallId } = await probes.place(input);
            await probes.status(carrierCallId);
            await carrier.hangUp(carrierCallId);
            expectAllUsed(await made(), credentialRef(through), ['placeProbeCall', 'probeCallStatus', 'hangUp']);
          }
        },
        'probe-calls',
      );
    });

    describe('webhooks (10.1, 12)', () => {
      test('verifyWebhook accepts a correctly signed webhook of every kind, with its kind, credential, event ID, query and time (10.1)', async ({
        subject: carrier,
        driver,
      }) => {
        const credentials = await driver.credentials();
        const { routeToken } = credentials.default;
        for (const kind of HOOK_KINDS) {
          const request = await driver.signedHook({ routeToken, kind });
          const hook = present(await carrier.verifyWebhook(request, routeToken), `a verified ${kind} webhook`);
          expect(hook.adapter).toBe(carrier.id);
          expect(hook.kind).toBe(kind);
          expect(hook.credential.id).toBe(credentials.default.id);
          expect(hook.eventId.length).toBeGreaterThan(0);
          expect(hook.query).toEqual(Object.fromEntries(new URL(request.url).searchParams));
          expect(hook.receivedAt).toBeInstanceOf(Date);
        }
      });

      test('verifyWebhook gives the time the vendor signed, and refuses a webhook signed well outside the replay window, before or after now; a vendor that signs no time gives null (12; VerifiedHook.signedAt)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const signs = await driver.signsWebhookTime();
        const fresh = present(
          await carrier.verifyWebhook(await driver.signedHook({ routeToken, kind: 'sms' }), routeToken),
          'a webhook sent now',
        );
        const now = fresh.receivedAt.getTime();
        const sentAt = (offset: number) => new Date(now + offset);
        if (signs) {
          expect(fresh.signedAt).toBeInstanceOf(Date);
          for (const offset of [-(REPLAY_WINDOW_MS - REPLAY_MARGIN_MS), REPLAY_WINDOW_MS - REPLAY_MARGIN_MS]) {
            const request = await driver.signedHook({ routeToken, kind: 'sms', sentAt: sentAt(offset) });
            const hook = present(await carrier.verifyWebhook(request, routeToken), 'a webhook inside the window');
            const signedAt = present(hook.signedAt, 'the time the vendor signed').getTime();
            expect(Math.abs(signedAt - (now + offset))).toBeLessThan(SECOND_MS);
          }
          for (const offset of [-(REPLAY_WINDOW_MS + REPLAY_MARGIN_MS), REPLAY_WINDOW_MS + REPLAY_MARGIN_MS]) {
            const request = await driver.signedHook({ routeToken, kind: 'sms', sentAt: sentAt(offset) });
            expect(await carrier.verifyWebhook(request, routeToken)).toBeNull();
          }
        } else {
          // Nothing in the request says when it was sent: event-ID de-duplication alone applies.
          expect(fresh.signedAt).toBeNull();
          for (const offset of [-(REPLAY_WINDOW_MS + REPLAY_MARGIN_MS), REPLAY_WINDOW_MS + REPLAY_MARGIN_MS]) {
            const request = await driver.signedHook({ routeToken, kind: 'sms', sentAt: sentAt(offset) });
            const hook = present(await carrier.verifyWebhook(request, routeToken), 'a webhook with no signed time');
            expect(hook.signedAt).toBeNull();
          }
        }
      });

      test(
        'the replay window includes its edges: a webhook signed exactly REPLAY_WINDOW_MS before or after now verifies, a second more does not (12)',
        async ({ subject: carrier, driver }) => {
          const now = (await driverMethod(driver, 'now')()).getTime();
          const { routeToken } = (await driver.credentials()).default;
          const signs = await driver.signsWebhookTime();
          // The whole seconds nearest the edges, inside the window: what a vendor that signs seconds can sign.
          const earliest = Math.ceil((now - REPLAY_WINDOW_MS) / SECOND_MS) * SECOND_MS;
          const latest = Math.floor((now + REPLAY_WINDOW_MS) / SECOND_MS) * SECOND_MS;
          for (const at of [earliest, latest]) {
            const request = await driver.signedHook({ routeToken, kind: 'sms', sentAt: new Date(at) });
            const hook = present(await carrier.verifyWebhook(request, routeToken), 'a webhook on the edge');
            expect(hook.signedAt?.getTime() ?? null).toBe(signs ? at : null);
          }
          for (const at of [earliest - SECOND_MS, latest + SECOND_MS]) {
            const request = await driver.signedHook({ routeToken, kind: 'sms', sentAt: new Date(at) });
            const hook = await carrier.verifyWebhook(request, routeToken);
            if (signs) expect(hook).toBeNull();
            else expect(present(hook, 'a webhook with no signed time').signedAt).toBeNull();
          }
        },
        'clock',
      );

      test('verifyWebhook returns null when the body was changed after signing (10.1)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        for (const kind of HOOK_KINDS) {
          const request = await driver.signedHook({ routeToken, kind });
          expect(await carrier.verifyWebhook(tampered(request), routeToken)).toBeNull();
        }
      });

      test('verifyWebhook returns null for a webhook that carries no signature (10.1)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        for (const kind of HOOK_KINDS) {
          const request = await driver.signedHook({ routeToken, kind });
          expect(await carrier.verifyWebhook(unsigned(request), routeToken)).toBeNull();
        }
      });

      test('verifyWebhook returns null for a route token that names no credential (10.1)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const request = await driver.signedHook({ routeToken, kind: 'sms' });
        expect(await carrier.verifyWebhook(request, `unknown-${routeToken}`)).toBeNull();
      });

      test('verifyWebhook checks the signature with the secret of the credential the route token names (10.1)', async ({
        subject: carrier,
        driver,
      }) => {
        const credentials = await driver.credentials();
        const request = await driver.signedHook({ routeToken: credentials.default.routeToken, kind: 'sms' });
        expect(await carrier.verifyWebhook(request, credentials.org.routeToken)).toBeNull();
        const own = await driver.signedHook({ routeToken: credentials.org.routeToken, kind: 'sms' });
        const hook = present(await carrier.verifyWebhook(own, credentials.org.routeToken), 'a verified webhook');
        expect(hook.credential.id).toBe(credentials.org.id);
      });

      test('verifyWebhook returns null for a credential with no webhook secret yet, even signed with an empty key: it never checks with one (7.5 Webhooks; Q2, Q3, Q5)', async ({
        subject: carrier,
        driver,
      }) => {
        const credentials = await driver.credentials();
        // Only a credential type whose webhook secret is optional can lack one: Twilio's auth token always signs.
        if (!('webhookSecret' in credentials.default)) {
          expect(credentials.withoutWebhookSecret).toBeNull();
          return;
        }
        const credential = present(credentials.withoutWebhookSecret, 'a credential with no webhook secret');
        expect(credential.vendor).toBe(carrier.vendor);
        expect('webhookSecret' in credential && credential.webhookSecret === null).toBe(true);
        const { routeToken } = credential;
        for (const kind of HOOK_KINDS) {
          const request = await driver.signedHook({ routeToken, kind });
          expect({ kind, hook: await carrier.verifyWebhook(request, routeToken) }).toEqual({ kind, hook: null });
          expect({ kind, hook: await carrier.verifyWebhook(unsigned(request), routeToken) }).toEqual({
            kind,
            hook: null,
          });
          // Nor with another credential's secret, such as the operator's: the route token names this one (10.1).
          const other = await driver.signedHook({ routeToken: credentials.default.routeToken, kind });
          expect({ kind, hook: await carrier.verifyWebhook(other, routeToken) }).toEqual({ kind, hook: null });
        }
      });

      test('verifyWebhook uses the credential the route token names, whatever the instance is bound to (10.1, Q4)', async ({
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const bindings: Array<CredentialBinding | undefined> = [
          { orgId: credentials.orgId },
          { credential: credentials.default },
          { credential: credentials.org },
          undefined,
        ];
        for (const binding of bindings) {
          const carrier = await driver.bound(binding);
          for (const credential of [credentials.default, credentials.org]) {
            const request = await driver.signedHook({ routeToken: credential.routeToken, kind: 'call-status' });
            const hook = present(await carrier.verifyWebhook(request, credential.routeToken), 'a verified webhook');
            expect(hook.credential.id).toBe(credential.id);
          }
        }
      });

      test('a redelivered webhook verifies again with the same event ID, and each webhook has its own (10.1)', async ({
        subject: carrier,
        driver,
      }) => {
        const { routeToken } = (await driver.credentials()).default;
        const first = await driver.signedHook({ routeToken, kind: 'call-status' });
        const once = present(await carrier.verifyWebhook(first, routeToken), 'a verified webhook');
        const again = present(await carrier.verifyWebhook(first, routeToken), 'a redelivered webhook');
        expect(again.eventId).toBe(once.eventId);
        const second = await driver.signedHook({ routeToken, kind: 'call-status' });
        const other = present(await carrier.verifyWebhook(second, routeToken), 'another webhook');
        expect(other.eventId).not.toBe(once.eventId);
      });
    });

    describe('credentials and binding (7.5, Q4)', () => {
      test("requests use the bound credential: the organization's current one, exactly the one given, or the default (Q4, 7.5)", async ({
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const cases: Array<{ binding: CredentialBinding | undefined; through: Credential }> = [
          { binding: { orgId: credentials.orgId }, through: credentials.org },
          { binding: { credential: credentials.org }, through: credentials.org },
          { binding: { credential: credentials.default }, through: credentials.default },
          { binding: undefined, through: credentials.default },
        ];
        for (const { binding, through } of cases) {
          const carrier = await driver.bound(binding);
          const from = await sender(driver, through.routeToken);
          const made = await requestsFromNow(driver);
          await carrier.searchNumbers({ country: 'CA' });
          await carrier.sendText({ from, to: CALLER, body: 'Your code is 4321.' });
          expectAllUsed(await made(), credentialRef(through), ['searchNumbers', 'sendText']);
        }
      });

      test('a dialled call is hung up with the credential it was dialled with, at that version, after the organization saves a new key (7.5 Per call; 9.2)', async ({
        subject,
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const dialler = await driver.bound({ orgId: credentials.orgId });
        const input = await bridge(driver, subject, credentials.org.routeToken);
        const made = await requestsFromNow(driver);
        const { carrierCallId } = await dialler.dialAndBridge(input);
        const saved = await driver.saveNewKey();
        expect(saved.id).toBe(credentials.org.id);
        expect(saved.version).toBeGreaterThan(credentials.org.version);
        // The dialer binds to the leg's own credential, read back at its version (7.5 "Per call").
        await (await driver.bound({ credential: credentials.org })).hangUp(carrierCallId);
        expectAllUsed(await made(), credentialRef(credentials.org), ['dialAndBridge', 'hangUp']);
        expect(await driver.callIsUp(carrierCallId)).toBe(false);
        // New work for the organization takes the new key (7.5 "Cache").
        const madeNext = await requestsFromNow(driver);
        await dialler.sendText({ from: input.from, to: CALLER, body: 'Your code is 4321.' });
        expectAllUsed(await madeNext(), credentialRef(saved), ['sendText']);
      });

      test('handleWebhook makes any request with the credential of the webhook it reads (7.5, 10.1)', async ({
        subject,
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        const dialler = await driver.bound({ credential: credentials.org });
        const { carrierCallId } = await dialler.dialAndBridge(
          await bridge(driver, subject, credentials.org.routeToken),
        );
        const request = await driver.signedAmd({ carrierCallId, result: 'human' });
        const hook = present(await subject.verifyWebhook(request, credentials.org.routeToken), 'a verified webhook');
        const made = await requestsFromNow(driver);
        await subject.handleWebhook(hook);
        expectAllUsed(await made(), credentialRef(hook.credential), []);
      });

      test('check resolves for a credential the vendor takes, and throws a VendorError auth for one it refuses (7.5 Validation, 13.4)', async ({
        subject: carrier,
        driver,
      }) => {
        const credentials = await driver.credentials();
        await carrier.check(credentials.default);
        await carrier.check(credentials.org);
        await driver.refuseCredential(credentials.org);
        const refused = await vendorError(() => carrier.check(credentials.org));
        expect(refused.kind).toBe('auth');
        expect(refused.adapter).toBe(carrier.id);
        await carrier.check(credentials.default);
      });

      test('check uses the credential it is given, whatever the instance is bound to (7.5 Validation)', async ({
        driver,
      }) => {
        const credentials = await contractCredentials(driver);
        await driver.refuseCredential(credentials.default);
        const boundToDefault = await driver.bound({ credential: credentials.default });
        const madeWithOrg = await requestsFromNow(driver);
        await boundToDefault.check(credentials.org);
        expectAllUsed(await madeWithOrg(), credentialRef(credentials.org), ['check']);
        const boundToOrg = await driver.bound({ orgId: credentials.orgId });
        const madeWithDefault = await requestsFromNow(driver);
        expect((await vendorError(() => boundToOrg.check(credentials.default))).kind).toBe('auth');
        expectAllUsed(await madeWithDefault(), credentialRef(credentials.default), ['check']);
      });
    });

    describe('vendor failures (7.3)', () => {
      for (const point of CARRIER_FAILURE_POINTS) {
        const features: [CarrierFeature, ...CarrierFeature[]] =
          point === 'registerOutboundNumber'
            ? ['failures', 'outbound-registration']
            : point === 'placeProbeCall' || point === 'probeCallStatus'
              ? ['failures', 'probe-calls']
              : point === 'placeCodeCall'
                ? ['failures', 'code-calls']
                : ['failures'];
        test(
          `${point} throws a VendorError with the failure's kind and the carrier's id (7.3)`,
          async ({ subject: carrier, driver }) => {
            const failNext = driverMethod(driver, 'failNext');
            for (const [index, kind] of VENDOR_FAILURE_KINDS.entries()) {
              const attempt = await attemptAt(carrier, driver, point, index);
              if (!(await failNext(point, kind))) {
                // The method makes no vendor request on this carrier, so there is nothing to fail: check it makes none.
                const made = await requestsFromNow(driver);
                await attempt();
                expect(await made()).toEqual([]);
                return;
              }
              const error = await vendorError(attempt);
              expect(error.kind).toBe(kind);
              expect(error.adapter).toBe(carrier.id);
            }
          },
          neededFeature(options.skip, features),
        );
      }

      test(
        'check resolves again once the vendor recovers, after a failure of any kind: it keeps no failure (7.3, "one probe is allowed through"; Q80)',
        async ({ subject: carrier, driver }) => {
          const failNext = driverMethod(driver, 'failNext');
          const credential = (await driver.credentials()).default;
          for (const kind of VENDOR_FAILURE_KINDS) {
            // check proves the credential works, so it always asks the vendor (7.5 Validation, 13.4).
            expect({ kind, planned: await failNext('check', kind) }).toEqual({ kind, planned: true });
            expect({ kind, failed: (await vendorError(() => carrier.check(credential))).kind }).toEqual({
              kind,
              failed: kind,
            });
            await carrier.check(credential);
          }
        },
        'failures',
      );
    });
  });
}
