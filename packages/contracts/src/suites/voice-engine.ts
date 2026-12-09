// The VoiceEngine contract suite (10.6). The engine adapters run it against their own HTTP-level
// vendor fakes (W1-OA for GPT-Live, W3-UV for Ultravox, W3-EL for ElevenLabs); FakeVoiceEngine runs
// it against itself in test/voice-engine.test.ts. Each test states one rule of the interface, with its
// design section.
//
// The suite uses only the interface and a driver. The driver is the engine's vendor side and the
// credentials around it: it does what the interface can't express (sign a webhook, emit an engine
// event, end a call, save a new key, refuse a key) and reads back what the engine received and which
// credential each request used. `options.create()` returns a fresh SuiteInstance for every test
// (instance.ts): the engine as the adapter lookup returns it with no binding, so on the operator's
// default credential (Q4), and the driver of its vendor side.
//
// Optional features (VoiceEngineFeature): driver methods an implementation may not be able to give,
// such as setting the clock or failing the next request. One that can't lists the feature in
// `options.skip`, and its tests are reported as skipped. An engine's capabilities (`can`) are not
// features: each test of an optional method checks that the engine has it exactly where `can` says,
// and exercises it there.
//
//   voiceEngineContract('gpt-live', {
//     create: () => {
//       const vendor = new OpenAiVendorFake();
//       const engine = createGptLive({ fetch: vendor.fetch, credentials: vendor.resolver, now: vendor.now });
//       return { subject: engine, driver: vendor.driverFor(engine) };
//     },
//     skip: ['pending-recording'], // a vendor fake that can't hold a recording back
//   });

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallTaskId, E164, OrgId } from '../common.ts';
import { INBOUND_WEBHOOKS, PLAN_CALL_LIMIT_SECONDS, SIP_REJECT_STATUS } from '../constants.ts';
import type { Credential, CredentialRef } from '../vendors/credentials.ts';
import { CREDENTIAL_VENDORS, credentialRef, Secret } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';
import { isVendorError, VENDOR_FAILURE_KINDS, VendorError } from '../vendors/errors.ts';
import type { RawRequest, VerifiedHook, WebhookResponse } from '../vendors/http.ts';
import type {
  EngineCapabilities,
  EngineRecording,
  IncomingCall,
  LiveSession,
  PlaceCallInput,
  RecordingState,
  SessionPlan,
  TerminationRef,
  VoiceEngine,
  VoiceEvent,
  WebhookVoiceEvents,
} from '../vendors/voice-engine.ts';
import {
  FixtureFormatSchema,
  inboundNotice,
  VENDOR_STORES_CONVERSATION_DEFAULT,
  VoiceEventSchema,
  WebhookVoiceEventsSchema,
} from '../vendors/voice-engine.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

// The driver ---------------------------------------------------------------------------------------

type Awaitable<T> = T | Promise<T>;

/** A VoiceEvent as the vendor side emits it: the engine gives it its `id` and `at` (10.6). */
export type VoiceEventInput = VoiceEvent extends infer E
  ? E extends VoiceEvent
    ? Omit<E, 'id' | 'at'>
    : never
  : never;

/** What a followed session sent the engine (10.2, the sideband's "Out" messages or the engine's equivalent). */
export type VoiceEngineSessionInput =
  /** `session.instructions.append`: greeting nudge, limit warning, wrap-up, PIN outcome. */
  | { kind: 'instruction'; text: string }
  /** `session.output_audio.fixture.play`: a recorded greeting or outbound opening. */
  | { kind: 'fixture'; url: string }
  /** `session.commentary.append`: the answer to a client-delegation question. */
  | { kind: 'answer'; delegationId: string; text: string };

/** What the engine received of a SessionPlan, read back from the vendor side (9.1 steps 4 and 3b; 10.2). */
export interface VoiceEngineReceivedPlan {
  instructions: string;
  /**
   * What the engine was told to say first, as sent: the platform's notice where the plan has one, then
   * the greeting or first message (IN-1; GreetingPlan). On GPT-Live it is inside the "Start the
   * conversation now" input (10.2).
   */
  greeting: string;
  /**
   * Whether the vendor was told it may keep a copy of the conversation: `store` on GPT-Live (10.2), or
   * the vendor's equivalent (SessionPlan.vendorStoresConversation; 12, 18).
   */
  store: boolean;
  voice: string;
  /** The call token the engine's tool calls carry (6.3, 10.3). */
  callToken: string;
  /** The tools the session may call (10.3). */
  allowedTools: readonly string[];
  /**
   * Where the engine's model calls our tool server (4.3, 10.3): `{edgeUrl}/mcp` once for MCP, or
   * `{edgeUrl}/tools/{name}` for each allowed tool for HTTPS tools.
   */
  toolUrls: readonly string[];
}

/** A new incoming call, announced by a signed webhook (10.1; 9.1 step 2). */
export interface VoiceEngineIncomingCallInput {
  /**
   * Names the credential whose secret signs the webhook (10.1). For a credential with no webhook
   * secret yet, the driver signs with an empty key, as anyone could (VoiceEngineContractCredentials).
   */
  routeToken: string;
  /** The caller as the engine received it: E.164, or text such as `anonymous`. On an Out-B bridge, the bridge leg's caller ID. */
  from: string;
  /**
   * The dialled number; null for a call the carrier sent to the engine's SIP address itself, whose To
   * holds no number, as it sends an Out-B bridge (9.2 step 2).
   */
  to: E164 | null;
  /** Sent as the `X-DR-Task` SIP header: the call is an Out-B bridge for this task (9.2), and `to` is null. */
  taskId?: CallTaskId;
  /** The provider's event ID (10.1). The vendor side makes a fresh one when absent. */
  eventId?: string;
  /**
   * When the vendor signs the webhook, which its signature covers (VerifiedHook.signedAt; 12 replay
   * window). Default: now, by the clock the engine checks webhooks against.
   */
  signedAt?: Date;
}

/** A signed incoming-call webhook and the call it announces (10.1; 9.1 step 2). */
export interface VoiceEngineSignedCall {
  /** The webhook exactly as the edge receives it. */
  request: RawRequest;
  /** The engine's ID for the new call, as parseIncoming reads it. */
  engineCallId: string;
}

/** Call events an engine sends by webhook (10.1: Ultravox call events, ElevenLabs post-call), for the driver to sign. */
export interface VoiceEngineEventsHookInput {
  /** Names the credential whose secret signs the webhook (10.1). */
  routeToken: string;
  engineCallId: string;
  /** In order. The vendor side gives each its provider event ID and a time. */
  events: readonly VoiceEventInput[];
  /**
   * When the vendor signs the webhook, which its signature covers (VerifiedHook.signedAt; 12 replay
   * window). Default: now, by the clock the engine checks webhooks against.
   */
  signedAt?: Date;
}

/** A webhook that is neither an incoming call nor call events, such as a ping, for the driver to sign (10.1). */
export interface VoiceEngineOtherHookInput {
  /** Names the credential whose secret signs the webhook (10.1). */
  routeToken: string;
  /**
   * When the vendor signs the webhook, which its signature covers (VerifiedHook.signedAt; 12 replay
   * window). Default: now, by the clock the engine checks webhooks against.
   */
  signedAt?: Date;
}

/** An Out-A call as the vendor side saw it (4.2). */
export interface VoiceEngineDialledCall {
  to: E164;
  from: E164;
  /** The carrier termination the engine dialled through (TerminationRef.uri). */
  terminationUri: string;
  /** The SIP digest credentials the engine presented to the termination (TerminationRef.auth; NF-7). */
  auth: { username: string; password: string };
}

/** A recording the vendor side keeps for a call (10.2 content; EngineRecording). */
export interface VoiceEngineRecordingInput {
  bytes: Uint8Array;
  /** The type the engine declares, such as `audio/wav`. */
  contentType: string;
}

/** How a call ends at the engine: the `ended` event and the recording it keeps (10.2, 10.6). */
export interface VoiceEngineCallEnd {
  /** The `ended` event's reason. */
  reason?: string;
  /** The recording the engine keeps: this one, null for none, or absent for the vendor side's default. */
  recording?: VoiceEngineRecordingInput | null;
}

/**
 * The methods that may make a request to the engine's vendor: each request is logged with the
 * credential it used (7.5), and the driver can make the next one fail (7.3).
 */
export type VoiceEngineFailurePoint =
  | 'answer'
  | 'reject'
  | 'placeCall'
  | 'follow'
  | 'hangUp'
  | 'transfer'
  | 'recording'
  | 'sipUri'
  | 'check'
  | 'prepare'
  | 'renderClip'
  | 'instruct'
  | 'playFixture'
  | 'answerQuestion';

/** Every failure point (7.3), in the order the suite tests them. */
export const VOICE_ENGINE_FAILURE_POINTS: readonly VoiceEngineFailurePoint[] = [
  'answer',
  'reject',
  'placeCall',
  'follow',
  'hangUp',
  'transfer',
  'recording',
  'sipUri',
  'check',
  'prepare',
  'renderClip',
  'instruct',
  'playFixture',
  'answerQuestion',
];

/** One request the engine made to its vendor, as the vendor side saw it (7.5 "Per call"). */
export interface VoiceEngineVendorRequest {
  /** The VoiceEngine or LiveSession method that made it. */
  method: VoiceEngineFailurePoint;
  /** The credential it was made with, by ID and version: the vendor side tells versions apart by their keys. */
  credential: CredentialRef;
}

/**
 * The credentials a telephony driver sets up (7.5), of the subject's vendor, with different keys,
 * webhook secrets and route tokens (10.1). The subject's CredentialResolver holds both:
 * `credentialFor(org.orgId, vendor)` returns `org`, `byId` either, and `byRouteToken` each by its token.
 */
export interface TelephonyContractCredentials {
  /** The operator's default: source `default`, orgId null (7.5). */
  default: Credential;
  /** One organization's own credential: source `org`, at its current version (7.5). */
  org: Credential;
}

/** The credentials a voice engine driver sets up (7.5): TelephonyContractCredentials, and one with no webhook secret yet. */
export interface VoiceEngineContractCredentials extends TelephonyContractCredentials {
  /**
   * An organization's credential whose webhook secret the owner hasn't pasted yet (`webhookSecret`
   * null; 7.5 "Webhooks", QUESTIONS.md Q5), with its own route token. It stays `unverified`, so
   * `credentialFor` never returns it, but `byRouteToken` does. The driver signs its webhooks with an
   * empty key, as a forger could.
   */
  withoutWebhookSecret: Credential;
}

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs driver methods
 * an implementation may not be able to give; one that can't lists the feature in `skip`.
 * - `clock`: `setNow`, to test the replay window's exact edges and the times a verified webhook
 *   carries (12; VerifiedHook.signedAt, receivedAt). Without it, the suite checks the window with a
 *   margin of a minute (QUESTIONS.md Q2).
 * - `failures`: `failNext`, to test how each method reports a vendor failure (7.3), the reject that
 *   passes a call on after a failed answer (AnswerResult; 6.2, 7.1), and that check resolves again
 *   once the vendor recovers (Q80).
 * - `pending-recording`: `holdRecording` and `releaseRecording`, to test a recording the engine is
 *   still preparing (RecordingState `pending`; Q12).
 */
