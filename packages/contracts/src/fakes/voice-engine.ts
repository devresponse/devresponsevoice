// FakeVoiceEngine: an in-memory voice engine (10.6) for tests, and the fake webhook signature and
// fake default credentials that FakeCarrier shares. W1-SETUP, W1-RUN and W2-DIAL test against it.
//
// PROVISIONAL (20.1 row 1): built from the webhooks in 10.1 and the provider calls and sideband
// messages in 10.2, not from recorded traffic. Phase 0's recordings replace this behaviour (P0-2);
// adapters keep passing the same suite. The wire format below (paths, event types, bodies and the
// signature) is the fake's own and imitates no vendor exactly.
//
// Credentials (7.5, Q4). One vendor side serves every instance made from a fake with `bound()`, as
// one vendor serves every adapter instance. An instance is bound the way the adapter lookup binds an
// adapter (CredentialBinding): to an organization (`credentialFor` at each request), to exactly one
// credential, or to the operator's default (`byId('env:<vendor>')`). Methods that take a credential
// use it. The vendor side logs every request with the credential it used (`requests()`) and treats a
// credential's ID as an account: a call belongs to the account that received or placed it, and a
// request about a call from another account fails as `not_found`, as a vendor answers 404 for an
// object in another project. Every version of a credential works until the test refuses it
// (`refuseCredential`), so a call keeps working on the key it started with (7.5 "Per call"); a
// refused one fails as `auth` until `acceptCredential`. A credential of another vendor fails as `invalid_request`. A credential
// with no webhook secret yet verifies no webhook (7.5 "Webhooks"); the fake signs its webhooks with an
// empty key, as a forger could.
//
// Time. The fake reads one clock (`now`). Every webhook it signs carries the time it signed, which the
// signature covers, as the contract assumes of all three engines (QUESTIONS.md Q200). verifyWebhook
// refuses a webhook signed more than INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before or after now (12;
// VerifiedHook.signedAt). Events are stamped with it too.
//
// The fake is also the driver of its own vendor side, so voiceEngineContract runs against it in
// test/voice-engine.test.ts, with the instance test/telephony-fixtures.ts builds: it implements
// VoiceEngineDriver but for the credential store (`credentials` and `saveNewKey`) and the clock
// (`setNow`), which the test holds. Test controls are its public methods after `prepare`; none is part
// of the VoiceEngine interface.

import { z } from 'zod';
import type { Direction, E164, LanguageTag, OrgId } from '../common.ts';
import { E164Schema, LanguageTagSchema, TimestampSchema } from '../common.ts';
import { INBOUND_WEBHOOKS } from '../constants.ts';
import type {
  VoiceEngineCallEnd,
  VoiceEngineDialledCall,
  VoiceEngineDriver,
  VoiceEngineEventsHookInput,
  VoiceEngineFailurePoint,
  VoiceEngineIncomingCallInput,
  VoiceEngineOtherHookInput,
  VoiceEngineReceivedPlan,
  VoiceEngineSessionInput,
  VoiceEngineSignedCall,
  VoiceEngineVendorRequest,
  VoiceEventInput,
} from '../suites/voice-engine.ts';
import type { Credential, CredentialOf, CredentialRef, CredentialResolver, Vendor } from '../vendors/credentials.ts';
import { CREDENTIAL_VENDORS, credentialRef, Secret } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';
import { VendorError } from '../vendors/errors.ts';
import type { RawRequest, VerifiedHook, WebhookResponse } from '../vendors/http.ts';
import type {
  AnswerResult,
  EngineCapabilities,
  EngineId,
  EngineRecording,
  FixtureFormat,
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
  checkSessionPlan,
  FixtureFormatSchema,
  VoiceEventSchema,
  WebhookVoiceEventsSchema,
} from '../vendors/voice-engine.ts';

// Shared by the telephony fakes: the fake webhook signature -----------------------------------------
// Real vendors each sign their own way (10.1), and their adapters check that. The telephony fakes all
// sign the same way: the header below carries `v1=` and the lowercase hex HMAC-SHA256, keyed with the
// UTF-8 bytes of the credential's webhook secret, of: `t=`, the time signed in whole seconds since the
// epoch and a newline, where the request carries one (TELEPHONY_FAKE_SIGNED_AT_HEADER); the request's
// URL in UTF-8 and a newline (0x0a); and the body's exact bytes. The URL is covered because an adapter
// trusts what its own callback URLs carry (VerifiedHook.query), as Twilio signs the URL. Webhook URLs
// follow 10.1: `https://edge.example.test/hooks/{vendor}/{routeToken}[/{kind}]`.

/** The header that carries a telephony fake's webhook signature (10.1). */
export const TELEPHONY_FAKE_SIGNATURE_HEADER = 'x-fake-signature';

/**
 * The header that carries the time a telephony fake signed a webhook, in whole seconds since the
 * epoch, where the vendor signs one (VerifiedHook.signedAt). The signature covers it.
 */
export const TELEPHONY_FAKE_SIGNED_AT_HEADER = 'x-fake-signed-at';

/** The edge's public origin in the telephony fakes' webhook URLs (10.1; ToolAccess.edgeUrl). */
export const TELEPHONY_FAKE_EDGE_ORIGIN = 'https://edge.example.test';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const SIGNED_AT_SECONDS = /^\d{1,15}$/;

/**
 * The secret a credential's webhooks are signed with (7.5, 10.1): the webhook secret, or the auth
 * token for Twilio. Null when the credential has none, or an empty one: the fakes then accept no
 * webhook for it, and never check one with an empty key.
 */
export function telephonyFakeWebhookSecret(credential: Credential): string | null {
  const secret = credential.vendor === 'twilio' ? credential.authToken : credential.webhookSecret;
  const value = secret?.reveal() ?? null;
  return value === null || value.length === 0 ? null : value;
}

/**
 * The HMAC key for a secret. An empty secret is keyed as one zero byte, which HMAC pads to the same
 * block as no key at all (RFC 2104), because WebCrypto refuses an empty key: the signature is the one
 * a forger computes with no key. Verification never uses an empty secret.
 */
async function hmacKey(secret: string) {
  const bytes = secret.length === 0 ? new Uint8Array(1) : encoder.encode(secret);
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/** A time as the fake signs it: whole seconds since the epoch, in decimal. */
function epochSeconds(at: Date): string {
  return String(Math.floor(at.getTime() / 1000));
}

/** What the fake signature covers: the signed time where there is one, the URL in UTF-8, a newline, then the body's bytes. */
function signedBytes(url: string, body: Uint8Array, signedAtSeconds: string | null): Uint8Array<ArrayBuffer> {
  const head = encoder.encode(`${signedAtSeconds === null ? '' : `t=${signedAtSeconds}\n`}${url}\n`);
  const bytes = new Uint8Array(head.length + body.length);
  bytes.set(head);
  bytes.set(body, head.length);
  return bytes;
}

/**
 * The signature header's value for a request to `url` with this body (10.1), signed at `signedAt`
 * where the vendor signs a time: `v1=` and the hex HMAC-SHA256.
 */
export async function telephonyFakeSignature(
  secret: string,
  url: string,
  body: Uint8Array,
  signedAt: Date | null = null,
): Promise<string> {
  const seconds = signedAt === null ? null : epochSeconds(signedAt);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), signedBytes(url, body, seconds)));
  return `v1=${Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Whether a request carries a valid fake signature for this secret, over its signed time where it
 * carries one, its URL and its body (10.1). Constant time. Always false for an empty secret: a
 * credential with no webhook secret verifies nothing (7.5 "Webhooks").
 */
export async function verifyTelephonyFakeRequest(secret: string, request: RawRequest): Promise<boolean> {
  if (secret.length === 0) return false;
  const signature = headerValue(request.headers, TELEPHONY_FAKE_SIGNATURE_HEADER);
  const hex = signature?.startsWith('v1=') ? signature.slice(3) : '';
  if (hex.length !== 64 || !/^[0-9a-f]+$/.test(hex)) return false;
  const signedAt = headerValue(request.headers, TELEPHONY_FAKE_SIGNED_AT_HEADER) ?? null;
  if (signedAt !== null && !SIGNED_AT_SECONDS.test(signedAt)) return false;
  const mac = new Uint8Array(hex.length / 2);
  for (let i = 0; i < mac.length; i++) mac[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.verify('HMAC', await hmacKey(secret), mac, signedBytes(request.url, request.body, signedAt));
}

/**
 * The time a request says it was signed (TELEPHONY_FAKE_SIGNED_AT_HEADER), or null when it carries
 * none. Trust it only once verifyTelephonyFakeRequest passed: the signature covers it.
 */
export function telephonyFakeSignedAt(request: RawRequest): Date | null {
  const value = headerValue(request.headers, TELEPHONY_FAKE_SIGNED_AT_HEADER);
  return value !== undefined && SIGNED_AT_SECONDS.test(value) ? new Date(Number(value) * 1000) : null;
}

/** Whether a webhook signed at `signedAt` is fresh at `now`: at most INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before or after it (12). */
export function telephonyFakeWithinReplayWindow(signedAt: Date, now: Date): boolean {
  return Math.abs(now.getTime() - signedAt.getTime()) <= INBOUND_WEBHOOKS.REPLAY_WINDOW_MS;
}

/** A webhook URL on a 10.1 path: `{origin}/hooks/{vendor}/{routeToken}[/{kind}]`. */
export function telephonyFakeHookUrl(vendor: Vendor, routeToken: string, kind: string | null = null): string {
  const path = `/hooks/${vendor}/${encodeURIComponent(routeToken)}`;
  return `${TELEPHONY_FAKE_EDGE_ORIGIN}${path}${kind === null ? '' : `/${encodeURIComponent(kind)}`}`;
}

/**
 * What a webhook URL says beyond its route (10.1; VerifiedHook): the `{kind}` path segment after the
 * route token, or null where there is none, and the query parameters.
 */
export function telephonyFakeHookParts(
  url: string,
  routeToken: string,
): { kind: string | null; query: Record<string, string> } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: null, query: {} };
  }
  const segments = parsed.pathname
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(decodedSegment);
  const at = segments.indexOf(routeToken);
  return { kind: at < 0 ? null : (segments[at + 1] ?? null), query: Object.fromEntries(parsed.searchParams) };
}

/** A fake webhook to sign (10.1). */
export interface TelephonyFakeRequestInput {
  /** The public URL the vendor calls, with its query: see telephonyFakeHookUrl. */
  url: string;
  contentType: string;
  body: Uint8Array;
  /** Signs the URL and body; see telephonyFakeWebhookSecret. */
  secret: string;
  /**
   * The time the vendor signs, which the signature covers (TELEPHONY_FAKE_SIGNED_AT_HEADER;
   * VerifiedHook.signedAt). Absent or null for a vendor that signs none, such as Twilio.
   */
  signedAt?: Date | null;
}

/** A webhook request as the edge receives it (10.1), signed with the fake signature. */
export async function signedTelephonyFakeRequest(input: TelephonyFakeRequestInput): Promise<RawRequest> {
  const signedAt = input.signedAt ?? null;
  const headers: Record<string, string> = {
    'content-type': input.contentType,
    [TELEPHONY_FAKE_SIGNATURE_HEADER]: await telephonyFakeSignature(input.secret, input.url, input.body, signedAt),
  };
  if (signedAt !== null) headers[TELEPHONY_FAKE_SIGNED_AT_HEADER] = epochSeconds(signedAt);
  return { method: 'POST', url: input.url, headers, body: input.body };
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value;
  return undefined;
}

function decodedSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

// Shared by the telephony fakes: credentials -----------------------------------------------------------

/**
 * What a telephony fake reads of the credentials (7.5): `credentialFor` for an instance bound to an
 * organization, `byId` for the operator's default, `byRouteToken` for webhooks (10.1). A
 * CredentialResolver, such as FakeCredentialResolver, fits.
 */
export type TelephonyFakeCredentialLookup = Pick<CredentialResolver, 'credentialFor' | 'byRouteToken' | 'byId'>;

/**
 * The operator's fake default credential for a vendor (7.5 "Default credential"): `env:<vendor>` at
 * version 1, route token `rt_env_<vendor>`, and test-only keys and webhook secret.
 */
export function telephonyFakeDefaultCredential(vendor: Vendor): Credential {
  const meta = {
    id: `env:${vendor}`,
    source: 'default',
    orgId: null,
    routeToken: `rt_env_${vendor}`,
    version: 1,
  } as const;
  switch (vendor) {
    case 'openai':
      return {
        ...meta,
        vendor,
        projectId: 'proj_fake_env',
        apiKey: new Secret('fake-openai-env-key'),
        webhookSecret: new Secret('fake-openai-env-webhook-secret'),
      };
    case 'twilio':
      return {
        ...meta,
        vendor,
        accountSid: 'AC-fake-env',
        apiKeySid: 'SK-fake-env',
        apiKeySecret: new Secret('fake-twilio-env-key-secret'),
        authToken: new Secret('fake-twilio-env-auth-token'),
      };
    default:
      return {
        ...meta,
        vendor,
        apiKey: new Secret(`fake-${vendor}-env-key`),
        webhookSecret: new Secret(`fake-${vendor}-env-webhook-secret`),
      };
  }
}

/**
 * A credential lookup that knows only the operator's fake defaults (telephonyFakeDefaultCredential):
 * every organization is on the default (7.5 "Resolution"). The telephony fakes use it when given none.
 */
export function telephonyFakeDefaultResolver(): TelephonyFakeCredentialLookup {
  const defaults = CREDENTIAL_VENDORS.map(telephonyFakeDefaultCredential);
  return {
    async credentialFor<V extends Vendor>(_orgId: OrgId, vendor: V): Promise<CredentialOf<V>> {
      const found = defaults.find((credential): credential is CredentialOf<V> => credential.vendor === vendor);
      if (found === undefined) throw new Error(`no default ${vendor} credential`);
      return found;
    },
    async byRouteToken(vendor, routeToken) {
      return (
        defaults.find((credential) => credential.vendor === vendor && credential.routeToken === routeToken) ?? null
      );
    },
    async byId(id, version) {
      const found = defaults.find((credential) => credential.id === id);
      return found !== undefined && (version === undefined || version === found.version) ? found : null;
    },
  };
}

// The fake engine's wire format (provisional) ------------------------------------------------------------

/** The body of every fake engine webhook (10.1). */
export const FakeEngineHookBodySchema = z.strictObject({
  /** The provider's event ID: handlers are idempotent on it (10.1). */
  id: z.string().min(1),
  /** `live.transport.incoming` on GPT-Live (10.1); the fake's own names elsewhere. */
  type: z.string().min(1),
  created_at: TimestampSchema,
  data: z.record(z.string(), z.unknown()),
});
/** A fake engine webhook's JSON body (10.1): FakeEngineHookBodySchema. */
export type FakeEngineHookBody = z.infer<typeof FakeEngineHookBodySchema>;

/** `data` of an incoming-call webhook (9.1 step 2, 2b). */
export const FakeEngineIncomingDataSchema = z.strictObject({
  call_id: z.string().min(1),
  /** E.164, or the carrier's text for a withheld number, such as `anonymous`. */
  from: z.string().min(1),
  /**
   * The To as the engine received it: the dialled number in E.164, or the engine's SIP address where
   * the carrier sent the call there itself, as it sends an Out-B bridge (9.2 step 2).
   */
  to: z.string().min(1),
  /** SIP headers passed on: `x-dr-task` on an Out-B bridge (9.2). */
  sip_headers: z.record(z.string(), z.string()),
});
/** An incoming call's `data` (9.1 step 2): FakeEngineIncomingDataSchema. */
export type FakeEngineIncomingData = z.infer<typeof FakeEngineIncomingDataSchema>;

const wireEventStamp = {
  /** The provider's event ID (10.1). */
  id: z.string().min(1),
  at: TimestampSchema,
};
const wireSpeaker = z.enum(['caller', 'agent']);

/** One call event in a fake engine's events webhook (10.1, 10.6): a VoiceEvent in snake_case JSON. */
export const FakeEngineEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...wireEventStamp, type: z.literal('started') }),
  z.strictObject({ ...wireEventStamp, type: z.literal('ringing') }),
  z.strictObject({ ...wireEventStamp, type: z.literal('answered'), machine: z.boolean().optional() }),
  z.strictObject({
    ...wireEventStamp,
    type: z.literal('failed'),
    phase: z.enum(['pre_ring', 'ringing', 'after_answer']),
    /** The final SIP response, or null where the engine reports none (VoiceEvent `failed`). */
    sip_code: z.number().int().min(300).max(699).nullable(),
    code: z.string().optional(),
  }),
  z.strictObject({
    ...wireEventStamp,
    type: z.literal('said'),
    who: wireSpeaker,
    text: z.string(),
    final: z.boolean(),
  }),
  z.strictObject({
    ...wireEventStamp,
    type: z.literal('audio-level'),
    who: wireSpeaker,
    rms: z.number().nonnegative(),
    tone_1k: z.boolean().optional(),
  }),
  z.strictObject({ ...wireEventStamp, type: z.literal('key'), key: z.string().regex(/^[0-9*#A-D]$/) }),
  z.strictObject({
    ...wireEventStamp,
    type: z.literal('question'),
    delegation_id: z.string().min(1),
    text: z.string(),
  }),
  z.strictObject({ ...wireEventStamp, type: z.literal('usage'), billed_seconds: z.number().int().nonnegative() }),
  z.strictObject({ ...wireEventStamp, type: z.literal('ended'), reason: z.string() }),
]);
/** One call event on the fake's wire (10.1, 10.6 VoiceEvent): FakeEngineEventSchema. */
export type FakeEngineEvent = z.infer<typeof FakeEngineEventSchema>;

/** `data` of an events webhook: Ultravox's call events, ElevenLabs' post-call transcript (10.1). */
export const FakeEngineEventsDataSchema = z.strictObject({
  call_id: z.string().min(1),
  /** In the order they happened. */
  events: z.array(FakeEngineEventSchema),
});
/** An events webhook's `data` (10.1): FakeEngineEventsDataSchema. */
export type FakeEngineEventsData = z.infer<typeof FakeEngineEventsDataSchema>;

/** The plan Ultravox and ElevenLabs take in the webhook's own response (9.1 step 3b): first message, HTTPS tools. */
export const FakeEnginePlanBodySchema = z.strictObject({
  instructions: z.string(),
  /** The platform's notice, then the greeting's text (IN-1; GreetingPlan.notice). */
  first_message: z.string(),
  voice: z.string(),
  language: LanguageTagSchema,
  max_duration_seconds: z.number().int().nonnegative(),
  /** Whether the vendor may keep a copy of the conversation (SessionPlan.vendorStoresConversation; 10.2, 12). */
  store: z.boolean(),
  tools: z.strictObject({
    /** The call token, sent as each tool call's authorization (6.3, 10.3). */
    authorization: z.string(),
    /** `{edgeUrl}/tools/{name}` for each allowed tool (4.3, 10.3). */
    endpoints: z.array(z.strictObject({ name: z.string(), url: z.string() })),
  }),
});
/** The plan in a webhook response (9.1 step 3b): FakeEnginePlanBodySchema. */
export type FakeEnginePlanBody = z.infer<typeof FakeEnginePlanBodySchema>;

/** The rejection Ultravox and ElevenLabs take in the webhook's own response (IN-7; 9.1 step 3b). */
export const FakeEngineRejectBodySchema = z.strictObject({
  reject: z.strictObject({ sip_status: z.union([z.literal(404), z.literal(503), z.literal(603)]) }),
});
/** The rejection in a webhook response (IN-7; 9.1 step 3b): FakeEngineRejectBodySchema. */
export type FakeEngineRejectBody = z.infer<typeof FakeEngineRejectBodySchema>;

interface HookRoute {
  /** The body's `type`. */
  type: string;
  /** The URL's `{kind}` segment (10.1). */
  kind: string | null;
}

interface EngineWire {
  vendor: Vendor;
  incoming: HookRoute;
  /** Call events by webhook (10.1), or null where they arrive only through `follow`. */
  events: HookRoute | null;
  /** A webhook about something else, for parseIncoming and parseEvents to pass over. */
  other: HookRoute;
  /** Takes the plan in the incoming webhook's own response (9.1 step 3b) instead of an accept request (step 4). */
  planInResponse: boolean;
  /** How the engine's model reaches our tools (ToolAccess.edgeUrl; 4.3, 10.3). */
  tools: 'mcp' | 'https';
}

// The routes are 10.1's. Only GPT-Live's incoming type comes from the design; the rest are the fake's.
const WIRE: Readonly<Record<EngineId, EngineWire>> = {
  'gpt-live': {
    vendor: 'openai',
    incoming: { type: 'live.transport.incoming', kind: null },
    events: null,
    other: { type: 'batch.completed', kind: null },
    planInResponse: false,
    tools: 'mcp',
  },
  ultravox: {
    vendor: 'ultravox',
    incoming: { type: 'call.incoming', kind: null },
    events: { type: 'call.events', kind: null },
    other: { type: 'webhook.test', kind: null },
    planInResponse: true,
    tools: 'https',
  },
  elevenlabs: {
    vendor: 'elevenlabs',
    incoming: { type: 'conversation_initiation', kind: 'conversation-initiation' },
    events: { type: 'post_call_transcription', kind: 'post-call' },
    other: { type: 'post_call_audio', kind: 'post-call-audio' },
    planInResponse: true,
    tools: 'https',
  },
};

/**
 * The audio GPT-Live plays clips in (provisional until phase 0): 24 kHz mono WAV, the rate of its PCM
 * audio. A fake engine given fixtures without a format uses it too.
 */
export const FAKE_ENGINE_FIXTURE_FORMAT: Readonly<FixtureFormat> = Object.freeze({
  contentType: 'audio/wav',
  sampleRateHz: 24_000,
  channels: 1,
});

/**
 * What each engine can do, as 10.2 and 4.1 describe it (provisional until phase 0).
 * - GPT-Live: everything: Out-A (`POST /v1/live/sessions`), `fixture.play` (FAKE_ENGINE_FIXTURE_FORMAT),
 *   `transport.dtmf.received`, the sideband (`wss …/attach`) and client delegation
 *   (`session.delegation.created`).
 * - Ultravox: outgoing SIP calls (10.2; "verify" in 4.1). Its greeting is a first message, keypad digits
 *   reach the model as text (4.1), the runner follows call events rather than a sideband, and its
 *   tools are HTTP tools: no fixtures, keypad events, sideband or client delegation.
 * - ElevenLabs: an outbound SIP call (10.2; "verify" in 4.1), `first_message`, digits that reach the
 *   model (4.1), conversation data rather than a sideband: the same.
 */
export const FAKE_ENGINE_CAPABILITIES: Readonly<Record<EngineId, Readonly<EngineCapabilities>>> = {
  'gpt-live': {
    outboundSip: true,
    fixtures: true,
    fixtureFormat: FAKE_ENGINE_FIXTURE_FORMAT,
    keypadEvents: true,
    sideband: true,
    clientDelegation: true,
  },
  ultravox: {
    outboundSip: true,
    fixtures: false,
    fixtureFormat: null,
    keypadEvents: false,
    sideband: false,
    clientDelegation: false,
  },
  elevenlabs: {
    outboundSip: true,
    fixtures: false,
    fixtureFormat: null,
    keypadEvents: false,
    sideband: false,
    clientDelegation: false,
  },
};

/** A mono 16-bit PCM WAV file of silence: `samples` samples at `sampleRateHz`. */
function wavSilence(sampleRateHz: number, samples: number): Uint8Array {
  const dataSize = samples * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRateHz, true); // samples per second
  view.setUint32(28, sampleRateHz * 2, true); // bytes per second
  view.setUint16(32, 2, true); // bytes per sample
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, dataSize, true);
  return bytes;
}

/** The recording an answered fake call keeps unless the test says otherwise (10.9): 10 ms of silence, an 8 kHz WAV. */
export function fakeEngineRecordingBytes(): Uint8Array {
  return wavSilence(8_000, 80);
}

/** The MPEG audio version bits (3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5) and sample rate index of each rate MP3 can carry. */
const MPEG_RATES: Readonly<Record<number, { version: number; index: number }>> = {
  44100: { version: 3, index: 0 },
  48000: { version: 3, index: 1 },
  32000: { version: 3, index: 2 },
  22050: { version: 2, index: 0 },
  24000: { version: 2, index: 1 },
  16000: { version: 2, index: 2 },
  11025: { version: 0, index: 0 },
  12000: { version: 0, index: 1 },
  8000: { version: 0, index: 2 },
};

/**
 * One mono MPEG Layer III frame at the rate, its audio left zero: 128 kbit/s on MPEG-1, 80 kbit/s on
 * MPEG-2 and 2.5 (bitrate index 9 on both). Null for a rate MP3 can't carry.
 */
function mpegFrame(sampleRateHz: number): Uint8Array | null {
  const rate = MPEG_RATES[sampleRateHz];
  if (rate === undefined) return null;
  const mpeg1 = rate.version === 3;
  const frame = new Uint8Array(Math.floor(((mpeg1 ? 144_000 : 72_000) * (mpeg1 ? 128 : 80)) / sampleRateHz));
  frame[0] = 0xff;
  frame[1] = 0xe0 | (rate.version << 3) | (0b01 << 1) | 1; // frame sync, version, Layer III, no CRC
  frame[2] = (0b1001 << 4) | (rate.index << 2); // bitrate index 9, sample rate, no padding
  frame[3] = 0b11 << 6; // mono
  return frame;
}

/**
 * The clip a fake engine renders in a fixture format (renderClip; 9.2 Opening, 11.3): 10 ms of silence
 * as a mono 16-bit WAV, or one mono MPEG Layer III frame. Throws for an MP3 rate MPEG can't carry.
 */
export function fakeEngineClipBytes(format: FixtureFormat): Uint8Array {
  if (format.contentType === 'audio/wav') return wavSilence(format.sampleRateHz, Math.ceil(format.sampleRateHz / 100));
  const frame = mpegFrame(format.sampleRateHz);
  if (frame === null) throw new Error(`FakeVoiceEngine: MP3 can't be at ${format.sampleRateHz} Hz`);
  return frame;
}