export type VoiceEngineFeature = 'clock' | 'failures' | 'pending-recording';

/**
 * The engine's vendor side and the credentials around it (7.5, 10.2, 10.6), for what the VoiceEngine
 * interface can't express. An adapter implements it over its HTTP-level vendor fake and its test
 * resolver; FakeVoiceEngine implements all of it but the credential store and the clock. Optional
 * methods belong to a VoiceEngineFeature. Commands may return a promise, which the suite awaits; their
 * results are not used unless documented.
 */
export interface VoiceEngineDriver {
  /** The credentials the engine's resolver holds now, each at its current version (7.5). */
  credentials(): Awaitable<VoiceEngineContractCredentials>;
  /**
   * The subject as the adapter lookup returns it for this binding (Q4, CredentialBinding), over the
   * same vendor side: bound to the organization, to exactly one credential, or to nothing (the default).
   */
  bound(binding?: CredentialBinding): Awaitable<VoiceEngine>;
  /**
   * The organization saves a new key (7.5): its credential's next version, with a new key and the
   * same route token, which `credentialFor` and `byRouteToken` return from now on. The vendor still
   * takes the old key, as a call in progress keeps it (7.5 "Per call"). Returns the new version.
   */
  saveNewKey(): Awaitable<Credential>;
  /** The vendor refuses this credential, at this version, from now on: every request made with it fails as a 401. */
  refuseCredential(credential: Credential): unknown;
  /** Every request the engine made to its vendor, oldest first, with the credential it used (7.5). */
  requests(): Awaitable<readonly VoiceEngineVendorRequest[]>;
  /** The SIP address at which the vendor takes calls for this credential's account (VoiceEngine.sipUri; 7.1, 7.5, 9.2). */
  sipUriOf(credential: Credential): Awaitable<string>;
  /** A correctly signed webhook announcing a new incoming call (10.1), signed at `input.signedAt`, or now. */
  signedIncomingCall(input: VoiceEngineIncomingCallInput): Promise<VoiceEngineSignedCall>;
  /**
   * A correctly signed webhook that is neither an incoming call nor call events, such as a ping,
   * signed at `input.signedAt`, or now.
   */
  signedOtherHook(input: VoiceEngineOtherHookInput): Promise<RawRequest>;
  /**
   * A correctly signed webhook carrying these call events (10.1: Ultravox call events, ElevenLabs
   * post-call), signed at `input.signedAt`, or now; null where the engine sends no call events by
   * webhook: GPT-Live streams them on its sideband, which `follow` reads (10.2).
   */
  signedEventsHook(input: VoiceEngineEventsHookInput): Promise<RawRequest | null>;
  /** Emits an engine event on a call, to every session following it. */
  emit(engineCallId: string, event: VoiceEventInput): unknown;
  /** Ends the call at the engine: followers get an `ended` event and their sessions close. */
  endCall(engineCallId: string, end?: VoiceEngineCallEnd): unknown;
  /** Drops the event channel of every session following the call; the call itself carries on (9.3). */
  loseChannel(engineCallId: string): unknown;
  /**
   * What the engine received of the call's plan: from the accept or create request (GPT-Live, Out-A),
   * or from the webhook response the edge sent back (Ultravox and ElevenLabs inbound, 9.1 step 3b).
   * The suite passes that response for inbound calls and null for outbound ones.
   */
  receivedPlan(
    engineCallId: string,
    webhookResponse: WebhookResponse | null,
  ): Awaitable<VoiceEngineReceivedPlan | null>;
  /** What sessions following the call sent the engine, oldest first. */
  sessionInputs(engineCallId: string): Awaitable<readonly VoiceEngineSessionInput[]>;
  /**
   * The SIP status the call was rejected with, or null (IN-7): from the engine's own reject request,
   * or from the webhook response the edge sent back, which the suite passes (9.1 step 3b).
   */
  rejectedWith(engineCallId: string, webhookResponse: WebhookResponse): Awaitable<number | null>;
  /** The tel: URIs the call was transferred to, oldest first (9.1). */
  transfersOf(engineCallId: string): Awaitable<readonly string[]>;
  /** What placeCall dialled, or null when the engine placed no such call (Out-A). */
  dialledCall(engineCallId: string): Awaitable<VoiceEngineDialledCall | null>;
  /** Whether the call is still up at the engine: ringing, or connected and not ended. */
  callIsUp(engineCallId: string): Awaitable<boolean>;
  /**
   * Feature `clock`: sets the time the engine and its vendor side are at. The vendor signs webhooks
   * at it from now on, unless told another time (the `signedAt` of signedIncomingCall,
   * signedOtherHook and signedEventsHook), and the engine checks them against it (12 replay window).
   */
  setNow?(at: Date): unknown;
  /**
   * Feature `failures`: makes the next vendor request of this method fail with this kind, as the
   * vendor really answers it (7.3): `quota` in the form the vendor sends it, such as a 402, a 429
   * whose body names the quota as OpenAI's `insufficient_quota` does, or another status whose body
   * says so (QUESTIONS.md Q6, Q80, Q194), so an adapter that reads every 429 as `rate_limited` fails;
   * `rate_limited` as a plain 429. Returns false, and changes nothing, when the method makes no
   * vendor request on this engine (`answer` on an engine that takes the plan in its webhook's
   * response); the suite then checks that it makes none.
   */
  failNext?(point: VoiceEngineFailurePoint, kind: VendorFailureKind): Awaitable<boolean>;
  /**
   * Feature `pending-recording`: from now on the vendor side answers requests for the call's
   * recording as still being prepared, with this retry hint where the engine gives one (such as a
   * Retry-After) or none, until releaseRecording.
   */
  holdRecording?(engineCallId: string, retryAfterMs: number | null): unknown;
  /** Feature `pending-recording`: the vendor side serves the call's recording as endCall left it. */
  releaseRecording?(engineCallId: string): unknown;
}

/** How voiceEngineContract (10.6) reaches the engine under test, and the features it can't support. */
export interface VoiceEngineContractOptions extends SkipOption<VoiceEngineFeature> {
  /** A fresh engine, unbound (the operator's default credential), and the driver of its vendor side, for every test. */
  create: CreateInstance<VoiceEngine, VoiceEngineDriver>;
}

// Fixtures -----------------------------------------------------------------------------------------
// Numbers are fictional: 555-0100 to 555-0199 are reserved for fiction in North America.

const EDGE_URL = 'https://edge.example.test';
const ORG_NUMBER: E164 = '+15145550100';
const CALLER: E164 = '+15145550142';
const CALLEE: E164 = '+15145550143';
const TRANSFER_TO = 'tel:+15145550199';
const TASK_ID: CallTaskId = 'task_contract_1';
const FIXTURE_URL = `${EDGE_URL}/fixtures/greeting.wav`;
const TRUNK: TerminationRef = {
  carrier: 'twilio',
  uri: 'sips:contract-termination.example.test:5061',
  auth: { username: 'contract-termination', password: new Secret('contract-termination-password') },
};
const RECORDING: VoiceEngineRecordingInput = {
  bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x02, 0x03, 0xfd, 0xfe, 0xff]),
  contentType: 'audio/wav',
};
const EVENTS: readonly VoiceEventInput[] = [
  { type: 'said', who: 'caller', text: 'Hello?', final: true },
  { type: 'said', who: 'agent', text: 'Hello, Contract Dental. How can I help?', final: true },
  { type: 'usage', billedSeconds: 42 },
  { type: 'ended', reason: 'caller hung up' },
];
/** Keypad keys, one per `key` event (IN-5). */
const KEYS: readonly string[] = ['4', '2', '*', '#'];
const ORGANIZATION_NAME = 'Contract Dental';
/** An organization's own inbound greeting, which says neither that it is an AI nor that the call is recorded (10.4). */
const INBOUND_GREETING = 'Thanks for calling Contract Dental. How can I help?';
/** The outbound opening (9.2 "Opening"): a plan's greeting on outbound calls, and a clip to render. */
const OPENING =
  'Hello, this is the automated assistant for Contract Dental. This call is recorded. Am I speaking with Jane?';
/** Friday 4 December 2026, 14:00 in Toronto: a whole second, as vendors sign in seconds. */
const SIGNED_AT_MS = Date.UTC(2026, 11, 4, 19, 0, 0);
/** Vendors sign whole seconds. */
const SECOND_MS = 1_000;
/** Well inside or outside the replay window, whatever the clocks do while a test runs (QUESTIONS.md Q2). */
const REPLAY_MARGIN_MS = 60_000;
const BOOLEAN_CAPABILITIES: ReadonlyArray<Exclude<keyof EngineCapabilities, 'fixtureFormat'>> = [
  'outboundSip',
  'fixtures',
  'keypadEvents',
  'sideband',
  'clientDelegation',
];
const TEST_OPTIONS = { timeout: 10_000 };

type FailedInput = Extract<VoiceEventInput, { type: 'failed' }>;

/** VoiceEvent `failed` (9.2, OUT-4): 486, 600 and 603 are busy. */
const BUSY_SIP_CODES: readonly number[] = [486, 600, 603];
/** VoiceEvent `failed` (9.2, OUT-4): 408, 480 and 487 are no answer. */
const NO_ANSWER_SIP_CODES: readonly number[] = [408, 480, 487];

function failed(phase: FailedInput['phase'], sipCode: number | null): FailedInput {
  return { type: 'failed', phase, sipCode };
}

/** Failures as the vendor side reports them: every busy and no-answer code, two other codes, and none. */
const FAILURES: readonly FailedInput[] = [
  ...BUSY_SIP_CODES.map((sipCode) => failed('ringing', sipCode)),
  ...NO_ANSWER_SIP_CODES.map((sipCode) => failed('ringing', sipCode)),
  failed('pre_ring', 503),
  failed('pre_ring', 404),
  failed('after_answer', null),
];

/**
 * A complete SessionPlan for contract tests (9.1 step 4, 10.2), as call setup builds it: the
 * instructions carry the date with its day of the week, the time and the time zone at the
 * organization (10.3; Q22). Exported for the other telephony suites and for tests.
 */