/**
 * The fixture format of an engine with these capabilities (EngineCapabilities.fixtureFormat): null
 * without fixtures; with them, the one given, else the preset's, else FAKE_ENGINE_FIXTURE_FORMAT.
 * Throws for a format that contradicts `fixtures`, isn't a FixtureFormat, or is an MP3 rate MPEG can't carry.
 */
function fixtureFormatFor(
  fixtures: boolean,
  given: FixtureFormat | null | undefined,
  preset: FixtureFormat | null,
): FixtureFormat | null {
  if (!fixtures) {
    if (given !== undefined && given !== null) {
      throw new Error('FakeVoiceEngine: an engine without fixtures has no fixtureFormat (EngineCapabilities)');
    }
    return null;
  }
  if (given === null) throw new Error('FakeVoiceEngine: an engine with fixtures needs a fixtureFormat');
  const format = FixtureFormatSchema.parse(given ?? preset ?? FAKE_ENGINE_FIXTURE_FORMAT);
  fakeEngineClipBytes(format);
  return Object.freeze(format);
}

// The fake engine ------------------------------------------------------------------------------------

const FAKE_EPOCH_MS = Date.UTC(2026, 0, 1);
const TEL_URI = /^tel:\+[1-9]\d{1,14}(;.*)?$/;
const RECORDING_TYPE = 'audio/wav';