export function contractSessionPlan(overrides: Partial<SessionPlan> = {}): SessionPlan {
  const direction = overrides.direction ?? 'inbound';
  return {
    orgId: 'org_contract',
    agentId: 'agt_contract',
    callId: 'call_contract',
    direction,
    instructions:
      'You are the agent of Contract Dental. It is Friday 4 December 2026, 14:00, in America/Toronto. ' +
      'Answer from the facts below, and book appointments.',
    greeting: {
      notice: direction === 'inbound' ? inboundNotice(ORGANIZATION_NAME, 'en') : null,
      text: direction === 'inbound' ? INBOUND_GREETING : OPENING,
      fixtureUrl: null,
    },
    voice: 'contract-voice',
    language: 'en',
    tools: {
      edgeUrl: EDGE_URL,
      callToken: 'call-token-contract',
      allowedTools: ['getOrgHours', 'takeMessage', 'endCall'],
    },
    delegation: 'responses',
    vendorStoresConversation: VENDOR_STORES_CONVERSATION_DEFAULT,
    maxDurationSeconds: PLAN_CALL_LIMIT_SECONDS,
    ...overrides,
  };
}

// Helpers ------------------------------------------------------------------------------------------

type Instance = SuiteInstance<VoiceEngine, VoiceEngineDriver>;

/** The driver's credentials and the organization they belong to. */
interface ContractCredentials extends VoiceEngineContractCredentials {
  orgId: OrgId;
}

async function contractCredentials(driver: VoiceEngineDriver): Promise<ContractCredentials> {
  const credentials = await driver.credentials();
  return { ...credentials, orgId: present(credentials.org.orgId, "the organization credential's orgId") };
}

function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}, got ${String(value)}`);
  return value;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits for something the engine delivers asynchronously, such as a socket message. */
async function eventually(check: () => Awaitable<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await pause(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A promise that must settle soon, such as LiveSession.closed. */
async function settled<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 2_000);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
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

async function readAll(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const bytes: number[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return bytes;
    bytes.push(...value);
  }
}

function saidTexts(events: readonly VoiceEvent[]): string[] {
  const texts: string[] = [];
  for (const event of events) if (event.type === 'said') texts.push(event.text);
  return texts;
}

function keysOf(events: readonly VoiceEvent[]): string[] {
  return events.flatMap((event) => (event.type === 'key' ? [event.key] : []));
}

/** The events without the `id` and `at` the vendor side stamped on them. */
function unstamped(events: readonly VoiceEvent[]): Array<Record<string, unknown>> {
  return events.map((event) =>
    Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'id' && key !== 'at')),
  );
}

/** Why the value is not a VoiceEvent, or null when it is one (VoiceEventSchema). */
function voiceEventProblem(event: unknown): string | null {
  const parsed = VoiceEventSchema.safeParse(event);
  return parsed.success ? null : `${JSON.stringify(event)}: ${parsed.error.message}`;
}

/** What parseEvents returned parses as WebhookVoiceEvents, so call setup can store it and the runner read it back (10.1). */
function expectWebhookEvents(parsed: WebhookVoiceEvents): void {
  const result = WebhookVoiceEventsSchema.safeParse(parsed);
  expect(result.success ? null : result.error.message).toBeNull();
}

/** The SIP codes an engine may deliver for a failure its vendor reported with `sipCode` (VoiceEvent `failed`). */
function acceptedSipCodes(sipCode: number | null): Array<number | null> {
  if (sipCode === null) return [null];
  // An engine that gives no SIP code maps its own busy and no-answer signals to 486 and 480, or leaves null.
  if (BUSY_SIP_CODES.includes(sipCode)) return [sipCode, 486, null];
  if (NO_ANSWER_SIP_CODES.includes(sipCode)) return [sipCode, 480, null];
  return [sipCode, null];
}

/** The delivered failures are the reported ones, in order: the same phase, and a SIP code of the same class or null. */
function expectFailures(delivered: readonly VoiceEvent[], reported: readonly FailedInput[]): void {
  const failures = delivered.flatMap((event) => (event.type === 'failed' ? [event] : []));
  expect(failures.map((event) => event.phase)).toEqual(reported.map((event) => event.phase));
  for (const [index, event] of failures.entries()) {
    const sipCode = reported[index]?.sipCode ?? null;
    const accepted = acceptedSipCodes(sipCode).includes(event.sipCode);
    expect({ reported: sipCode, delivered: accepted ? 'in its class or null' : event.sipCode }).toEqual({
      reported: sipCode,
      delivered: 'in its class or null',
    });
  }
}

/** The recording of a `ready` state; fails the test on any other state. */
function readyRecording(state: RecordingState): EngineRecording {
  if (state.status !== 'ready') throw new Error(`expected a ready recording, got ${JSON.stringify(state)}`);
  return state.recording;
}

async function expectRecording(state: RecordingState, expected: VoiceEngineRecordingInput): Promise<void> {
  const recording = readyRecording(state);
  expect(recording.contentType).toBe(expected.contentType);
  expect(await readAll(recording.body)).toEqual(Array.from(expected.bytes));
}

interface AudioFormat {
  contentType: string;
  sampleRateHz: number;
  channels: number;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** The format a WAV file's `fmt ` chunk declares, or null when the bytes are not a WAV file. */
function wavFormat(bytes: Uint8Array): AudioFormat | null {
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 12; offset + 8 <= bytes.length; ) {
    const size = view.getUint32(offset + 4, true);
    if (ascii(bytes, offset, 4) === 'fmt ' && offset + 16 <= bytes.length) {
      return {
        contentType: 'audio/wav',
        channels: view.getUint16(offset + 10, true),
        sampleRateHz: view.getUint32(offset + 12, true),
      };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

/** Sample rates by MPEG audio version bits (3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5) and sample rate index. */
const MPEG_SAMPLE_RATES: Readonly<Record<number, readonly number[]>> = {
  3: [44_100, 48_000, 32_000],
  2: [22_050, 24_000, 16_000],
  0: [11_025, 12_000, 8_000],
};

/** The format the first MPEG audio frame declares, after any ID3v2 tag, or null when the bytes are not MPEG audio. */
function mpegFormat(bytes: Uint8Array): AudioFormat | null {
  let offset = 0;
  if (ascii(bytes, 0, 3) === 'ID3' && bytes.length >= 10) {
    const size = [6, 7, 8, 9].reduce((sum, at) => (sum << 7) | ((bytes[at] ?? 0) & 0x7f), 0);
    offset = 10 + size + (((bytes[5] ?? 0) & 0x10) === 0 ? 0 : 10);
  }
  const [sync = 0, versionByte = 0, rateByte = 0, modeByte = 0] = bytes.subarray(offset, offset + 4);
  if (sync !== 0xff || (versionByte & 0xe0) !== 0xe0) return null;
  const sampleRateHz = MPEG_SAMPLE_RATES[(versionByte >> 3) & 0x03]?.[(rateByte >> 2) & 0x03];
  if (sampleRateHz === undefined) return null;
  return { contentType: 'audio/mpeg', sampleRateHz, channels: ((modeByte >> 6) & 0x03) === 3 ? 1 : 2 };
}

/** The audio format the bytes' header declares, as the recording job reads the first bytes (10.9). */
function declaredAudioFormat(bytes: Uint8Array): AudioFormat | null {
  return wavFormat(bytes) ?? mpegFormat(bytes);
}

function expectPlan(received: VoiceEngineReceivedPlan, plan: SessionPlan): void {
  expect(received.instructions).toContain(plan.instructions);
  expect(received.greeting).toContain(plan.greeting.text);
  if (plan.greeting.notice !== null) {
    // The notice comes first, so the caller hears it before the organization's own words (IN-1).
    const noticeAt = received.greeting.indexOf(plan.greeting.notice);
    expect(noticeAt).toBeGreaterThanOrEqual(0);
    expect(noticeAt).toBeLessThan(received.greeting.lastIndexOf(plan.greeting.text));
  }
  expect(received.store).toBe(plan.vendorStoresConversation);
  expect(received.voice).toBe(plan.voice);
  expect(received.callToken).toBe(plan.tools.callToken);
  expect([...received.allowedTools].sort()).toEqual([...plan.tools.allowedTools].sort());
}

/** A response the edge can send as it is: an HTTP status, lower-case header names, a text body or none (10.1). */
function expectWebhookResponse(response: WebhookResponse): void {
  expect(Number.isInteger(response.status)).toBe(true);
  expect(response.status).toBeGreaterThanOrEqual(100);
  expect(response.status).toBeLessThan(600);
  for (const name of Object.keys(response.headers)) expect(name).toBe(name.toLowerCase());
  expect(response.body === null || typeof response.body === 'string').toBe(true);
}

/** Returns a reader of the requests the engine makes from now on. */
async function requestsFromNow(driver: VoiceEngineDriver): Promise<() => Promise<VoiceEngineVendorRequest[]>> {
  const start = (await driver.requests()).length;
  return async () => (await driver.requests()).slice(start);
}

/** Every request used this credential, and the listed methods each made at least one. */
function expectAllUsed(
  requests: readonly VoiceEngineVendorRequest[],
  credential: CredentialRef,
  methods: readonly VoiceEngineFailurePoint[],
): void {
  for (const method of methods) expect(requests.map((request) => request.method)).toContain(method);
  for (const request of requests)
    expect({ method: request.method, credential: request.credential }).toEqual({ method: request.method, credential });
}

/** placeCall, checked to be present exactly where can.outboundSip (10.6, Out-A); null where the engine can't dial out. */
function outA(engine: VoiceEngine): ((input: PlaceCallInput) => Promise<{ engineCallId: string }>) | null {
  const placeCall = engine.placeCall?.bind(engine);
  expect(placeCall !== undefined).toBe(engine.can.outboundSip);
  return placeCall ?? null;
}

/** renderClip, checked to be present exactly where can.fixtures (10.6); null where the engine plays no clips. */
function clips(engine: VoiceEngine): NonNullable<VoiceEngine['renderClip']> | null {
  const renderClip = engine.renderClip?.bind(engine);
  expect(renderClip !== undefined).toBe(engine.can.fixtures);
  return renderClip ?? null;
}

/** Whether the engine's capabilities let it lack the method a failure point names (10.6). */
function mayLack(point: VoiceEngineFailurePoint, can: EngineCapabilities): boolean {
  switch (point) {
    case 'placeCall':
      return !can.outboundSip;
    case 'playFixture':
    case 'renderClip':
      return !can.fixtures;
    case 'answerQuestion':
      return !can.clientDelegation;
    case 'prepare':
      return true;
    default:
      return false;
  }
}

/**
 * Verifies a webhook the driver signed, whatever it is about: never null, and with the time the vendor
 * signed, which the contract requires of every engine's vendor (VoiceEngine.verifyWebhook; QUESTIONS.md
 * Q2). Only GPT-Live is known to sign one. For Ultravox and ElevenLabs it is an assumption, like
 * `instruct`, `hangUp`, `transfer` and `recording`, which `mayLack` lets no engine lack: their smoke
 * tests decide, and a change request to the interface, this suite and the fake follows what they
 * find (QUESTIONS.md Q200).
 */
async function verifiedHook(
  engine: VoiceEngine,
  request: RawRequest,
  routeToken: string,
  what: string,
): Promise<VerifiedHook> {
  const hook = present(await engine.verifyWebhook(request, routeToken), what);
  expect(present(hook.signedAt, `the time the vendor signed ${what}`)).toBeInstanceOf(Date);
  return hook;
}

interface Incoming {
  signed: VoiceEngineSignedCall;
  hook: VerifiedHook;
  call: IncomingCall;
}

async function incomingCall(
  engine: VoiceEngine,
  driver: VoiceEngineDriver,
  input: VoiceEngineIncomingCallInput,
): Promise<Incoming> {
  const signed = await driver.signedIncomingCall(input);
  const hook = await verifiedHook(engine, signed.request, input.routeToken, 'a verified webhook');
  const call = present(engine.parseIncoming(hook), 'an incoming call');
  return { signed, hook, call };
}

/** A webhook the driver signed, of one of the kinds an engine sends (10.1). */
interface SignedWebhook {
  /** Names the kind in a failure. */
  kind: 'incoming call' | 'other' | 'call events';
  request: RawRequest;
}

/**
 * One webhook of every kind the engine sends, signed at `signedAt`, or now (Q2): an incoming call, one
 * that is neither an incoming call nor call events, and the call's events where the engine sends them
 * by webhook (signedEventsHook).
 */
async function webhooksOfEveryKind(
  driver: VoiceEngineDriver,
  routeToken: string,
  signedAt?: Date,
): Promise<SignedWebhook[]> {
  const at = signedAt === undefined ? {} : { signedAt };
  const incoming = await driver.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER, ...at });
  const other = await driver.signedOtherHook({ routeToken, ...at });
  const events = await driver.signedEventsHook({
    routeToken,
    engineCallId: incoming.engineCallId,
    events: EVENTS,
    ...at,
  });
  const webhooks: SignedWebhook[] = [
    { kind: 'incoming call', request: incoming.request },
    { kind: 'other', request: other },
  ];
  if (events !== null) webhooks.push({ kind: 'call events', request: events });
  return webhooks;
}

async function answer(engine: VoiceEngine, call: IncomingCall, plan = contractSessionPlan()): Promise<WebhookResponse> {
  const result = await engine.answer(call, plan);
  if (!result.ok) throw new Error(`answer failed: ${result.failure} (${result.detail})`);
  return result.webhookResponse;
}

async function answeredCall(
  engine: VoiceEngine,
  driver: VoiceEngineDriver,
  routeToken: string,
): Promise<{ call: IncomingCall; webhookResponse: WebhookResponse }> {
  const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
  return { call, webhookResponse: await answer(engine, call) };
}

/** A session following a call, the events it delivered, and those that don't parse as a VoiceEvent. */
interface Followed {
  session: LiveSession;
  received: VoiceEvent[];
  /** Each delivered event that fails VoiceEventSchema, with the reason: every test expects none (10.6). */
  invalid: string[];
}

async function follow(engine: VoiceEngine, engineCallId: string): Promise<Followed> {
  const received: VoiceEvent[] = [];
  const invalid: string[] = [];
  const session = await engine.follow(engineCallId, (event) => {
    const problem = voiceEventProblem(event);
    if (problem !== null) invalid.push(problem);
    received.push(event);
  });
  return { session, received, invalid };
}

async function followedCall(
  engine: VoiceEngine,
  driver: VoiceEngineDriver,
  routeToken: string,
): Promise<Followed & { call: IncomingCall }> {
  const { call } = await answeredCall(engine, driver, routeToken);
  return { call, ...(await follow(engine, call.engineCallId)) };
}

/** Sets up what a failure point needs and returns the call that should fail; null when the engine lacks the method. */
async function attemptAt(
  engine: VoiceEngine,
  driver: VoiceEngineDriver,
  point: Exclude<VoiceEngineFailurePoint, 'answer'>,
  credential: Credential,
): Promise<(() => Promise<unknown>) | null> {
  const { routeToken } = credential;
  switch (point) {
    case 'reject': {
      const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
      return () => engine.reject(call, SIP_REJECT_STATUS.PASS_ON);
    }
    case 'placeCall': {
      const placeCall = engine.placeCall?.bind(engine);
      if (placeCall === undefined) return null;
      const plan = contractSessionPlan({ direction: 'outbound' });
      return () => placeCall({ to: CALLEE, from: ORG_NUMBER, trunk: TRUNK, plan });
    }
    case 'follow': {
      const { call } = await answeredCall(engine, driver, routeToken);
      return () => engine.follow(call.engineCallId, () => {});
    }
    case 'hangUp': {
      const { call } = await answeredCall(engine, driver, routeToken);
      return () => engine.hangUp(call.engineCallId);
    }
    case 'transfer': {
      const { call } = await answeredCall(engine, driver, routeToken);
      return () => engine.transfer(call.engineCallId, TRANSFER_TO);
    }
    case 'recording': {
      const { call } = await answeredCall(engine, driver, routeToken);
      await driver.endCall(call.engineCallId, { recording: RECORDING });
      return () => engine.recording(call.engineCallId);
    }
    case 'sipUri':
      return () => engine.sipUri(credential);
    case 'check':
      return () => engine.check(credential);
    case 'prepare': {
      const prepare = engine.prepare?.bind(engine);
      if (prepare === undefined) return null;
      return () => prepare(credential);
    }
    case 'renderClip': {
      const renderClip = engine.renderClip?.bind(engine);
      if (renderClip === undefined) return null;
      const plan = contractSessionPlan();
      return () => renderClip(OPENING, plan.voice, plan.language);
    }
    case 'instruct': {
      const { session } = await followedCall(engine, driver, routeToken);
      return () => session.instruct('The caller has one minute left.');
    }
    case 'playFixture': {
      const { session } = await followedCall(engine, driver, routeToken);
      const playFixture = session.playFixture?.bind(session);
      if (playFixture === undefined) return null;
      return () => playFixture(FIXTURE_URL);
    }
    case 'answerQuestion': {
      const { call, session, received } = await followedCall(engine, driver, routeToken);
      const answerQuestion = session.answerQuestion?.bind(session);
      if (answerQuestion === undefined) return null;
      const question = { type: 'question', delegationId: 'delegation-failure', text: 'When do you open?' } as const;
      await driver.emit(call.engineCallId, question);
      await eventually(() => received.some((event) => event.type === 'question'), 'the question event');
      return () => answerQuestion('delegation-failure', 'We open at 9.');
    }
  }
}

/** What a call returned or threw. */
async function outcomeOf<T>(run: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

// The suite ----------------------------------------------------------------------------------------

/** Runs the VoiceEngine contract (10.6) against an engine and the driver of its vendor side. */
export function voiceEngineContract(subject: string, options: VoiceEngineContractOptions): void {
  const run = (body: (instance: Instance) => Promise<void>) => async (): Promise<void> => {
    const instance = await options.create();
    try {
      await body(instance);
    } finally {
      await instance.dispose?.();
    }
  };

  describe(`VoiceEngine contract: ${subject}`, () => {
    describe('identity and capabilities (10.6)', () => {
      it(
        'id names an engine, vendor the vendor whose credentials it uses, and can declares every capability, with a fixtureFormat exactly when can.fixtures (10.6, 7.5, 10.9)',
        run(async ({ subject: engine, driver }) => {
          expect(['gpt-live', 'ultravox', 'elevenlabs']).toContain(engine.id);
          expect(CREDENTIAL_VENDORS).toContain(engine.vendor);
          const credentials = await driver.credentials();
          for (const credential of [credentials.default, credentials.org, credentials.withoutWebhookSecret]) {
            expect(credential.vendor).toBe(engine.vendor);
          }
          for (const capability of BOOLEAN_CAPABILITIES) expect(typeof engine.can[capability]).toBe('boolean');
          expect(engine.can.fixtureFormat === null).toBe(!engine.can.fixtures);
          if (engine.can.fixtureFormat !== null) {
            const format = FixtureFormatSchema.safeParse(engine.can.fixtureFormat);
            expect(format.success ? null : format.error.message).toBeNull();
          }
        }),
        TEST_OPTIONS,
      );

      it(
        'placeCall is present exactly when can.outboundSip, and renderClip exactly when can.fixtures, on every bound instance too (10.6, Out-A, 9.2 Opening)',
        run(async ({ subject: engine, driver }) => {
          const credentials = await contractCredentials(driver);
          const instances = [
            engine,
            await driver.bound({ orgId: credentials.orgId }),
            await driver.bound({ credential: credentials.default }),
          ];
          for (const instance of instances) {
            expect(instance.can).toEqual(engine.can);
            expect(instance.placeCall !== undefined).toBe(engine.can.outboundSip);
            expect(instance.renderClip !== undefined).toBe(engine.can.fixtures);
          }
        }),
        TEST_OPTIONS,
      );
    });

    describe('webhooks (10.1)', () => {
      it(
        'verifyWebhook accepts a correctly signed webhook and returns its credential, event ID, query and the times it was received and signed (10.1, 12)',
        run(async ({ subject: engine, driver }) => {
          const credentials = await driver.credentials();
          const { routeToken } = credentials.default;
          const { request } = await driver.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER });
          const hook = present(await engine.verifyWebhook(request, routeToken), 'a verified webhook');
          expect(hook.adapter).toBe(engine.id);
          expect(hook.credential.id).toBe(credentials.default.id);
          expect(hook.credential.routeToken).toBe(routeToken);
          expect(typeof hook.eventId).toBe('string');
          expect(hook.eventId.length).toBeGreaterThan(0);
          expect(hook.query).toEqual(Object.fromEntries(new URL(request.url).searchParams));
          expect(hook.receivedAt).toBeInstanceOf(Date);
          // Every engine's vendor signs the time it sends a webhook: never null, within the replay window of now (12).
          const signedAt = present(hook.signedAt, 'the time the vendor signed');
          expect(signedAt).toBeInstanceOf(Date);
          const skew = Math.abs(hook.receivedAt.getTime() - signedAt.getTime());
          expect(skew).toBeLessThanOrEqual(INBOUND_WEBHOOKS.REPLAY_WINDOW_MS);
        }),
        TEST_OPTIONS,
      );

      it(
        'verifyWebhook returns null when the body was changed after signing (10.1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { request } = await driver.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER });
          expect(await engine.verifyWebhook(tampered(request), routeToken)).toBeNull();
        }),
        TEST_OPTIONS,
      );

      it(
        'verifyWebhook returns null for a webhook that carries no signature (10.1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { request } = await driver.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER });
          expect(await engine.verifyWebhook(unsigned(request), routeToken)).toBeNull();
        }),
        TEST_OPTIONS,
      );

      it(
        'verifyWebhook returns null for a route token that names no credential (10.1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { request } = await driver.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER });
          expect(await engine.verifyWebhook(request, `unknown-${routeToken}`)).toBeNull();
        }),
        TEST_OPTIONS,
      );

      it(
        'verifyWebhook checks the signature with the secret of the credential the route token names (10.1)',
        run(async ({ subject: engine, driver }) => {
          const credentials = await driver.credentials();
          const caller = { from: CALLER, to: ORG_NUMBER };
          const { request } = await driver.signedIncomingCall({
            ...caller,
            routeToken: credentials.default.routeToken,
          });
          expect(await engine.verifyWebhook(request, credentials.org.routeToken)).toBeNull();
          const own = await driver.signedIncomingCall({ ...caller, routeToken: credentials.org.routeToken });
          const hook = present(
            await engine.verifyWebhook(own.request, credentials.org.routeToken),
            'a verified webhook',
          );
          expect(hook.credential.id).toBe(credentials.org.id);
        }),
        TEST_OPTIONS,
      );

      it(
        'verifyWebhook returns null for a credential with no webhook secret yet, even signed with an empty key: it never checks with one (7.5 Webhooks, Q5)',
        run(async ({ subject: engine, driver }) => {
          const credentials = await driver.credentials();
          const { withoutWebhookSecret } = credentials;
          expect('webhookSecret' in withoutWebhookSecret && withoutWebhookSecret.webhookSecret === null).toBe(true);
          const { routeToken } = withoutWebhookSecret;
          const { request } = await driver.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER });
          expect(await engine.verifyWebhook(request, routeToken)).toBeNull();
          expect(await engine.verifyWebhook(unsigned(request), routeToken)).toBeNull();
          // Nor with another credential's secret, such as the operator's: the route token names this one (10.1).
          const other = await driver.signedIncomingCall({
            routeToken: credentials.default.routeToken,
            from: CALLER,
            to: ORG_NUMBER,
          });
          expect(await engine.verifyWebhook(other.request, routeToken)).toBeNull();
        }),
        TEST_OPTIONS,
      );

      it(
        'verifyWebhook uses the credential the route token names, whatever the instance is bound to (10.1, Q4)',
        run(async ({ driver }) => {
          const credentials = await contractCredentials(driver);
          const bindings: Array<CredentialBinding | undefined> = [
            { orgId: credentials.orgId },
            { credential: credentials.default },
            { credential: credentials.org },
            undefined,
          ];
          for (const binding of bindings) {
            const engine = await driver.bound(binding);
            for (const credential of [credentials.default, credentials.org]) {
              const { routeToken } = credential;
              const { request } = await driver.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER });
              const hook = present(await engine.verifyWebhook(request, routeToken), 'a verified webhook');
              expect(hook.credential.id).toBe(credential.id);
            }
          }
        }),
        TEST_OPTIONS,
      );

      testOrSkip(
        options.skip,
        'clock',
        'verifyWebhook accepts a webhook of every kind signed up to INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before or after now, with the times it was signed and received, and returns null beyond (12 replay window; Q2)',
        run(async ({ subject: engine, driver }) => {
          const setNow = driverMethod(driver, 'setNow');
          const { routeToken } = (await driver.credentials()).default;
          const window = INBOUND_WEBHOOKS.REPLAY_WINDOW_MS;
          await setNow(new Date(SIGNED_AT_MS));
          // Signed now: an incoming call, another webhook, and call events where the engine sends them by webhook.
          const webhooks = await webhooksOfEveryKind(driver, routeToken);
          for (const offset of [0, window, -window]) {
            await setNow(new Date(SIGNED_AT_MS + offset));
            for (const { kind, request } of webhooks) {
              const hook = present(
                await engine.verifyWebhook(request, routeToken),
                `the ${kind} webhook verified ${offset} ms after it was signed`,
              );
              expect({
                kind,
                offset,
                signedAt: hook.signedAt?.getTime(),
                receivedAt: hook.receivedAt.getTime(),
              }).toEqual({ kind, offset, signedAt: SIGNED_AT_MS, receivedAt: SIGNED_AT_MS + offset });
              if (kind === 'incoming call') {
                const call = present(engine.parseIncoming(hook), 'an incoming call');
                expect(call.receivedAt.getTime()).toBe(SIGNED_AT_MS + offset);
              }
            }
          }
          for (const offset of [window + SECOND_MS, -(window + SECOND_MS)]) {
            await setNow(new Date(SIGNED_AT_MS + offset));
            for (const { kind, request } of webhooks) {
              expect({ kind, offset, hook: await engine.verifyWebhook(request, routeToken) }).toEqual({
                kind,
                offset,
                hook: null,
              });
            }
          }
        }),
        TEST_OPTIONS,
      );

      it(
        'verifyWebhook gives the time the vendor signed a webhook of every kind, and refuses one signed well outside the replay window, before or after now (12; VerifiedHook.signedAt; Q2)',
        run(async ({ subject: engine, driver }) => {
          // Runs without `clock`: a margin of a minute on each side of the window's edges (Q2).
          const { routeToken } = (await driver.credentials()).default;
          const { request: fresh } = await driver.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER });
          const now = present(
            await engine.verifyWebhook(fresh, routeToken),
            'a webhook signed now',
          ).receivedAt.getTime();
          const inside = INBOUND_WEBHOOKS.REPLAY_WINDOW_MS - REPLAY_MARGIN_MS;
          const outside = INBOUND_WEBHOOKS.REPLAY_WINDOW_MS + REPLAY_MARGIN_MS;
          for (const offset of [-inside, inside]) {
            for (const { kind, request } of await webhooksOfEveryKind(driver, routeToken, new Date(now + offset))) {
              const hook = present(
                await engine.verifyWebhook(request, routeToken),
                `the ${kind} webhook signed ${offset} ms from now`,
              );
              // Every engine's vendor signs the time it sends a webhook, whatever it is about, in whole seconds.
              const signedAt = present(hook.signedAt, `the time the vendor signed the ${kind} webhook`).getTime();
              expect({ kind, offset, withinASecond: Math.abs(signedAt - (now + offset)) < SECOND_MS }).toEqual({
                kind,
                offset,
                withinASecond: true,
              });
            }
          }
          for (const offset of [-outside, outside]) {
            for (const { kind, request } of await webhooksOfEveryKind(driver, routeToken, new Date(now + offset))) {
              expect({ kind, offset, hook: await engine.verifyWebhook(request, routeToken) }).toEqual({
                kind,
                offset,
                hook: null,
              });
            }
          }
        }),
        TEST_OPTIONS,
      );

      it(
        'a redelivered webhook verifies again with the same event ID, and each event has its own (10.1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const caller = { routeToken, from: CALLER, to: ORG_NUMBER };
          const first = await driver.signedIncomingCall(caller);
          const once = present(await engine.verifyWebhook(first.request, routeToken), 'a verified webhook');
          const again = present(await engine.verifyWebhook(first.request, routeToken), 'a redelivered webhook');
          expect(again.eventId).toBe(once.eventId);
          const second = await driver.signedIncomingCall(caller);
          const other = present(await engine.verifyWebhook(second.request, routeToken), 'another webhook');
          expect(other.eventId).not.toBe(once.eventId);
        }),
        TEST_OPTIONS,
      );

      it(
        'parseIncoming reads the call ID, the caller, the dialled number and the credential (9.1 step 2, 10.1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { signed, call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
          expect(call).toMatchObject({
            engine: engine.id,
            engineCallId: signed.engineCallId,
            from: CALLER,
            to: ORG_NUMBER,
            taskId: null,
          });
          expect(call.credential.routeToken).toBe(routeToken);
          expect(call.receivedAt).toBeInstanceOf(Date);
          for (const name of Object.keys(call.sipHeaders)) expect(name).toBe(name.toLowerCase());
        }),
        TEST_OPTIONS,
      );

      it(
        'parseIncoming keeps a withheld caller as the text the engine received (10.6)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call } = await incomingCall(engine, driver, { routeToken, from: 'anonymous', to: ORG_NUMBER });
          expect(call.from).toBe('anonymous');
        }),
        TEST_OPTIONS,
      );

      it(
        "parseIncoming reads an Out-B bridge, never as null: the X-DR-Task header as its task, the bridge leg's caller ID, and no dialled number (9.2 step 2)",
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const input = { routeToken, from: ORG_NUMBER, to: null, taskId: TASK_ID };
          const { signed, call } = await incomingCall(engine, driver, input);
          expect(call).toMatchObject({
            engine: engine.id,
            engineCallId: signed.engineCallId,
            from: ORG_NUMBER,
            to: null,
            taskId: TASK_ID,
          });
          expect(call.sipHeaders['x-dr-task']).toBe(TASK_ID);
        }),
        TEST_OPTIONS,
      );

      it(
        "parseIncoming reads a call sent to the engine's SIP address with no task as an incoming call with no dialled number, for call setup to reject (IN-7)",
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { signed, call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: null });
          expect(call).toMatchObject({ engineCallId: signed.engineCallId, from: CALLER, to: null, taskId: null });
        }),
        TEST_OPTIONS,
      );

      it(
        'parseIncoming and parseEvents return null for a webhook that is neither an incoming call nor call events, which verifies with the time the vendor signed (10.6; Q2)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const request = await driver.signedOtherHook({ routeToken });
          const hook = await verifiedHook(engine, request, routeToken, 'a verified webhook');
          expect(engine.parseIncoming(hook)).toBeNull();
          expect(engine.parseEvents(hook)).toBeNull();
        }),
        TEST_OPTIONS,
      );

      it(
        'parseEvents returns null for an incoming-call webhook, which carries no call events (10.1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { hook } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
          expect(engine.parseEvents(hook)).toBeNull();
        }),
        TEST_OPTIONS,
      );

      it(
        'parseEvents reads the call events a webhook carries, in order, as WebhookVoiceEvents with each provider event ID, the same on redelivery; an engine that sends none by webhook reads none (10.1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, hook: incomingHook } = await incomingCall(engine, driver, {
            routeToken,
            from: CALLER,
            to: ORG_NUMBER,
          });
          await answer(engine, call);
          const request = await driver.signedEventsHook({
            routeToken,
            engineCallId: call.engineCallId,
            events: EVENTS,
          });
          if (request === null) {
            // The engine streams its call events (follow), so none of its webhooks carries any.
            const other = await driver.signedOtherHook({ routeToken });
            const otherHook = await verifiedHook(engine, other, routeToken, 'a verified webhook');
            expect([engine.parseEvents(incomingHook), engine.parseEvents(otherHook)]).toEqual([null, null]);
            return;
          }
          // An events webhook verifies with the time the vendor signed, as every webhook does (Q2).
          const hook = await verifiedHook(engine, request, routeToken, 'a verified webhook');
          const made = await requestsFromNow(driver);
          const parsed = present(engine.parseEvents(hook), 'the call events');
          expectWebhookEvents(parsed);
          expect(engine.parseEvents(hook)).toEqual(parsed);
          expect(engine.parseIncoming(hook)).toBeNull();
          expect(await made()).toEqual([]);
          expect(parsed.engineCallId).toBe(call.engineCallId);
          expect(unstamped(parsed.events)).toEqual([...EVENTS]);
          const ids = parsed.events.map((event) => event.id);
          expect(new Set(ids).size).toBe(ids.length);
          const redelivered = await verifiedHook(engine, request, routeToken, 'a redelivered webhook');
          const again = present(engine.parseEvents(redelivered), 'the redelivered events');
          expect(again.events.map((event) => event.id)).toEqual(ids);
          const later = present(
            await driver.signedEventsHook({
              routeToken,
              engineCallId: call.engineCallId,
              events: [{ type: 'said', who: 'caller', text: 'Thank you.', final: true }],
            }),
            'a later events webhook',
          );
          const laterHook = await verifiedHook(engine, later, routeToken, 'a later webhook');
          const laterEvents = present(engine.parseEvents(laterHook), 'the later events');
          expectWebhookEvents(laterEvents);
          for (const event of laterEvents.events) expect(ids).not.toContain(event.id);
        }),
        TEST_OPTIONS,
      );
    });

    describe('answering (9.1)', () => {
      it(
        'answer returns ok with a 2xx response for the edge to send back to the engine (9.1 steps 4 and 3b)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
          const response = await answer(engine, call);
          expectWebhookResponse(response);
          expect(response.status).toBeGreaterThanOrEqual(200);
          expect(response.status).toBeLessThan(300);
        }),
        TEST_OPTIONS,
      );

      it(
        'answer gives the engine the instructions, greeting, voice, call token and allowed tools (9.1, 10.2)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const plan = contractSessionPlan();
          const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
          const response = await answer(engine, call, plan);
          const received = await driver.receivedPlan(call.engineCallId, response);
          expectPlan(present(received, 'the plan the engine received'), plan);
        }),
        TEST_OPTIONS,
      );

      it(
        'answer has the engine say the notice that it is an AI and that the call is recorded before the greeting, in English and in French (IN-1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          for (const language of ['en', 'fr-CA'] as const) {
            const notice = inboundNotice(ORGANIZATION_NAME, language);
            const plan = contractSessionPlan({
              language,
              greeting: { notice, text: INBOUND_GREETING, fixtureUrl: null },
            });
            const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
            const response = await answer(engine, call, plan);
            const received = present(await driver.receivedPlan(call.engineCallId, response), 'the received plan');
            const noticeAt = received.greeting.indexOf(notice);
            expect(noticeAt).toBeGreaterThanOrEqual(0);
            expect(noticeAt).toBeLessThan(received.greeting.lastIndexOf(INBOUND_GREETING));
          }
        }),
        TEST_OPTIONS,
      );

      it(
        'answer keeps the notice when the greeting is a recorded clip: the engine still says it first (IN-1, 10.4)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const notice = inboundNotice(ORGANIZATION_NAME, 'en');
          const plan = contractSessionPlan({ greeting: { notice, text: INBOUND_GREETING, fixtureUrl: FIXTURE_URL } });
          const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
          const response = await answer(engine, call, plan);
          const received = present(await driver.receivedPlan(call.engineCallId, response), 'the received plan');
          expect(received.greeting).toContain(notice);
        }),
        TEST_OPTIONS,
      );

      it(
        'answer refuses an inbound plan without the notice, or a greeting without a text, before any vendor request, and leaves the call to be answered (IN-1, 10.4)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
          const since = await requestsFromNow(driver);
          const greeting = contractSessionPlan().greeting;
          for (const broken of [
            { ...greeting, notice: null },
            { ...greeting, notice: ' ' },
            { ...greeting, text: '' },
            { ...greeting, text: ' ', fixtureUrl: FIXTURE_URL },
          ]) {
            const outcome = await outcomeOf(async () => engine.answer(call, contractSessionPlan({ greeting: broken })));
            expect(outcome).toMatchObject({ ok: false });
            if (!outcome.ok) expect(outcome.error).toBeInstanceOf(TypeError);
          }
          expect(await since()).toEqual([]);
          await answer(engine, call);
        }),
        TEST_OPTIONS,
      );

      it(
        "answer tells the vendor to keep no copy of the conversation by default, and passes the plan's setting on (10.2 store: false; 12, 18; 20.1 row 10)",
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          expect(VENDOR_STORES_CONVERSATION_DEFAULT).toBe(false);
          expect(contractSessionPlan().vendorStoresConversation).toBe(false);
          for (const vendorStoresConversation of [false, true]) {
            const plan = contractSessionPlan({ vendorStoresConversation });
            const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
            const response = await answer(engine, call, plan);
            const received = present(await driver.receivedPlan(call.engineCallId, response), 'the received plan');
            expect(received.store).toBe(vendorStoresConversation);
          }
        }),
        TEST_OPTIONS,
      );

      it(
        'answer points the engine at our tool server: {edgeUrl}/mcp, or {edgeUrl}/tools/{name} for each allowed tool (4.3, 10.3)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const plan = contractSessionPlan();
          const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
          const response = await answer(engine, call, plan);
          const received = present(await driver.receivedPlan(call.engineCallId, response), 'the received plan');
          const mcp = [`${EDGE_URL}/mcp`];
          const https = plan.tools.allowedTools.map((name) => `${EDGE_URL}/tools/${name}`).sort();
          expect([mcp, https]).toContainEqual([...received.toolUrls].sort());
        }),
        TEST_OPTIONS,
      );

      it(
        'reject passes the SIP status on to the engine, in its own request or in the response the edge returns: 404, 503 or 603 (IN-7, 9.1)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          for (const status of [404, 503, 603] as const) {
            const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
            const { webhookResponse } = await engine.reject(call, status);
            expectWebhookResponse(webhookResponse);
            expect(await driver.rejectedWith(call.engineCallId, webhookResponse)).toBe(status);
          }
        }),
        TEST_OPTIONS,
      );
    });

    describe('following a call (10.2, 10.6)', () => {
      it(
        "follow delivers the engine's events in order, each a VoiceEvent with its own ID and a time, and key presses one key each where can.keypadEvents (10.6, IN-5, 10.2 transport.dtmf.received)",
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session, received, invalid } = await followedCall(engine, driver, routeToken);
          let closedEarly = false;
          void session.closed.then(() => {
            closedEarly = true;
          });
          expect(session.engineCallId).toBe(call.engineCallId);
          const lines = ['Hello?', 'Hello, Contract Dental. How can I help?', 'I would like to book a cleaning.'];
          for (const [index, text] of lines.entries()) {
            const who = index % 2 === 0 ? 'caller' : 'agent';
            await driver.emit(call.engineCallId, { type: 'said', who, text, final: true });
          }
          // Where the engine reports no key presses, the digits reach its model instead (4.1).
          const keys = engine.can.keypadEvents ? KEYS : [];
          for (const key of keys) await driver.emit(call.engineCallId, { type: 'key', key });
          await eventually(
            () => saidTexts(received).length >= lines.length && keysOf(received).length >= keys.length,
            'the said and key events',
          );
          expect(saidTexts(received)).toEqual(lines);
          expect(keysOf(received)).toEqual([...keys]);
          const order = received.flatMap((event) =>
            event.type === 'said' || event.type === 'key' ? [event.type] : [],
          );
          expect(order).toEqual([...lines.map(() => 'said'), ...keys.map(() => 'key')]);
          const ids = received.map((event) => event.id);
          expect(new Set(ids).size).toBe(ids.length);
          expect(invalid).toEqual([]);
          await pause(0);
          expect(closedEarly).toBe(false);
          await session.detach();
        }),
        TEST_OPTIONS,
      );

      it(
        'follow delivers only the events of the call it follows (10.6)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          // Both calls exist before either is followed, and both are followed at once, so neither an early
          // subscription, a shared channel nor a session on the wrong call hides a leak.
          const calls = [
            await answeredCall(engine, driver, routeToken),
            await answeredCall(engine, driver, routeToken),
          ];
          const followed: Array<Followed & { engineCallId: string; text: string }> = [];
          for (const [index, { call }] of calls.entries()) {
            const text = `Call ${index + 1}.`;
            followed.push({ engineCallId: call.engineCallId, text, ...(await follow(engine, call.engineCallId)) });
          }
          for (const { engineCallId, text } of followed) {
            await driver.emit(engineCallId, { type: 'said', who: 'caller', text, final: true });
          }
          for (const { text, received } of followed) {
            await eventually(() => saidTexts(received).includes(text), 'the said event');
          }
          await pause(20);
          for (const { text, session, received, invalid } of followed) {
            expect(saidTexts(received)).toEqual([text]);
            expect(invalid).toEqual([]);
            await session.detach();
          }
        }),
        TEST_OPTIONS,
      );

      it(
        'a failed call or transfer keeps the class of its SIP code: busy (486, 600, 603) and no answer (408, 480, 487) stay busy and no answer or become null, other codes stay or become null, through follow and parseEvents (9.2, OUT-4)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session, received, invalid } = await followedCall(engine, driver, routeToken);
          for (const failure of FAILURES) await driver.emit(call.engineCallId, failure);
          const count = () => received.filter((event) => event.type === 'failed').length;
          await eventually(() => count() >= FAILURES.length, 'the failed events');
          expectFailures(received, FAILURES);
          expect(invalid).toEqual([]);
          await session.detach();
          const request = await driver.signedEventsHook({
            routeToken,
            engineCallId: call.engineCallId,
            events: FAILURES,
          });
          // An engine that sends no call events by webhook reported them all through follow, above.
          if (request === null) return;
          const hook = await verifiedHook(engine, request, routeToken, 'a verified webhook');
          const parsed = present(engine.parseEvents(hook), 'the call events');
          expectWebhookEvents(parsed);
          expectFailures(parsed.events, FAILURES);
        }),
        TEST_OPTIONS,
      );

      it(
        'the session closes with reason ended, after the ended event, when the call ends (10.6)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session, received, invalid } = await followedCall(engine, driver, routeToken);
          const closed = session.closed.then((close) => ({ close, seen: received.map((event) => event.type) }));
          await driver.endCall(call.engineCallId, { reason: 'caller hung up' });
          const { close, seen } = await settled(closed, 'the session to close');
          expect(close.reason).toBe('ended');
          expect(seen).toContain('ended');
          expect(invalid).toEqual([]);
          expect(await driver.callIsUp(call.engineCallId)).toBe(false);
        }),
        TEST_OPTIONS,
      );

      it(
        'detach closes the session with reason detached and stops its events; the call carries on (9.3)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session, received } = await followedCall(engine, driver, routeToken);
          await session.detach();
          expect((await settled(session.closed, 'the session to close')).reason).toBe('detached');
          const before = received.length;
          await driver.emit(call.engineCallId, { type: 'said', who: 'caller', text: 'Still there?', final: true });
          await pause(20);
          expect(received.length).toBe(before);
          expect(await driver.callIsUp(call.engineCallId)).toBe(true);
        }),
        TEST_OPTIONS,
      );

      it(
        'the session closes with reason lost when its event channel drops; the call carries on (10.6, 9.3)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session } = await followedCall(engine, driver, routeToken);
          await driver.loseChannel(call.engineCallId);
          expect((await settled(session.closed, 'the session to close')).reason).toBe('lost');
          expect(await driver.callIsUp(call.engineCallId)).toBe(true);
        }),
        TEST_OPTIONS,
      );

      it(
        'instruct adds an instruction the engine receives (10.2 session.instructions.append)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session } = await followedCall(engine, driver, routeToken);
          const text = 'The caller has one minute left: start wrapping up.';
          await session.instruct(text);
          await eventually(
            async () =>
              (await driver.sessionInputs(call.engineCallId)).some(
                (input) => input.kind === 'instruction' && input.text === text,
              ),
            'the instruction at the engine',
          );
          await session.detach();
        }),
        TEST_OPTIONS,
      );

      it(
        'playFixture is present exactly when can.fixtures, and plays the clip (10.2 output_audio.fixture.play)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session } = await followedCall(engine, driver, routeToken);
          expect(session.playFixture !== undefined).toBe(engine.can.fixtures);
          if (session.playFixture !== undefined) {
            await session.playFixture(FIXTURE_URL);
            await eventually(
              async () =>
                (await driver.sessionInputs(call.engineCallId)).some(
                  (input) => input.kind === 'fixture' && input.url === FIXTURE_URL,
                ),
              'the clip at the engine',
            );
          }
          await session.detach();
        }),
        TEST_OPTIONS,
      );

      it(
        "answerQuestion is present exactly when can.clientDelegation, delivers the engine's question with its text, and answers the question it names (10.2)",
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session, received, invalid } = await followedCall(engine, driver, routeToken);
          expect(session.answerQuestion !== undefined).toBe(engine.can.clientDelegation);
          if (session.answerQuestion !== undefined) {
            const delegationId = 'delegation-contract-1';
            const asked = 'When does the clinic open on weekdays?';
            const text = 'The clinic opens at 9 on weekdays.';
            await driver.emit(call.engineCallId, { type: 'question', delegationId, text: asked });
            await eventually(() => received.some((event) => event.type === 'question'), 'the question event');
            const question = present(
              received.find((event) => event.type === 'question'),
              'the question event',
            );
            expect(question).toMatchObject({ type: 'question', delegationId, text: asked });
            expect(invalid).toEqual([]);
            await session.answerQuestion(delegationId, text);
            await eventually(
              async () =>
                (await driver.sessionInputs(call.engineCallId)).some(
                  (input) => input.kind === 'answer' && input.delegationId === delegationId && input.text === text,
                ),
              'the answer at the engine',
            );
          }
          await session.detach();
        }),
        TEST_OPTIONS,
      );
    });

    describe('call control (9.1, 10.2)', () => {
      it(
        'hangUp ends the call, and the session following it closes with reason ended (10.2 /hangup)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call, session } = await followedCall(engine, driver, routeToken);
          await engine.hangUp(call.engineCallId);
          expect((await settled(session.closed, 'the session to close')).reason).toBe('ended');
          expect(await driver.callIsUp(call.engineCallId)).toBe(false);
        }),
        TEST_OPTIONS,
      );

      it(
        'transfer sends the call to the tel: URI (9.1, 10.2 /refer)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call } = await answeredCall(engine, driver, routeToken);
          await engine.transfer(call.engineCallId, TRANSFER_TO);
          expect(await driver.transfersOf(call.engineCallId)).toContain(TRANSFER_TO);
        }),
        TEST_OPTIONS,
      );

      it(
        "recording is ready once the call has ended, with the engine's recording unchanged and the type it declares (IN-8, 10.2 content, 10.9)",
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call } = await answeredCall(engine, driver, routeToken);
          await driver.endCall(call.engineCallId, { recording: RECORDING });
          await expectRecording(await engine.recording(call.engineCallId), RECORDING);
        }),
        TEST_OPTIONS,
      );

      it(
        'recording is none when the engine kept none (IN-8, 10.6)',
        run(async ({ subject: engine, driver }) => {
          const { routeToken } = (await driver.credentials()).default;
          const { call } = await answeredCall(engine, driver, routeToken);
          await driver.endCall(call.engineCallId, { recording: null });
          expect(await engine.recording(call.engineCallId)).toEqual({ status: 'none' });
        }),
        TEST_OPTIONS,
      );

      testOrSkip(
        options.skip,
        'pending-recording',
        "recording is pending, a value and never a VendorError, while the engine prepares it, with the engine's retry hint or none, then ready (IN-8, Q12)",
        run(async ({ subject: engine, driver }) => {
          const holdRecording = driverMethod(driver, 'holdRecording');
          const releaseRecording = driverMethod(driver, 'releaseRecording');
          const { routeToken } = (await driver.credentials()).default;
          const { call } = await answeredCall(engine, driver, routeToken);
          await driver.endCall(call.engineCallId, { recording: RECORDING });
          await holdRecording(call.engineCallId, 5_000);
          const hinted = await engine.recording(call.engineCallId);
          // An engine whose vendor answers a bare 404 while it prepares gives no hint (RecordingState).
          expect([
            { status: 'pending', retryAfterMs: 5_000 },
            { status: 'pending', retryAfterMs: null },
          ]).toContainEqual(hinted);
          await holdRecording(call.engineCallId, null);
          expect(await engine.recording(call.engineCallId)).toEqual({ status: 'pending', retryAfterMs: null });
          await releaseRecording(call.engineCallId);
          await expectRecording(await engine.recording(call.engineCallId), RECORDING);
        }),
        TEST_OPTIONS,
      );
    });

    describe('recorded clips (9.2 Opening, 11.3)', () => {
      it(
        "renderClip, where can.fixtures, renders text as a clip in the engine's fixtureFormat: its content type, sample rate and one channel, as the first bytes declare them (9.2 Opening, 11.3, 10.9)",
        run(async ({ subject: engine }) => {
          const renderClip = clips(engine);
          const format = engine.can.fixtureFormat;
          if (renderClip === null || format === null) {
            expect([renderClip, format]).toEqual([null, null]);
            return;
          }
          const plan = contractSessionPlan();
          const clip = await renderClip(OPENING, plan.voice, plan.language);
          expect(clip.contentType).toBe(format.contentType);
          const bytes = new Uint8Array(await readAll(clip.body));
          expect(declaredAudioFormat(bytes)).toEqual({
            contentType: format.contentType,
            sampleRateHz: format.sampleRateHz,
            channels: 1,
          });
        }),
        TEST_OPTIONS,
      );
    });

    describe('credentials and binding (7.5, Q4)', () => {
      it(
        'sipUri gives the SIP address where the vendor takes calls for the credential, whatever the instance is bound to (7.1, 7.5, 9.2)',
        run(async ({ subject: engine, driver }) => {
          const credentials = await contractCredentials(driver);
          const others = [
            await driver.bound({ orgId: credentials.orgId }),
            await driver.bound({ credential: credentials.default }),
          ];
          for (const credential of [credentials.default, credentials.org]) {
            const uri = await engine.sipUri(credential);
            expect(uri).toMatch(/^sips?:\S+$/);
            expect(uri).toBe(await driver.sipUriOf(credential));
            for (const other of others) expect(await other.sipUri(credential)).toBe(uri);
          }
        }),
        TEST_OPTIONS,
      );

      it(
        'check resolves for a credential the vendor takes, and throws a VendorError auth for one it refuses (7.5 Validation, 13.4)',
        run(async ({ subject: engine, driver }) => {
          const credentials = await driver.credentials();
          await engine.check(credentials.default);
          await engine.check(credentials.org);
          await driver.refuseCredential(credentials.org);
          const refused = await vendorError(() => engine.check(credentials.org));
          expect(refused.kind).toBe('auth');
          expect(refused.adapter).toBe(engine.id);
          await engine.check(credentials.default);
        }),
        TEST_OPTIONS,
      );

      it(
        'check uses the credential it is given, whatever the instance is bound to (7.5 Validation)',
        run(async ({ driver }) => {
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
        }),
        TEST_OPTIONS,
      );

      it(
        'prepare, where present on the engine, is present on every bound instance, completes for a credential and uses it, whatever the instance is bound to (7.3)',
        run(async ({ subject: engine, driver }) => {
          const credentials = await driver.credentials();
          const bound = await driver.bound({ credential: credentials.default });
          expect(bound.prepare !== undefined).toBe(engine.prepare !== undefined);
          // An engine that needs nothing created at its vendor has no prepare (10.6).
          if (bound.prepare === undefined) return;
          const prepare = bound.prepare.bind(bound);
          const made = await requestsFromNow(driver);
          expect(await prepare(credentials.org)).toBeUndefined();
          for (const request of await made()) expect(request.credential).toEqual(credentialRef(credentials.org));
        }),
        TEST_OPTIONS,
      );

      it(
        "requests about a call use the bound credential: the organization's current one, exactly the one given, or the default (Q4, 7.5)",
        run(async ({ driver }) => {
          const credentials = await contractCredentials(driver);
          const cases: Array<{ binding: CredentialBinding | undefined; through: Credential }> = [
            { binding: { orgId: credentials.orgId }, through: credentials.org },
            { binding: { credential: credentials.org }, through: credentials.org },
            { binding: undefined, through: credentials.default },
          ];
          for (const { binding, through } of cases) {
            const engine = await driver.bound(binding);
            const { call } = await incomingCall(engine, driver, {
              routeToken: through.routeToken,
              from: CALLER,
              to: ORG_NUMBER,
            });
            const made = await requestsFromNow(driver);
            await answer(engine, call);
            await engine.transfer(call.engineCallId, TRANSFER_TO);
            await engine.hangUp(call.engineCallId);
            expectAllUsed(await made(), credentialRef(through), ['transfer', 'hangUp']);
          }
        }),
        TEST_OPTIONS,
      );

      it(
        "renderClip, where can.fixtures, uses the bound credential: the organization's current one, exactly the one given, or the default (Q4, 7.5)",
        run(async ({ driver }) => {
          const credentials = await contractCredentials(driver);
          const cases: Array<{ binding: CredentialBinding | undefined; through: Credential }> = [
            { binding: { orgId: credentials.orgId }, through: credentials.org },
            { binding: { credential: credentials.org }, through: credentials.org },
            { binding: undefined, through: credentials.default },
          ];
          const plan = contractSessionPlan();
          for (const { binding, through } of cases) {
            const engine = await driver.bound(binding);
            const renderClip = clips(engine);
            if (renderClip === null) return;
            const made = await requestsFromNow(driver);
            await readAll((await renderClip(OPENING, plan.voice, plan.language)).body);
            expectAllUsed(await made(), credentialRef(through), ['renderClip']);
          }
        }),
        TEST_OPTIONS,
      );

      it(
        'a call answered with one credential is followed, transferred and hung up with it at that version, even after the organization saves a new key (7.5 Per call; 16)',
        run(async ({ driver }) => {
          const credentials = await contractCredentials(driver);
          const caller = { routeToken: credentials.org.routeToken, from: CALLER, to: ORG_NUMBER };
          const setup = await driver.bound({ orgId: credentials.orgId });
          const { call } = await incomingCall(setup, driver, caller);
          const kept = credentialRef(call.credential);
          const made = await requestsFromNow(driver);
          const answering = await driver.bound({ credential: call.credential });
          await answer(answering, call);
          const session = await answering.follow(call.engineCallId, () => {});
          const saved = await driver.saveNewKey();
          expect(saved.id).toBe(call.credential.id);
          expect(saved.version).toBeGreaterThan(call.credential.version);
          // The runner binds to the call's own credential, read back at its version (7.5 "Per call").
          const runner = await driver.bound({ credential: call.credential });
          await runner.transfer(call.engineCallId, TRANSFER_TO);
          await runner.hangUp(call.engineCallId);
          expect((await settled(session.closed, 'the session to close')).reason).toBe('ended');
          expectAllUsed(await made(), kept, ['follow', 'transfer', 'hangUp']);
          // New work for the organization takes the new key from the next call (7.5 "Cache").
          const next = await incomingCall(setup, driver, caller);
          const madeNext = await requestsFromNow(driver);
          await answer(setup, next.call);
          await setup.transfer(next.call.engineCallId, TRANSFER_TO);
          expectAllUsed(await madeNext(), credentialRef(saved), ['transfer']);
        }),
        TEST_OPTIONS,
      );

      it(
        "a call's recording is read with the call's own credential at its version, after a new key was saved (7.5 Per call)",
        run(async ({ driver }) => {
          const credentials = await contractCredentials(driver);
          const caller = { routeToken: credentials.org.routeToken, from: CALLER, to: ORG_NUMBER };
          const { call } = await incomingCall(await driver.bound({ orgId: credentials.orgId }), driver, caller);
          const pinned = await driver.bound({ credential: call.credential });
          await answer(pinned, call);
          await driver.endCall(call.engineCallId, { recording: RECORDING });
          await driver.saveNewKey();
          const made = await requestsFromNow(driver);
          const job = await driver.bound({ credential: call.credential });
          await expectRecording(await job.recording(call.engineCallId), RECORDING);
          expectAllUsed(await made(), credentialRef(call.credential), ['recording']);
        }),
        TEST_OPTIONS,
      );

      it(
        'Out-A: placeCall uses the bound credential, and a placed call keeps it after the organization saves a new key (4.2, Q4, 7.5)',
        run(async ({ subject: engine, driver }) => {
          // An engine that can't dial out has no placeCall (can.outboundSip).
          if (outA(engine) === null) return;
          const credentials = await contractCredentials(driver);
          const plan = contractSessionPlan({ direction: 'outbound' });
          const place = async (binding: CredentialBinding | undefined): Promise<string> => {
            const bound = await driver.bound(binding);
            const placeCall = present(bound.placeCall?.bind(bound), 'placeCall on a bound instance');
            return (await placeCall({ to: CALLEE, from: ORG_NUMBER, trunk: TRUNK, plan })).engineCallId;
          };
          const cases: Array<{ binding: CredentialBinding | undefined; expected: Credential }> = [
            { binding: { orgId: credentials.orgId }, expected: credentials.org },
            { binding: { credential: credentials.org }, expected: credentials.org },
            { binding: undefined, expected: credentials.default },
          ];
          for (const { binding, expected } of cases) {
            const made = await requestsFromNow(driver);
            await place(binding);
            expectAllUsed(await made(), credentialRef(expected), ['placeCall']);
          }
          const first = await place({ credential: credentials.org });
          const saved = await driver.saveNewKey();
          const madeNext = await requestsFromNow(driver);
          await place({ orgId: credentials.orgId });
          expectAllUsed(await madeNext(), credentialRef(saved), ['placeCall']);
          const madeHangUp = await requestsFromNow(driver);
          await (await driver.bound({ credential: credentials.org })).hangUp(first);
          expectAllUsed(await madeHangUp(), credentialRef(credentials.org), ['hangUp']);
          expect(await driver.callIsUp(first)).toBe(false);
        }),
        TEST_OPTIONS,
      );
    });

    describe('Out-A: the engine dials (4.2)', () => {
      it(
        'placeCall, where can.outboundSip, dials the callee from the caller ID through the trunk termination, with its SIP credentials and the plan (4.2, 10.2, NF-7)',
        run(async ({ subject: engine, driver }) => {
          const placeCall = outA(engine);
          if (placeCall === null) return;
          const plan = contractSessionPlan({ direction: 'outbound' });
          const { engineCallId } = await placeCall({ to: CALLEE, from: ORG_NUMBER, trunk: TRUNK, plan });
          expect(engineCallId.length).toBeGreaterThan(0);
          expect(await driver.dialledCall(engineCallId)).toEqual({
            to: CALLEE,
            from: ORG_NUMBER,
            terminationUri: TRUNK.uri,
            auth: { username: TRUNK.auth.username, password: TRUNK.auth.password.reveal() },
          });
          expectPlan(present(await driver.receivedPlan(engineCallId, null), 'the plan the engine received'), plan);
        }),
        TEST_OPTIONS,
      );

      it(
        'placeCall, where can.outboundSip, refuses a plan whose greeting has no text, before any vendor request (10.4; checkSessionPlan)',
        run(async ({ subject: engine, driver }) => {
          const placeCall = outA(engine);
          if (placeCall === null) return;
          const since = await requestsFromNow(driver);
          const plan = contractSessionPlan({
            direction: 'outbound',
            greeting: { notice: null, text: '', fixtureUrl: FIXTURE_URL },
          });
          const outcome = await outcomeOf(async () => placeCall({ to: CALLEE, from: ORG_NUMBER, trunk: TRUNK, plan }));
          expect(outcome).toMatchObject({ ok: false });
          if (!outcome.ok) expect(outcome.error).toBeInstanceOf(TypeError);
          expect(await since()).toEqual([]);
        }),
        TEST_OPTIONS,
      );

      it(
        'an Out-A call, where can.outboundSip, reports its progress as ringing, then answered (4.2, 10.2 transport.*)',
        run(async ({ subject: engine, driver }) => {
          const placeCall = outA(engine);
          if (placeCall === null) return;
          const plan = contractSessionPlan({ direction: 'outbound' });
          const { engineCallId } = await placeCall({ to: CALLEE, from: ORG_NUMBER, trunk: TRUNK, plan });
          const { session, received, invalid } = await follow(engine, engineCallId);
          await driver.emit(engineCallId, { type: 'ringing' });
          await driver.emit(engineCallId, { type: 'answered' });
          const progress = () =>
            received.flatMap((event) => (event.type === 'ringing' || event.type === 'answered' ? [event.type] : []));
          await eventually(() => progress().length >= 2, 'the progress events');
          expect(progress()).toEqual(['ringing', 'answered']);
          expect(invalid).toEqual([]);
          await session.detach();
        }),
        TEST_OPTIONS,
      );
    });

    describe('vendor failures (7.3)', () => {
      testOrSkip(
        options.skip,
        'failures',
        'answer reports a vendor failure as ok: false with its kind, never by throwing, and reject(call, 503) on the same engine then passes the call on (6.2, 7.1, 7.3, Q7)',
        run(async ({ subject: engine, driver }) => {
          const failNext = driverMethod(driver, 'failNext');
          const { routeToken } = (await driver.credentials()).default;
          for (const kind of VENDOR_FAILURE_KINDS) {
            const { call } = await incomingCall(engine, driver, { routeToken, from: CALLER, to: ORG_NUMBER });
            if (!(await failNext('answer', kind))) {
              // The engine takes its plan in the webhook's response: answering makes no request that can fail.
              const made = await requestsFromNow(driver);
              expect(await engine.answer(call, contractSessionPlan())).toMatchObject({ ok: true });
              expect((await made()).map((request) => request.method)).not.toContain('answer');
              return;
            }
            const result = await engine.answer(call, contractSessionPlan());
            expect(result).toMatchObject({ ok: false, failure: kind });
            if (!result.ok) expect(typeof result.detail).toBe('string');
            const { webhookResponse } = await engine.reject(call, SIP_REJECT_STATUS.PASS_ON);
            expectWebhookResponse(webhookResponse);
            expect(await driver.rejectedWith(call.engineCallId, webhookResponse)).toBe(SIP_REJECT_STATUS.PASS_ON);
          }
        }),
        TEST_OPTIONS,
      );

      for (const point of VOICE_ENGINE_FAILURE_POINTS) {
        if (point === 'answer') continue;
        testOrSkip(
          options.skip,
          'failures',
          `${point} throws a VendorError with the failure's kind and the engine's id (7.3)`,
          run(async ({ subject: engine, driver }) => {
            const failNext = driverMethod(driver, 'failNext');
            const credential = (await driver.credentials()).default;
            for (const kind of VENDOR_FAILURE_KINDS) {
              const attempt = await attemptAt(engine, driver, point, credential);
              if (attempt === null) {
                // The engine lacks the method, which its capabilities must allow (10.6).
                expect({ point, mayLack: mayLack(point, engine.can) }).toEqual({ point, mayLack: true });
                return;
              }
              if (!(await failNext(point, kind))) {
                // The driver says the method makes no vendor request on this engine: it must make none.
                const made = await requestsFromNow(driver);
                await attempt();
                expect((await made()).map((request) => request.method)).not.toContain(point);
                return;
              }
              const outcome = await outcomeOf(attempt);
              if (point === 'recording' && kind === 'not_found' && outcome.ok) {
                // A 404 for a recording can't be told apart from one still being prepared (RecordingState).
                expect(outcome.value).toMatchObject({ status: 'pending' });
                continue;
              }
              if (outcome.ok) throw new Error(`expected a VendorError ${kind} from ${point}, but it succeeded`);
              if (!isVendorError(outcome.error)) throw outcome.error;
              expect({ kind: outcome.error.kind, adapter: outcome.error.adapter }).toEqual({
                kind,
                adapter: engine.id,
              });
            }
          }),
          TEST_OPTIONS,
        );
      }

      testOrSkip(
        options.skip,
        'failures',
        'check resolves again once the vendor recovers, after a failure of any kind: it keeps no failure (7.3, "one probe is allowed through"; Q80)',
        run(async ({ subject: engine, driver }) => {
          const failNext = driverMethod(driver, 'failNext');
          const credential = (await driver.credentials()).default;
          for (const kind of VENDOR_FAILURE_KINDS) {
            // check proves the credential works, so it always asks the vendor (7.5 Validation, 13.4).
            expect({ kind, planned: await failNext('check', kind) }).toEqual({ kind, planned: true });
            expect({ kind, failed: (await vendorError(() => engine.check(credential))).kind }).toEqual({
              kind,
              failed: kind,
            });
            await engine.check(credential);
          }
        }),
        TEST_OPTIONS,
      );
    });
  });
}