type SipStatus = 404 | 503 | 603;
type SessionClose = Awaited<LiveSession['closed']>;

/** How a FakeVoiceEngine (10.6) is set up. */
export interface FakeVoiceEngineOptions {
  /** The engine to imitate (default `gpt-live`): its id and vendor, its capabilities, its webhooks, how it takes a plan. */
  engine?: EngineId;
  /**
   * Overrides some of the engine's capabilities (FAKE_ENGINE_CAPABILITIES). `fixtureFormat` follows
   * `fixtures` unless given: null without fixtures, the preset's or FAKE_ENGINE_FIXTURE_FORMAT with
   * them. One that contradicts `fixtures` throws.
   */
  can?: Partial<EngineCapabilities>;
  /** The credentials (7.5): see TelephonyFakeCredentialLookup. Default: telephonyFakeDefaultResolver(). */
  credentials?: TelephonyFakeCredentialLookup;
  /** Whose credential this instance's requests use (Q4, CredentialBinding). Default: the operator's. */
  bind?: CredentialBinding;
  /**
   * The clock: the time webhooks are signed at and checked against (the replay window, 12),
   * `receivedAt`, and event times. Default: stopped at 2026-01-01T00:00:00Z.
   */
  now?: () => Date;
}

/**
 * Where a fake call stands (9.1, 4.2). `incoming`: announced, not yet answered or rejected; `placed`: an
 * Out-A call not yet answered (emit `answered` to move it on); `ended`: over, through endCall, an `ended`
 * event or hangUp.
 */
export type FakeEngineCallState = 'incoming' | 'answered' | 'rejected' | 'placed' | 'ended';

/** A call as the fake engine's vendor side holds it (10.6): a copy, read with `call()` or `calls`. */
export interface FakeEngineCall {
  engineCallId: string;
  /** The ID of the credential whose account holds the call (7.5): the webhook's, or placeCall's. */
  account: Credential['id'];
  direction: Direction;
  state: FakeEngineCallState;
  /** The plan answer or placeCall gave the engine. */
  plan: SessionPlan | null;
  /** The SIP status reject sent (IN-7). */
  rejectedWith: SipStatus | null;
  /** What placeCall dialled (Out-A). */
  dialled: { to: E164; from: E164; trunk: TerminationRef } | null;
  /** Every event emitted on the call, oldest first, whether or not a session was following. */
  events: VoiceEvent[];
  /** What sessions sent the engine, oldest first. */
  inputs: VoiceEngineSessionInput[];
  /** tel: URIs, oldest first. */
  transfers: string[];
  hungUp: boolean;
  /** Sessions following the call now. */
  followers: number;
}

/** A webhook for the fake to sign (10.1): any event type, for handlers other than call setup. */
export interface FakeEngineHookInput {
  /** Names the credential whose secret signs it (10.1); one with no webhook secret signs with an empty key. */
  routeToken: string;
  /** The event type, such as `call.events`. */
  type: string;
  data?: Record<string, unknown>;
  /** The path's `{kind}` segment (10.1). Default: none. */
  kind?: string | null;
  /** The provider's event ID. Default: a fresh one. */
  eventId?: string;
  /** The time the vendor signs at (VerifiedHook.signedAt). Default: the clock's now. */
  signedAt?: Date;
}

/** A clip renderClip rendered (9.2 Opening, 11.3), as the vendor side received the request. */
export interface FakeEngineClip {
  text: string;
  voice: string;
  language: LanguageTag;
  /** The credential the request used (7.5). */
  credential: CredentialRef;
}

interface StoredRecording {
  bytes: Uint8Array;
  contentType: string;
}

interface CallRecord {
  engineCallId: string;
  account: Credential['id'];
  direction: Direction;
  state: FakeEngineCallState;
  plan: SessionPlan | null;
  rejectedWith: SipStatus | null;
  dialled: { to: E164; from: E164; trunk: TerminationRef } | null;
  events: VoiceEvent[];
  inputs: VoiceEngineSessionInput[];
  transfers: string[];
  hungUp: boolean;
  questions: Set<string>;
  recording: StoredRecording | null;
  /** Set while holdRecording holds the recording back: the retry hint the vendor gives. */
  recordingHold: { retryAfterMs: number | null } | null;
  sessions: Set<FakeEngineSession>;
}

/** The vendor's side, shared by every instance `bound()` makes. */
interface VendorSide {
  calls: Map<string, CallRecord>;
  failures: Map<VoiceEngineFailurePoint, Array<{ kind: VendorFailureKind; detail: string }>>;
  /** `{id}#{version}` of every credential the vendor refuses. */
  refused: Set<string>;
  requests: VoiceEngineVendorRequest[];
  prepared: Credential[];
  clips: FakeEngineClip[];
  counts: { calls: number; hooks: number; events: number };
}

interface SessionHost {
  error(kind: VendorFailureKind, message: string): VendorError;
  /** Logs a message a session sends on its open channel, and takes an injected failure. */
  send(point: VoiceEngineFailurePoint, credential: Credential): void;
}

/**
 * An in-memory VoiceEngine (10.6), provisional (20.1 row 1), and the driver of its own vendor side.
 * See the file's header for credentials, accounts and time.
 */
export class FakeVoiceEngine implements VoiceEngine, Omit<VoiceEngineDriver, 'credentials' | 'saveNewKey' | 'setNow'> {
  readonly id: EngineId;
  readonly vendor: Vendor;
  readonly can: EngineCapabilities;
  /** Out-A. Present only where `can.outboundSip` (10.6). */
  readonly placeCall?: (input: PlaceCallInput) => Promise<{ engineCallId: string }>;
  /**
   * Renders a clip in `can.fixtureFormat` (fakeEngineClipBytes), with one request on the bound
   * credential; recorded in renderedClips. Empty text or voice, or a language that isn't a tag:
   * `invalid_request`. Present only where `can.fixtures` (10.6).
   */
  readonly renderClip?: (text: string, voice: string, language: LanguageTag) => Promise<EngineRecording>;

  readonly #wire: EngineWire;
  readonly #credentials: TelephonyFakeCredentialLookup;
  readonly #binding: CredentialBinding | undefined;
  readonly #now: () => Date;
  readonly #host: SessionHost;
  #vendor: VendorSide = newVendorSide();

  constructor(options: FakeVoiceEngineOptions = {}) {
    this.id = options.engine ?? 'gpt-live';
    this.#wire = WIRE[this.id];
    this.vendor = this.#wire.vendor;
    const preset = FAKE_ENGINE_CAPABILITIES[this.id];
    const fixtures = options.can?.fixtures ?? preset.fixtures;
    this.can = Object.freeze({
      outboundSip: options.can?.outboundSip ?? preset.outboundSip,
      fixtures,
      fixtureFormat: fixtureFormatFor(fixtures, options.can?.fixtureFormat, preset.fixtureFormat),
      keypadEvents: options.can?.keypadEvents ?? preset.keypadEvents,
      sideband: options.can?.sideband ?? preset.sideband,
      clientDelegation: options.can?.clientDelegation ?? preset.clientDelegation,
    });
    this.#credentials = options.credentials ?? telephonyFakeDefaultResolver();
    this.#binding = options.bind;
    this.#now = options.now ?? (() => new Date(FAKE_EPOCH_MS));
    this.#host = {
      error: (kind, message) => this.#error(kind, message),
      send: (point, credential) => this.#log(point, credential),
    };
    if (this.can.outboundSip) this.placeCall = (input) => this.#placeCall(input);
    const format = this.can.fixtureFormat;
    if (format !== null) this.renderClip = (text, voice, language) => this.#renderClip(format, text, voice, language);
  }

  // VoiceEngine ------------------------------------------------------------------------------------

  /**
   * Checks the fake signature over the signed time, URL and body with the secret of the credential the
   * route token names (10.1). Null for an unknown token, a credential with no webhook secret, a bad
   * signature, no signed time, or one more than INBOUND_WEBHOOKS.REPLAY_WINDOW_MS from now (12).
   */
  async verifyWebhook(req: RawRequest, routeToken: string): Promise<VerifiedHook | null> {
    const credential = await this.#credentials.byRouteToken(this.vendor, routeToken);
    if (credential === null || credential.vendor !== this.vendor) return null;
    const secret = telephonyFakeWebhookSecret(credential);
    if (secret === null || !(await verifyTelephonyFakeRequest(secret, req))) return null;
    const signedAt = telephonyFakeSignedAt(req);
    const receivedAt = this.#now();
    if (signedAt === null || !telephonyFakeWithinReplayWindow(signedAt, receivedAt)) return null;
    const body = parseJsonBytes(req.body, FakeEngineHookBodySchema);
    if (body === null) return null;
    const { kind, query } = telephonyFakeHookParts(req.url, routeToken);
    return { adapter: this.id, kind, credential, eventId: body.id, payload: body, query, receivedAt, signedAt };
  }

  /**
   * Reads an incoming-call webhook. An Out-B bridge (an `x-dr-task` SIP header) is never null and has
   * no dialled number; nor has a call whose To holds no E.164 number, such as the engine's SIP address
   * (9.2 step 2).
   */
  parseIncoming(hook: VerifiedHook): IncomingCall | null {
    const data = this.#hookData(hook, this.#wire.incoming, FakeEngineIncomingDataSchema);
    if (data === null) return null;
    const sipHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(data.sip_headers)) sipHeaders[name.toLowerCase()] = value;
    const task = sipHeaders['x-dr-task'];
    const taskId = task === undefined || task.length === 0 ? null : task;
    const to = taskId === null && E164Schema.safeParse(data.to).success ? data.to : null;
    return {
      engine: this.id,
      engineCallId: data.call_id,
      from: data.from,
      to,
      credential: hook.credential,
      sipHeaders,
      taskId,
      receivedAt: hook.receivedAt,
    };
  }

  /**
   * Pure: reads the events webhook of Ultravox and ElevenLabs (10.1); null on GPT-Live, whose events
   * come through follow, and for a webhook whose events aren't all VoiceEvents (WebhookVoiceEventsSchema).
   */
  parseEvents(hook: VerifiedHook): WebhookVoiceEvents | null {
    const data = this.#hookData(hook, this.#wire.events, FakeEngineEventsDataSchema);
    if (data === null) return null;
    const read = { engineCallId: data.call_id, events: data.events.map(fromWireEvent) };
    const parsed = WebhookVoiceEventsSchema.safeParse(read);
    return parsed.success ? parsed.data : null;
  }

  /**
   * GPT-Live: an accept request with the bound credential, then an empty 200 (9.1 step 4). Ultravox
   * and ElevenLabs: no request; a 200 whose JSON body is the plan (step 3b; FakeEnginePlanBodySchema).
   * Answering a call that is no longer incoming fails as `invalid_request`. An IncomingCall the vendor
   * side never announced is taken as ringing in its credential's account. A failed answer leaves the
   * call ringing, so reject can pass it on (AnswerResult). A plan `checkSessionPlan` refuses throws its
   * TypeError before anything else happens.
   */
  async answer(call: IncomingCall, plan: SessionPlan): Promise<AnswerResult> {
    checkSessionPlan(plan);
    try {
      const record = this.#incomingRecord(call);
      if (!this.#wire.planInResponse) this.#own(record, await this.#request('answer'));
      if (record.state !== 'incoming') {
        throw this.#error('invalid_request', `call ${record.engineCallId} is ${record.state}`);
      }
      record.state = 'answered';
      record.plan = plan;
      if (!this.#wire.planInResponse) return { ok: true, webhookResponse: emptyResponse() };
      return { ok: true, webhookResponse: jsonResponse(planBody(plan)) };
    } catch (error) {
      if (error instanceof VendorError) return { ok: false, failure: error.kind, detail: error.message };
      throw error;
    }
  }

  /**
   * GPT-Live: a reject request with the bound credential, then an empty 200. Ultravox and ElevenLabs:
   * no request; a 200 whose JSON body is the rejection (FakeEngineRejectBodySchema). Rejecting a call
   * that is no longer incoming throws `invalid_request`.
   */
  async reject(call: IncomingCall, sipStatus: SipStatus): Promise<{ webhookResponse: WebhookResponse }> {
    const record = this.#incomingRecord(call);
    if (!this.#wire.planInResponse) this.#own(record, await this.#request('reject'));
    if (record.state !== 'incoming')
      throw this.#error('invalid_request', `call ${record.engineCallId} is ${record.state}`);
    this.#deliver(record, this.#stamp({ type: 'ended', reason: `rejected with SIP ${sipStatus}` }));
    record.state = 'rejected';
    record.rejectedWith = sipStatus;
    for (const session of [...record.sessions]) session.close('ended');
    if (!this.#wire.planInResponse) return { webhookResponse: emptyResponse() };
    const body: FakeEngineRejectBody = { reject: { sip_status: sipStatus } };
    return { webhookResponse: jsonResponse(body) };
  }

  /** Follows a call that is up. An unknown call, one in another account, or one that is over: `not_found`. */
  async follow(engineCallId: string, onEvent: (event: VoiceEvent) => void): Promise<LiveSession> {
    const credential = await this.#request('follow');
    const record = this.#callIn(engineCallId, credential);
    if (!isUp(record)) throw this.#error('not_found', `call ${engineCallId} is over`);
    const session = new FakeEngineSession(record, onEvent, this.#host, this.can, credential);
    record.sessions.add(session);
    return session;
  }

  /** Ends the call: followers get `ended` and their sessions close. Hanging up a call that is over does nothing. */
  async hangUp(engineCallId: string): Promise<void> {
    const record = this.#callIn(engineCallId, await this.#request('hangUp'));
    record.hungUp = true;
    if (isUp(record)) this.#end(record, 'hung up', undefined);
  }

  /** Records the tel: URI; the transfer's outcome is for the test to emit. A call that is over: `not_found`. */
  async transfer(engineCallId: string, telUri: string): Promise<void> {
    const record = this.#callIn(engineCallId, await this.#request('transfer'));
    if (!isUp(record)) throw this.#error('not_found', `call ${engineCallId} is over`);
    if (!TEL_URI.test(telUri)) throw this.#error('invalid_request', `${telUri} is not a tel: URI`);
    record.transfers.push(telUri);
  }

  /**
   * The call's recording (IN-8): `pending` while holdRecording holds it back, with its hint, or while
   * the call is still up, with none; `none` when the call kept none (one never answered keeps none by
   * default); otherwise `ready`. A call it never had, or one in another account: `not_found`.
   */
  async recording(engineCallId: string): Promise<RecordingState> {
    const record = this.#callIn(engineCallId, await this.#request('recording'));
    if (record.recordingHold !== null) return { status: 'pending', retryAfterMs: record.recordingHold.retryAfterMs };
    if (isUp(record)) return { status: 'pending', retryAfterMs: null };
    if (record.recording === null) return { status: 'none' };
    return { status: 'ready', recording: servedRecording(record.recording.bytes, record.recording.contentType) };
  }

  /** Makes no vendor request: `sip:{project or credential ID}@sip.{engine}.example.test;transport=tls` (7.1, 7.5). */
  async sipUri(credential: Credential): Promise<string> {
    if (credential.vendor !== this.vendor) {
      throw this.#error('invalid_request', `${this.id} can't use a ${credential.vendor} credential`);
    }
    return this.sipUriOf(credential);
  }

  /** One request with the credential given (7.5 "Validation"). */
  async check(credential: Credential): Promise<void> {
    await this.#request('check', credential);
  }

  /** One request with the credential given, recorded in `prepared` (7.3). */
  async prepare(credential: Credential): Promise<void> {
    await this.#request('prepare', credential);
    this.#vendor.prepared.push(credential);
  }

  // Test controls: credentials and requests ------------------------------------------------------------

  /** Test control: this engine bound as the adapter lookup binds it (Q4), over the same vendor side and clock. */
  bound(binding?: CredentialBinding): FakeVoiceEngine {
    const sibling = new FakeVoiceEngine({
      engine: this.id,
      can: this.can,
      credentials: this.#credentials,
      bind: binding,
      now: this.#now,
    });
    sibling.#vendor = this.#vendor;
    return sibling;
  }

  /** Test control: the vendor refuses this credential, at this version, from now on (`auth`). */
  refuseCredential(credential: Credential): void {
    this.#vendor.refused.add(refusalKey(credential));
  }

  /** Test control: the vendor accepts this credential, at this version, again, as once its owner sets the account right. */
  acceptCredential(credential: Credential): void {
    this.#vendor.refused.delete(refusalKey(credential));
  }

  /** Test control: every request made to the vendor, by any bound instance, oldest first (7.5). */
  requests(): VoiceEngineVendorRequest[] {
    return this.#vendor.requests.map((request) => ({ method: request.method, credential: { ...request.credential } }));
  }

  /** Test control: the SIP address of the credential's account (VoiceEngine.sipUri; 7.5). */
  sipUriOf(credential: Credential): string {
    const account = credential.vendor === 'openai' ? credential.projectId : credential.id;
    return `sip:${encodeURIComponent(account)}@sip.${this.id}.example.test;transport=tls`;
  }

  /**
   * Test control: the credentials prepare was called with, oldest first, by any bound instance.
   */
  get prepared(): Credential[] {
    return [...this.#vendor.prepared];
  }

  /** Test control: the clips renderClip rendered, oldest first, by any bound instance, with each request's credential. */
  renderedClips(): FakeEngineClip[] {
    return this.#vendor.clips.map((clip) => ({ ...clip, credential: { ...clip.credential } }));
  }

  /**
   * Test control: makes the next request of this method fail with this kind (7.3), whichever bound
   * instance makes it: answer returns `ok: false`, the others throw a VendorError. Failures queue.
   * Returns false, and queues nothing, when the method makes no vendor request here: sipUri; answer
   * and reject on Ultravox and ElevenLabs; a method the engine lacks.
   */
  failNext(point: VoiceEngineFailurePoint, kind: VendorFailureKind, detail?: string): boolean {
    if (!this.#makesRequest(point)) return false;
    const queue = this.#vendor.failures.get(point) ?? [];
    queue.push({ kind, detail: detail ?? `injected ${kind} failure in ${point}` });
    this.#vendor.failures.set(point, queue);
    return true;
  }

  // Test controls: webhooks ----------------------------------------------------------------------------

  /**
   * Test control: signs a webhook of any type, at `input.signedAt` or the clock's now, through the
   * credential the route token names. Throws when none has it.
   */
  async signedHook(input: FakeEngineHookInput): Promise<RawRequest> {
    const { secret } = await this.#signer(input.routeToken);
    const now = this.#now();
    const body: FakeEngineHookBody = {
      id: input.eventId ?? `${this.id}-hook-${++this.#vendor.counts.hooks}`,
      type: input.type,
      created_at: now.toISOString(),
      data: input.data ?? {},
    };
    return signedTelephonyFakeRequest({
      url: telephonyFakeHookUrl(this.vendor, input.routeToken, input.kind ?? null),
      contentType: 'application/json',
      body: encoder.encode(JSON.stringify(body)),
      secret,
      signedAt: input.signedAt ?? now,
    });
  }

  /**
   * Test control: a new incoming call, ringing in the account of the route token's credential, and its
   * webhook, signed at `input.signedAt` or the clock's now (10.1; 9.1 step 2). With `to` null, the To
   * holds the account's SIP address (sipUriOf).
   */
  async signedIncomingCall(input: VoiceEngineIncomingCallInput): Promise<VoiceEngineSignedCall> {
    const { credential } = await this.#signer(input.routeToken);
    const engineCallId = `${this.id}-call-${++this.#vendor.counts.calls}`;
    const data: FakeEngineIncomingData = {
      call_id: engineCallId,
      from: input.from,
      to: input.to ?? this.sipUriOf(credential),
      sip_headers: input.taskId === undefined ? {} : { 'x-dr-task': input.taskId },
    };
    const route = this.#wire.incoming;
    const request = await this.signedHook({
      routeToken: input.routeToken,
      type: route.type,
      kind: route.kind,
      data,
      eventId: input.eventId,
      signedAt: input.signedAt,
    });
    this.#vendor.calls.set(engineCallId, newCall(engineCallId, credential.id, 'inbound', 'incoming'));
    return { request, engineCallId };
  }

  /**
   * Test control: a webhook that is neither an incoming call nor call events, signed at
   * `input.signedAt` or the clock's now.
   */
  async signedOtherHook(input: VoiceEngineOtherHookInput): Promise<RawRequest> {
    const route = this.#wire.other;
    return this.signedHook({
      routeToken: input.routeToken,
      type: route.type,
      kind: route.kind,
      data: {},
      signedAt: input.signedAt,
    });
  }

  /**
   * Test control: signs call events as the engine sends them by webhook (10.1), at `input.signedAt` or
   * the clock's now, each stamped with a fresh provider event ID and the clock; null on an engine that
   * sends none that way (GPT-Live, whose events come through follow). Throws for an event that isn't a
   * VoiceEvent once stamped. It changes nothing at the engine: use emit and endCall for that.
   */
  async signedEventsHook(input: VoiceEngineEventsHookInput): Promise<RawRequest | null> {
    const route = this.#wire.events;
    if (route === null) return null;
    const events = input.events.map((event) => toWireEvent(this.#stamp(event)));
    const data: FakeEngineEventsData = { call_id: input.engineCallId, events };
    return this.signedHook({
      routeToken: input.routeToken,
      type: route.type,
      kind: route.kind,
      data,
      signedAt: input.signedAt,
    });
  }

  // Test controls: the call ----------------------------------------------------------------------------

  /**
   * Test control: emits an event on a call that is up, to every session following it, and returns it
   * with its `id` and `at` (the clock). An `ended` event ends the call, as endCall does. Throws for an
   * unknown call, one that is over, or an event that isn't a VoiceEvent once stamped (VoiceEventSchema).
   */
  emit(engineCallId: string, event: VoiceEventInput): VoiceEvent {
    const record = this.#known(engineCallId);
    if (!isUp(record)) throw new Error(`FakeVoiceEngine: call ${engineCallId} is ${record.state}`);
    if (event.type === 'ended') return this.#end(record, event.reason, undefined);
    const stamped = this.#stamp(event);
    if (stamped.type === 'question') record.questions.add(stamped.delegationId);
    if (stamped.type === 'answered' && record.state === 'placed') record.state = 'answered';
    return this.#deliver(record, stamped);
  }

  /**
   * Test control: ends the call at the engine: an `ended` event, then every session closes with
   * `ended`. The call keeps `end.recording`, or by default fakeEngineRecordingBytes() as `audio/wav` if
   * it was answered and none if not. Ending a call that is over does nothing.
   */
  endCall(engineCallId: string, end: VoiceEngineCallEnd = {}): void {
    const record = this.#known(engineCallId);
    if (isUp(record)) this.#end(record, end.reason ?? 'completed', end.recording);
  }

  /** Test control: drops the channel of every session following the call: they close with `lost`; the call stays up. */
  loseChannel(engineCallId: string): void {
    for (const session of [...this.#known(engineCallId).sessions]) session.close('lost');
  }

  /**
   * Test control: from now on the vendor answers requests for the call's recording as still being
   * prepared (RecordingState `pending`), with this retry hint or none, until releaseRecording. Throws
   * for a hint that isn't a whole number of milliseconds.
   */
  holdRecording(engineCallId: string, retryAfterMs: number | null = null): void {
    const record = this.#known(engineCallId);
    if (retryAfterMs !== null && !(Number.isInteger(retryAfterMs) && retryAfterMs >= 0)) {
      throw new Error(`FakeVoiceEngine: ${retryAfterMs} is not a retry hint in milliseconds`);
    }
    record.recordingHold = { retryAfterMs };
  }

  /** Test control: the vendor serves the call's recording again, as endCall left it. */
  releaseRecording(engineCallId: string): void {
    this.#known(engineCallId).recordingHold = null;
  }

  // Test controls: reading what happened ---------------------------------------------------------------

  /** Test control: a copy of the call, or null when the vendor side never had it. */
  call(engineCallId: string): FakeEngineCall | null {
    const record = this.#vendor.calls.get(engineCallId);
    return record === undefined ? null : snapshot(record);
  }

  /** Test control: copies of every call, oldest first. */
  get calls(): FakeEngineCall[] {
    return [...this.#vendor.calls.values()].map(snapshot);
  }

  /**
   * Test control: the plan as the engine received it: from the webhook response's body for an incoming
   * call on Ultravox and ElevenLabs (9.1 step 3b), otherwise from the accept or create request.
   */
  receivedPlan(engineCallId: string, webhookResponse: WebhookResponse | null): VoiceEngineReceivedPlan | null {
    const record = this.#vendor.calls.get(engineCallId);
    if (this.#wire.planInResponse && record?.direction !== 'outbound') {
      if (webhookResponse === null || webhookResponse.body === null) return null;
      const body = parseJsonText(webhookResponse.body, FakeEnginePlanBodySchema);
      if (body === null) return null;
      return {
        instructions: body.instructions,
        greeting: body.first_message,
        store: body.store,
        voice: body.voice,
        callToken: body.tools.authorization,
        allowedTools: body.tools.endpoints.map((endpoint) => endpoint.name),
        toolUrls: body.tools.endpoints.map((endpoint) => endpoint.url),
      };
    }
    const plan = record?.plan ?? null;
    if (plan === null) return null;
    return {
      instructions: plan.instructions,
      greeting: firstMessage(plan),
      store: plan.vendorStoresConversation,
      voice: plan.voice,
      callToken: plan.tools.callToken,
      allowedTools: [...plan.tools.allowedTools],
      toolUrls: toolUrls(plan, this.#wire.tools),
    };
  }

  /** Test control: what sessions following the call sent the engine, oldest first. */
  sessionInputs(engineCallId: string): VoiceEngineSessionInput[] {
    return [...(this.#vendor.calls.get(engineCallId)?.inputs ?? [])];
  }

  /**
   * Test control: the SIP status the call was rejected with (IN-7): read from the webhook response on
   * Ultravox and ElevenLabs (9.1 step 3b), from the reject request on GPT-Live. Null when not rejected.
   */
  rejectedWith(engineCallId: string, webhookResponse: WebhookResponse | null = null): SipStatus | null {
    if (!this.#wire.planInResponse) return this.#vendor.calls.get(engineCallId)?.rejectedWith ?? null;
    if (webhookResponse === null || webhookResponse.body === null) return null;
    return parseJsonText(webhookResponse.body, FakeEngineRejectBodySchema)?.reject.sip_status ?? null;
  }

  /** Test control: the tel: URIs the call was transferred to, oldest first. */
  transfersOf(engineCallId: string): string[] {
    return [...(this.#vendor.calls.get(engineCallId)?.transfers ?? [])];
  }

  /** Test control: what placeCall dialled (Out-A), with the termination password revealed, or null. */
  dialledCall(engineCallId: string): VoiceEngineDialledCall | null {
    const dialled = this.#vendor.calls.get(engineCallId)?.dialled ?? null;
    if (dialled === null) return null;
    return {
      to: dialled.to,
      from: dialled.from,
      terminationUri: dialled.trunk.uri,
      auth: { username: dialled.trunk.auth.username, password: dialled.trunk.auth.password.reveal() },
    };
  }

  /** Test control: whether the call is up: incoming, placed or answered, and not over. */
  callIsUp(engineCallId: string): boolean {
    const record = this.#vendor.calls.get(engineCallId);
    return record !== undefined && isUp(record);
  }

  // Internals ------------------------------------------------------------------------------------------

  async #placeCall(input: PlaceCallInput): Promise<{ engineCallId: string }> {
    checkSessionPlan(input.plan);
    const credential = await this.#request('placeCall');
    for (const number of [input.to, input.from]) {
      if (!E164Schema.safeParse(number).success) throw this.#error('invalid_request', `${number} is not E.164`);
    }
    if (input.trunk.uri.length === 0) throw this.#error('invalid_request', 'the trunk has no termination URI');
    if (input.trunk.auth.username.length === 0) {
      throw this.#error('invalid_request', 'the termination has no SIP credentials (NF-7)');
    }
    const engineCallId = `${this.id}-call-${++this.#vendor.counts.calls}`;
    const record = newCall(engineCallId, credential.id, 'outbound', 'placed');
    record.plan = input.plan;
    record.dialled = {
      to: input.to,
      from: input.from,
      trunk: { ...input.trunk, auth: { ...input.trunk.auth } },
    };
    this.#vendor.calls.set(engineCallId, record);
    return { engineCallId };
  }

  async #renderClip(
    format: FixtureFormat,
    text: string,
    voice: string,
    language: LanguageTag,
  ): Promise<EngineRecording> {
    const credential = await this.#request('renderClip');
    if (text.trim().length === 0) throw this.#error('invalid_request', 'renderClip has no text to say');
    if (voice.length === 0) throw this.#error('invalid_request', 'renderClip has no voice');
    if (!LanguageTagSchema.safeParse(language).success) {
      throw this.#error('invalid_request', `${language} is not a language tag`);
    }
    this.#vendor.clips.push({ text, voice, language, credential: credentialRef(credential) });
    return servedRecording(fakeEngineClipBytes(format), format.contentType);
  }

  /**
   * The credential a route token names and its webhook secret, for signing. A credential with no
   * webhook secret signs with an empty key, as a forger could (verifyWebhook refuses it). Throws when
   * no credential has the token.
   */
  async #signer(routeToken: string): Promise<{ credential: Credential; secret: string }> {
    const credential = await this.#credentials.byRouteToken(this.vendor, routeToken);
    if (credential === null) {
      throw new Error(`FakeVoiceEngine: no ${this.vendor} credential has route token ${routeToken}`);
    }
    return { credential, secret: telephonyFakeWebhookSecret(credential) ?? '' };
  }

  #hookData<T>(hook: VerifiedHook, route: HookRoute | null, schema: z.ZodType<T>): T | null {
    if (route === null || hook.adapter !== this.id || hook.kind !== route.kind) return null;
    const body = FakeEngineHookBodySchema.safeParse(hook.payload);
    if (!body.success || body.data.type !== route.type) return null;
    const data = schema.safeParse(body.data.data);
    return data.success ? data.data : null;
  }

  /** The credential this instance's requests use now (CredentialBinding). */
  async #bound(): Promise<Credential> {
    const binding = this.#binding;
    if (binding === undefined) {
      const fallback = await this.#credentials.byId(`env:${this.vendor}`);
      if (fallback === null) throw new Error(`FakeVoiceEngine: no default ${this.vendor} credential`);
      return fallback;
    }
    if ('orgId' in binding) return this.#credentials.credentialFor(binding.orgId, this.vendor);
    return binding.credential;
  }

  /** One vendor request: logged with its credential, then an injected failure, then a refused credential. */
  async #request(point: VoiceEngineFailurePoint, given?: Credential): Promise<Credential> {
    const credential = given ?? (await this.#bound());
    if (credential.vendor !== this.vendor) {
      throw this.#error('invalid_request', `${this.id} can't use a ${credential.vendor} credential`);
    }
    this.#log(point, credential);
    if (this.#vendor.refused.has(refusalKey(credential))) {
      throw this.#error('auth', `the vendor refused ${credential.id} at version ${credential.version}`);
    }
    return credential;
  }

  #log(point: VoiceEngineFailurePoint, credential: Credential): void {
    this.#vendor.requests.push({ method: point, credential: credentialRef(credential) });
    const failure = this.#vendor.failures.get(point)?.shift();
    if (failure !== undefined) throw this.#error(failure.kind, failure.detail);
  }

  #makesRequest(point: VoiceEngineFailurePoint): boolean {
    switch (point) {
      case 'sipUri':
        return false;
      case 'answer':
      case 'reject':
        return !this.#wire.planInResponse;
      case 'placeCall':
        return this.can.outboundSip;
      case 'playFixture':
      case 'renderClip':
        return this.can.fixtures;
      case 'answerQuestion':
        return this.can.clientDelegation;
      default:
        return true;
    }
  }

  /** The record of an incoming call; one the vendor side never announced is taken as ringing in its credential's account. */
  #incomingRecord(call: IncomingCall): CallRecord {
    if (call.engine !== this.id)
      throw this.#error('invalid_request', `call ${call.engineCallId} came through ${call.engine}`);
    const known = this.#vendor.calls.get(call.engineCallId);
    if (known !== undefined) return known;
    const record = newCall(call.engineCallId, call.credential.id, 'inbound', 'incoming');
    this.#vendor.calls.set(call.engineCallId, record);
    return record;
  }

  /** The call, when it is in the credential's account; `not_found` otherwise, as the vendor answers 404. */
  #callIn(engineCallId: string, credential: Credential): CallRecord {
    const record = this.#vendor.calls.get(engineCallId);
    if (record === undefined) throw this.#error('not_found', `no call ${engineCallId}`);
    this.#own(record, credential);
    return record;
  }

  #own(record: CallRecord, credential: Credential): void {
    if (record.account !== credential.id) {
      throw this.#error('not_found', `no call ${record.engineCallId} in the account of ${credential.id}`);
    }
  }

  /** The call a test control names; throws, as test controls do, when the vendor side never had it. */
  #known(engineCallId: string): CallRecord {
    const record = this.#vendor.calls.get(engineCallId);
    if (record === undefined) throw new Error(`FakeVoiceEngine: no call ${engineCallId}`);
    return record;
  }

  /** The event with the next provider event ID and the clock's time; throws when that isn't a VoiceEvent. */
  #stamp(event: VoiceEventInput): VoiceEvent {
    const id = `${this.id}-event-${this.#vendor.counts.events + 1}`;
    const parsed = VoiceEventSchema.safeParse({ ...event, id, at: this.#now().getTime() });
    if (!parsed.success) throw new Error(`FakeVoiceEngine: not a VoiceEvent: ${parsed.error.message}`);
    this.#vendor.counts.events++;
    return parsed.data;
  }

  #deliver(record: CallRecord, event: VoiceEvent): VoiceEvent {
    record.events.push(event);
    for (const session of [...record.sessions]) session.deliver(event);
    return event;
  }

  #end(record: CallRecord, reason: string, recording: VoiceEngineCallEnd['recording']): VoiceEvent {
    const answered = record.state === 'answered';
    const ended = this.#deliver(record, this.#stamp({ type: 'ended', reason }));
    record.state = 'ended';
    if (recording === undefined) {
      record.recording = answered ? { bytes: fakeEngineRecordingBytes(), contentType: RECORDING_TYPE } : null;
    } else {
      record.recording =
        recording === null ? null : { bytes: recording.bytes.slice(), contentType: recording.contentType };
    }
    for (const session of [...record.sessions]) session.close('ended');
    return ended;
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: this.id, message });
  }
}

/** A followed call (10.2). Optional methods exist only where the engine has the capability. */
class FakeEngineSession implements LiveSession {
  readonly engineCallId: string;
  readonly closed: Promise<SessionClose>;
  readonly playFixture?: (url: string) => Promise<void>;
  readonly answerQuestion?: (delegationId: string, text: string) => Promise<void>;

  readonly #record: CallRecord;
  readonly #onEvent: (event: VoiceEvent) => void;
  readonly #host: SessionHost;
  readonly #credential: Credential;
  readonly #settle: (close: SessionClose) => void;
  #open = true;

  constructor(
    record: CallRecord,
    onEvent: (event: VoiceEvent) => void,
    host: SessionHost,
    can: EngineCapabilities,
    credential: Credential,
  ) {
    const { promise, resolve } = Promise.withResolvers<SessionClose>();
    this.engineCallId = record.engineCallId;
    this.closed = promise;
    this.#settle = resolve;
    this.#record = record;
    this.#onEvent = onEvent;
    this.#host = host;
    this.#credential = credential;
    if (can.fixtures) this.playFixture = (url) => this.#send('playFixture', { kind: 'fixture', url });
    if (can.clientDelegation) {
      this.answerQuestion = (delegationId, text) =>
        this.#send('answerQuestion', { kind: 'answer', delegationId, text });
    }
  }

  instruct(text: string): Promise<void> {
    return this.#send('instruct', { kind: 'instruction', text });
  }

  async detach(): Promise<void> {
    this.close('detached');
  }

  deliver(event: VoiceEvent): void {
    if (this.#open) this.#onEvent(event);
  }

  close(reason: SessionClose['reason']): void {
    if (!this.#open) return;
    this.#open = false;
    this.#record.sessions.delete(this);
    this.#settle({ reason });
  }

  /**
   * Sends on the channel `follow` opened with its credential, which is not checked again. Sending on a
   * closed session, or answering a question the engine never asked, throws `invalid_request`.
   */
  async #send(point: VoiceEngineFailurePoint, input: VoiceEngineSessionInput): Promise<void> {
    if (!this.#open) throw this.#host.error('invalid_request', `the session on ${this.engineCallId} is closed`);
    this.#host.send(point, this.#credential);
    if (input.kind === 'answer' && !this.#record.questions.has(input.delegationId)) {
      throw this.#host.error('invalid_request', `no question ${input.delegationId} on ${this.engineCallId}`);
    }
    this.#record.inputs.push(input);
  }
}

function newVendorSide(): VendorSide {
  return {
    calls: new Map(),
    failures: new Map(),
    refused: new Set(),
    requests: [],
    prepared: [],
    clips: [],
    counts: { calls: 0, hooks: 0, events: 0 },
  };
}

function newCall(
  engineCallId: string,
  account: Credential['id'],
  direction: Direction,
  state: FakeEngineCallState,
): CallRecord {
  return {
    engineCallId,
    account,
    direction,
    state,
    plan: null,
    rejectedWith: null,
    dialled: null,
    events: [],
    inputs: [],
    transfers: [],
    hungUp: false,
    questions: new Set(),
    recording: null,
    recordingHold: null,
    sessions: new Set(),
  };
}

function isUp(record: CallRecord): boolean {
  return record.state === 'incoming' || record.state === 'placed' || record.state === 'answered';
}

function refusalKey(credential: Pick<Credential, 'id' | 'version'>): string {
  return `${credential.id}#${credential.version}`;
}

function snapshot(record: CallRecord): FakeEngineCall {
  return {
    engineCallId: record.engineCallId,
    account: record.account,
    direction: record.direction,
    state: record.state,
    plan: record.plan,
    rejectedWith: record.rejectedWith,
    dialled:
      record.dialled === null
        ? null
        : { ...record.dialled, trunk: { ...record.dialled.trunk, auth: { ...record.dialled.trunk.auth } } },
    events: [...record.events],
    inputs: [...record.inputs],
    transfers: [...record.transfers],
    hungUp: record.hungUp,
    followers: record.sessions.size,
  };
}

/** Audio as the engine serves it (EngineRecording): a copy of the bytes, in one chunk. */
function servedRecording(bytes: Uint8Array, contentType: string): EngineRecording {
  const copy = bytes.slice();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  });
  return { body, contentType };
}

function emptyResponse(): WebhookResponse {
  return { status: 200, headers: {}, body: null };
}

function jsonResponse(body: unknown): WebhookResponse {
  return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

/** Where the engine's model calls our tools (4.3, 10.3): `/mcp` once, or `/tools/{name}` for each allowed tool. */
function toolUrls(plan: SessionPlan, transport: EngineWire['tools']): string[] {
  const origin = plan.tools.edgeUrl.replace(/\/+$/, '');
  if (transport === 'mcp') return [`${origin}/mcp`];
  return plan.tools.allowedTools.map((name) => `${origin}/tools/${name}`);
}

/** What the agent says first: the platform's notice where the plan has one, then the greeting's text (IN-1). */
function firstMessage(plan: SessionPlan): string {
  const { notice, text } = plan.greeting;
  return notice === null ? text : `${notice} ${text}`;
}

function planBody(plan: SessionPlan): FakeEnginePlanBody {
  const urls = toolUrls(plan, 'https');
  return {
    instructions: plan.instructions,
    first_message: firstMessage(plan),
    voice: plan.voice,
    language: plan.language,
    max_duration_seconds: plan.maxDurationSeconds,
    store: plan.vendorStoresConversation,
    tools: {
      authorization: plan.tools.callToken,
      endpoints: plan.tools.allowedTools.map((name, index) => ({ name, url: urls[index] ?? '' })),
    },
  };
}

function toWireEvent(event: VoiceEvent): FakeEngineEvent {
  const stamp = { id: event.id, at: new Date(event.at).toISOString() };
  switch (event.type) {
    case 'started':
      return { ...stamp, type: 'started' };
    case 'ringing':
      return { ...stamp, type: 'ringing' };
    case 'answered':
      return event.machine === undefined
        ? { ...stamp, type: 'answered' }
        : { ...stamp, type: 'answered', machine: event.machine };
    case 'failed':
      return event.code === undefined
        ? { ...stamp, type: 'failed', phase: event.phase, sip_code: event.sipCode }
        : { ...stamp, type: 'failed', phase: event.phase, sip_code: event.sipCode, code: event.code };
    case 'said':
      return { ...stamp, type: 'said', who: event.who, text: event.text, final: event.final };
    case 'audio-level':
      return event.tone1k === undefined
        ? { ...stamp, type: 'audio-level', who: event.who, rms: event.rms }
        : { ...stamp, type: 'audio-level', who: event.who, rms: event.rms, tone_1k: event.tone1k };
    case 'key':
      return { ...stamp, type: 'key', key: event.key };
    case 'question':
      return { ...stamp, type: 'question', delegation_id: event.delegationId, text: event.text };
    case 'usage':
      return { ...stamp, type: 'usage', billed_seconds: event.billedSeconds };
    case 'ended':
      return { ...stamp, type: 'ended', reason: event.reason };
  }
}

function fromWireEvent(event: FakeEngineEvent): VoiceEvent {
  const stamp = { id: event.id, at: Date.parse(event.at) };
  switch (event.type) {
    case 'started':
      return { ...stamp, type: 'started' };
    case 'ringing':
      return { ...stamp, type: 'ringing' };
    case 'answered':
      return event.machine === undefined
        ? { ...stamp, type: 'answered' }
        : { ...stamp, type: 'answered', machine: event.machine };
    case 'failed':
      return event.code === undefined
        ? { ...stamp, type: 'failed', phase: event.phase, sipCode: event.sip_code }
        : { ...stamp, type: 'failed', phase: event.phase, sipCode: event.sip_code, code: event.code };
    case 'said':
      return { ...stamp, type: 'said', who: event.who, text: event.text, final: event.final };
    case 'audio-level':
      return event.tone_1k === undefined
        ? { ...stamp, type: 'audio-level', who: event.who, rms: event.rms }
        : { ...stamp, type: 'audio-level', who: event.who, rms: event.rms, tone1k: event.tone_1k };
    case 'key':
      return { ...stamp, type: 'key', key: event.key };
    case 'question':
      return { ...stamp, type: 'question', delegationId: event.delegation_id, text: event.text };
    case 'usage':
      return { ...stamp, type: 'usage', billedSeconds: event.billed_seconds };
    case 'ended':
      return { ...stamp, type: 'ended', reason: event.reason };
  }
}

function parseJsonBytes<T>(bytes: Uint8Array, schema: z.ZodType<T>): T | null {
  try {
    return parseJsonText(decoder.decode(bytes), schema);
  } catch {
    return null;
  }
}

function parseJsonText<T>(text: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
