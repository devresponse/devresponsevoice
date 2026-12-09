// The voice engine: the AI that talks on the call (10.6). GPT-Live is live; Ultravox and
// ElevenLabs are fallbacks (7.1). Adapters: W1-OA, W3-UV, W3-EL. The call audio never passes
// through Voice: an engine reaches our edge by webhook and our runner by its event channel.

import { z } from 'zod';
import type { AgentId, CallId, CallTaskId, Direction, E164, LanguageTag, OrgId } from '../common.ts';
import type { ToolName } from '../tools.ts';
import type { CarrierId } from './carrier.ts';
import type { Credential, Secret, Vendor } from './credentials.ts';
import type { VendorFailureKind } from './errors.ts';
import type { RawRequest, VerifiedHook, WebhookResponse } from './http.ts';

export type EngineId = 'gpt-live' | 'ultravox' | 'elevenlabs';

export interface EngineCapabilities {
  /** Can place an outbound call over SIP itself (Out-A). */
  outboundSip: boolean;
  /** Can play a recorded clip (greeting, outbound opening). */
  fixtures: boolean;
  /**
   * The audio a clip must be in, which greeting conversion targets (GreetingConverter; 10.9 step 5);
   * null exactly when `fixtures` is false.
   */
  fixtureFormat: FixtureFormat | null;
  /** Reports keypad presses (for the keypad PIN, IN-5). */
  keypadEvents: boolean;
  /** Has a sideband channel the runner attaches to (GPT-Live, 10.2). */
  sideband: boolean;
  /** Supports client delegation, where the runner answers the model's questions (10.2). */
  clientDelegation: boolean;
}

/** The sample rates MPEG audio exists at (MPEG-1, MPEG-2 and MPEG-2.5): an MP3 clip has one of them. */
export const MPEG_SAMPLE_RATES_HZ: readonly number[] = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

/** The audio a recorded clip is played in (`EngineCapabilities.fixtureFormat`). */
export const FixtureFormatSchema = z
  .strictObject({
    contentType: z.enum(['audio/wav', 'audio/mpeg']),
    sampleRateHz: z.number().int().positive(),
    channels: z.literal(1),
  })
  .refine((format) => format.contentType !== 'audio/mpeg' || MPEG_SAMPLE_RATES_HZ.includes(format.sampleRateHz), {
    path: ['sampleRateHz'],
    message: `an MP3 clip's sample rate is one MPEG has: ${MPEG_SAMPLE_RATES_HZ.join(', ')} Hz`,
  });
export type FixtureFormat = z.infer<typeof FixtureFormatSchema>;

/** An incoming call as the engine's webhook reports it (10.1; 9.1 step 2). */
export interface IncomingCall {
  engine: EngineId;
  engineCallId: string;
  /**
   * The caller's number as received: E.164 when known, otherwise the carrier's text, such as
   * `anonymous`. On an Out-B bridge, the bridge leg's caller ID, not the callee.
   */
  from: string;
  /**
   * The dialled number, which names the organization. Null on an Out-B bridge (`taskId` set): the
   * carrier sent it to the engine's SIP address, so its To holds no number (9.2 step 2).
   */
  to: E164 | null;
  /** The credential the webhook came through (10.1). */
  credential: Credential;
  /** SIP headers the engine passed on, names in lower case. */
  sipHeaders: Readonly<Record<string, string>>;
  /**
   * From the `X-DR-Task` header: an Out-B bridge for this task (9.2). Call setup finds the bridge's
   * organization from the task before opening any organization transaction, as it does for a dialled
   * number: by the call row the dialer wrote for the task (9.2 "call row; leg 1"). It accepts only a
   * task whose Out-B leg is waiting for its bridge and, on an organization's credential, only that
   * organization's task (QUESTIONS.md Q12).
   */
  taskId: CallTaskId | null;
  receivedAt: Date;
}

/**
 * The platform's fixed sentence on every inbound call (IN-1: the agent "says it's an AI and that the
 * call is recorded"), worded like the approved outbound opening (9.2 "Opening"; L-4). `{organization}`
 * stands for the organization's name. Organizations write or record their own greeting (10.4), so
 * nothing else guarantees the two statements. It comes before the organization's own greeting (Yuri,
 * 8 December 2026, review item 22), and English and French come first (IN-1). The English wording is
 * Yuri's; the French one is a draft that comes to Yuri with the other fixed texts (review item 104;
 * QUESTIONS.md Q201).
 */
export const INBOUND_NOTICE_TEMPLATES: Readonly<Record<'en' | 'fr', string>> = {
  en: 'Hello, this is the automated assistant for {organization}. This call is recorded.',
  fr: "Bonjour, ici l'assistant automatisé de {organization}. Cet appel est enregistré.",
};

/**
 * The inbound notice for an organization, in the language the agent starts in (`SessionPlan.language`):
 * French for `fr` and its regions, in any letter case (`FR`, `fr-CA`), and English for every other
 * language (INBOUND_NOTICE_TEMPLATES).
 */
export function inboundNotice(organizationName: string, language: LanguageTag): string {
  const name = organizationName.trim();
  if (name === '') throw new TypeError('the inbound notice names the organization (IN-1)');
  const template = isFrench(language) ? INBOUND_NOTICE_TEMPLATES.fr : INBOUND_NOTICE_TEMPLATES.en;
  return template.replace('{organization}', () => name);
}

/** French for `fr` and its regions, in any letter case; the fixed texts use English for every other language. */
function isFrench(language: LanguageTag): boolean {
  return /^fr(?:-|$)/i.test(language);
}

/**
 * The question that ends the outbound opening when the callee's name is known (9.2 "Opening": "Am I
 * speaking with {first name}?"). The English wording is the design's; the French one is a draft that
 * comes to Yuri with the other fixed texts (review item 104; QUESTIONS.md Q264).
 */
export const OUTBOUND_NAME_QUESTION_TEMPLATES: Readonly<Record<'en' | 'fr', string>> = {
  en: 'Am I speaking with {first name}?',
  fr: 'Est-ce que je parle à {first name}?',
};

/**
 * The fixed outbound opening (9.2 "Opening"; L-4): the inbound notice's words for the organization
 * (INBOUND_NOTICE_TEMPLATES), then the question that asks for the callee by the first word of the
 * contact's name (OUTBOUND_NAME_QUESTION_TEMPLATES), which is left out when the contact has no name.
 * French for `fr` and its regions, in any letter case, and English for every other language, as for
 * the notice: the language the callee prefers, else the agent's first. Call setup's Out-B bridge and
 * the dialer's Out-A plan both open with it, as GreetingPlan.text with no `notice` (QUESTIONS.md Q264).
 */
export function outboundOpening(organizationName: string, contactName: string | null, language: LanguageTag): string {
  const name = organizationName.trim();
  if (name === '') throw new TypeError('the outbound opening names the organization (9.2)');
  const french = isFrench(language);
  const opening = (french ? INBOUND_NOTICE_TEMPLATES.fr : INBOUND_NOTICE_TEMPLATES.en).replace(
    '{organization}',
    () => name,
  );
  const first = contactName?.trim().split(/\s+/)[0] ?? '';
  if (first === '') return opening;
  const question = french ? OUTBOUND_NAME_QUESTION_TEMPLATES.fr : OUTBOUND_NAME_QUESTION_TEMPLATES.en;
  return `${opening} ${question.replace('{first name}', () => first)}`;
}

/**
 * What an inbound agent says after the notice when its organization set no greeting: `agents.greeting`
 * is optional (8; 10.4), and GreetingPlan.text is never empty. The English wording is the integrator's
 * and the French one a draft; both come to Yuri with the other fixed texts (review item 104;
 * QUESTIONS.md Q262).
 */
export const DEFAULT_GREETING_TEMPLATES: Readonly<Record<'en' | 'fr', string>> = {
  en: 'How can I help you today?',
  fr: "Comment puis-je vous aider aujourd'hui?",
};

/**
 * An inbound plan's greeting text (GreetingPlan.text): the agent's own greeting, trimmed, or the fixed
 * default in the language the agent starts in when the agent has none (DEFAULT_GREETING_TEMPLATES;
 * French for `fr` and its regions, English otherwise, as for the notice). Call setup builds the plan
 * with it, and the runner's greeting nudge repeats the same words (9.1 "Greeting"; QUESTIONS.md Q262).
 */
export function inboundGreetingText(agentGreeting: string | null, language: LanguageTag): string {
  const own = agentGreeting?.trim() ?? '';
  if (own !== '') return own;
  return isFrench(language) ? DEFAULT_GREETING_TEMPLATES.fr : DEFAULT_GREETING_TEMPLATES.en;
}

/**
 * Whether a text is the platform's inbound notice: one of INBOUND_NOTICE_TEMPLATES, word for word, around
 * a name that isn't blank. `checkSessionPlan` uses it, so call setup can't pass a notice of its own
 * wording, or an organization's, in place of the fixed sentence (IN-1).
 */
export function isInboundNotice(notice: string): boolean {
  return Object.values(INBOUND_NOTICE_TEMPLATES).some((template) => {
    const [before = '', after = ''] = template.split('{organization}');
    if (notice.length <= before.length + after.length) return false;
    if (!notice.startsWith(before) || !notice.endsWith(after)) return false;
    return notice.slice(before.length, notice.length - after.length).trim() !== '';
  });
}

/** What the agent says first (9.1 "Greeting"; 9.2 "Opening"). */
export interface GreetingPlan {
  /**
   * The platform's notice, which the engine says before `text` or the clip and which no organization
   * can remove or reword (IN-1; `inboundNotice`). Set on every inbound call. Null only on an outbound
   * call, whose fixed opening already says both statements (9.2 "Opening"; L-4). An engine refuses an
   * inbound plan without it (`checkSessionPlan`), so a caller is never recorded without being told.
   * An outbound plan's `text` is that opening (`outboundOpening`).
   */
  notice: string | null;
  /**
   * Never empty: engines without fixtures speak it, and GPT-Live is told to say it exactly (10.2). An
   * organization that uploads a recorded greeting gives its text too, so a call that lands on an
   * engine that plays no clips opens with the same words (10.4; QUESTIONS.md Q201).
   */
  text: string;
  /** A recorded clip to play instead of `text`, where the engine can (`can.fixtures`). */
  fixtureUrl: string | null;
}

/**
 * Whether the engine's vendor may keep a copy of the conversation by default: never (10.2: "`store` is
 * `false`"; 12 "Conversations at vendors"; 18 "Privacy defaults"). `SessionPlan.vendorStoresConversation`
 * carries it to the engine. The alternative stays behind a flag until phase 0 has checked that the
 * recording download and the sideband work without stored sessions (19; 20.1 row 10).
 */
export const VENDOR_STORES_CONVERSATION_DEFAULT = false;

/** How the session reaches our tools (10.2, 10.3). */
export interface ToolAccess {
  /**
   * The edge's public origin, such as `https://edge.example.com`. Each adapter builds the path its
   * engine uses: `/mcp` for MCP (GPT-Live) or `/tools/{name}` for HTTPS tools (Ultravox, ElevenLabs;
   * 4.3, 10.3).
   */
  edgeUrl: string;
  /** The call token (6.3): sent as the MCP `authorization`, or as the tool auth header. */
  callToken: string;
  allowedTools: ToolName[];
}

/** Everything an engine needs to run the conversation (9.1 step 4, 3b). Built by call setup or the dialer. */
export interface SessionPlan {
  orgId: OrgId;
  agentId: AgentId;
  callId: CallId;
  direction: Direction;
  /**
   * Agent rules, facts, and for outbound the purpose and the identity-first rule (10.2). Always
   * includes the current date with its day of the week, the time and the time zone at the
   * organization, so the model can turn "next Tuesday" into the dates the tools take (10.3; Q22).
   */
  instructions: string;
  greeting: GreetingPlan;
  /** The agent's voice for this engine ("voice per engine", 8). */
  voice: string;
  /** The language the agent starts in; it then answers in the caller's language (IN-1). */
  language: LanguageTag;
  tools: ToolAccess;
  /** Responses delegation by default; client delegation behind a flag until phase 0 decides (20.1 row 10). */
  delegation: 'responses' | 'client';
  /**
   * Whether the engine's vendor may keep a copy of the conversation: `store` on GPT-Live (10.2), or the
   * vendor's equivalent. VENDOR_STORES_CONVERSATION_DEFAULT, false, on every call: we keep our own
   * transcript and recording (12, 18). True only behind the flag of 20.1 row 10, if phase 0 finds that
   * recordings need stored sessions (19). Every engine passes it on (QUESTIONS.md Q198).
   */
  vendorStoresConversation: boolean;
  /**
   * The plan's call limit (IN-6), at which the engine ends the call: BillingAccountEffect.callLimitSeconds,
   * 30 minutes (PLAN_CALL_LIMIT_SECONDS) unless the plan sets another (review item 47; QUESTIONS.md
   * Q196). Call setup and the dialer pass the same value to `callTokenExpiresAt`, so the call token
   * outlives the call (6.3).
   */
  maxDurationSeconds: number;
}

/**
 * Checks what no engine may start a call without, before any vendor request (`answer`, `placeCall`).
 * Throws a TypeError, never a VendorError: a plan that fails is call setup's or the dialer's bug, says
 * nothing about the vendor, and never counts toward a breaker.
 * - An inbound plan carries the platform's notice, in the wording of INBOUND_NOTICE_TEMPLATES and no
 *   other (IN-1; GreetingPlan.notice; `isInboundNotice`).
 * - The greeting has a text, with or without a clip (GreetingPlan.text).
 */
export function checkSessionPlan(plan: SessionPlan): void {
  if (plan.direction === 'inbound' && (plan.greeting.notice === null || !isInboundNotice(plan.greeting.notice))) {
    throw new TypeError(
      'an inbound plan carries the notice that it is an AI and that the call is recorded, as inboundNotice words it (IN-1)',
    );
  }
  if (plan.greeting.text.trim() === '') {
    throw new TypeError('a greeting has a text, with or without a recorded clip (10.4)');
  }
}

/** The result of answering. Engines that take the plan in the webhook's own response get it in `webhookResponse`. */
export type AnswerResult =
  | {
      ok: true;
      /** What the edge returns to the engine's webhook: an empty 200 for GPT-Live, the plan for Ultravox and ElevenLabs (9.1, 3b). */
      webhookResponse: WebhookResponse;
    }
  | {
      ok: false;
      /**
       * Call setup records it as a health sample, then calls `reject(call, SIP_REJECT_STATUS.PASS_ON)`
       * on the same engine and returns that answer's `webhookResponse`, so the carrier passes the call
       * on (6.2, 7.1). An HTTP 503 to the engine's webhook is not a SIP answer and reaches no carrier.
       * If the reject fails too, the carrier moves on after its no-answer timeout (7.1). QUESTIONS.md Q7.
       */
      failure: VendorFailureKind;
      detail: string;
    };

const VoiceEventBase = {
  /** The provider's event ID: handlers are idempotent on it (10.1). */
  id: z.string().min(1),
  /** Epoch milliseconds. */
  at: z.number().int().nonnegative(),
};
const SpeakerSchema = z.enum(['caller', 'agent']);

/**
 * What happens on a call, as the runner follows it (10.6). A schema, because call setup stores the
 * events it reads from webhooks and the runner reads them back (`parseEvents`; README rule 2). Its keys
 * are camelCase: the events never leave Voice (QUESTIONS.md Q12, with Q15's reasoning).
 */
export const VoiceEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...VoiceEventBase, type: z.literal('started') }),
  z.strictObject({ ...VoiceEventBase, type: z.literal('ringing') }),
  z.strictObject({ ...VoiceEventBase, type: z.literal('answered'), machine: z.boolean().optional() }),
  z.strictObject({
    ...VoiceEventBase,
    type: z.literal('failed'),
    phase: z.enum(['pre_ring', 'ringing', 'after_answer']),
    /**
     * The final SIP response the engine reports, as CarrierEvent has it: 486, 600 and 603 are busy;
     * 408, 480 and 487 are no answer. A busy or no answer, before ringing as after, is never a route
     * failure and doesn't count toward the route's breaker (9.2, OUT-4). An engine that gives no SIP
     * code maps its own busy and no-answer signals to 486 and 480, or leaves null, and the dialer
     * records `failed` (Q12).
     */
    sipCode: z.number().int().min(300).max(699).nullable(),
    /** The engine's own detail, for logs only. */
    code: z.string().optional(),
  }),
  z.strictObject({
    ...VoiceEventBase,
    type: z.literal('said'),
    who: SpeakerSchema,
    text: z.string(),
    final: z.boolean(),
  }),
  z.strictObject({
    ...VoiceEventBase,
    type: z.literal('audio-level'),
    who: SpeakerSchema,
    rms: z.number().nonnegative(),
    tone1k: z.boolean().optional(),
  }),
  /** One keypad key: 0 to 9, `*`, `#`, or A to D. */
  z.strictObject({ ...VoiceEventBase, type: z.literal('key'), key: z.string().regex(/^[0-9*#A-D]$/) }),
  z.strictObject({
    ...VoiceEventBase,
    type: z.literal('question'),
    delegationId: z.string().min(1),
    /**
     * The request as the engine delegates it (`session.delegation.created`, 10.2): the runner answers
     * from it, with the call's transcript as context (Q12; phase 0's recordings confirm it, P0-2).
     */
    text: z.string(),
  }),
  z.strictObject({ ...VoiceEventBase, type: z.literal('usage'), billedSeconds: z.number().int().nonnegative() }),
  z.strictObject({ ...VoiceEventBase, type: z.literal('ended'), reason: z.string() }),
]);
export type VoiceEvent = z.infer<typeof VoiceEventSchema>;

export type VoiceEventType = VoiceEvent['type'];

/** Call events read from an engine's webhook (10.1: Ultravox call events, ElevenLabs post-call). */
export const WebhookVoiceEventsSchema = z.strictObject({
  engineCallId: z.string().min(1),
  /** In the order the engine sent them; `id` is the provider's event ID. */
  events: z.array(VoiceEventSchema),
});
export type WebhookVoiceEvents = z.infer<typeof WebhookVoiceEventsSchema>;

/** A followed call (10.2 sideband "Out" messages, or the engine's equivalent). */
export interface LiveSession {
  readonly engineCallId: string;
  /** Adds an instruction mid-call: greeting nudge, limit warning, wrap-up, PIN outcome (10.2). */
  instruct(text: string): Promise<void>;
  /** Plays a recorded clip. Present only where `can.fixtures`. */
  playFixture?(url: string): Promise<void>;
  /** Answers the model's question (`session.commentary.append`, 10.2). Present only where `can.clientDelegation`. */
  answerQuestion?(delegationId: string, text: string): Promise<void>;
  /** Stops following. The call carries on at the engine (9.3). */
  detach(): Promise<void>;
  /** Settles once the call ends, the runner detaches, or the channel is lost. */
  readonly closed: Promise<{ reason: 'ended' | 'detached' | 'lost' }>;
}

export interface PlaceCallInput {
  to: E164;
  from: E164;
  trunk: TerminationRef;
  plan: SessionPlan;
}

/** The carrier termination an engine dials out through (Out-A). */
export interface TerminationRef {
  carrier: CarrierId;
  /**
   * The trunk's termination, a `sips:` URI with its port (TrunkRef.terminationUri; QUESTIONS.md Q251).
   * The adapter passes it on in its vendor's form.
   */
  uri: string;
  /**
   * The SIP digest credentials the engine presents to the termination, from the trunk's credential
   * list (10.2; 7.3 "termination credentials"; 12: rotated monthly). Never an IP allow-list alone,
   * because an engine's SIP egress is shared by all its customers (NF-7).
   */
  auth: { username: string; password: Secret };
}

/**
 * What `recording` finds (QUESTIONS.md Q12). Outcomes of the flow are values (README rule 6): a
 * recording still being prepared is never a VendorError, so it never counts toward the breaker.
 */
export type RecordingState =
  | { status: 'ready'; recording: EngineRecording }
  /**
   * Still being prepared, including an answer the vendor gives right after the call that can't be told
   * apart from it, such as a bare 404. The recording job tries again, after `retryAfterMs` when the
   * engine says, and records none once its give-up bound has passed (Q12).
   */
  | { status: 'pending'; retryAfterMs: number | null }
  /** The engine keeps no recording for this call. */
  | { status: 'none' };

/** A recording as the engine serves it. */
export interface EngineRecording {
  body: ReadableStream<Uint8Array>;
  /**
   * The type the engine declares, such as `audio/wav`. The recording job checks the first bytes
   * against it before storing, as uploads are checked (10.9).
   */
  contentType: string;
}

/**
 * A voice engine (10.6). Beyond what `can` names, every engine verifies a signed time on its webhooks,
 * takes instructions during a call (`LiveSession.instruct`), hangs up, transfers and serves the
 * recording. Only GPT-Live is known to do all of it: for Ultravox and ElevenLabs these are
 * assumptions until their smoke tests, and a change request follows what the tests find (QUESTIONS.md
 * Q200). Methods that take a credential use it. The others use the credential the
 * instance was bound to by the adapter lookup (CredentialBinding): new work for an organization, or a
 * call's own credential for everything after the call starts (7.5 "Per call").
 */
export interface VoiceEngine {
  readonly id: EngineId;
  /** The vendor whose credentials it uses (7.5): `openai` for GPT-Live. */
  readonly vendor: Vendor;
  readonly can: EngineCapabilities;
  /**
   * Checks a webhook's signature with the secret of the credential its route token names (10.1).
   * Returns null when the token is unknown, the credential has no webhook secret yet (never a check
   * with an empty key), the signature fails, or the time the vendor signed is more than
   * INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before or after now (12; `VerifiedHook.signedAt`). The hook's
   * `signedAt` is never null: the contract requires every engine's vendor to sign the time it sends a
   * webhook (QUESTIONS.md Q2). That is known for GPT-Live only. For Ultravox and ElevenLabs it is an
   * assumption their smoke tests have yet to check (QUESTIONS.md Q200).
   */
  verifyWebhook(req: RawRequest, routeToken: string): Promise<VerifiedHook | null>;
  /**
   * Reads an incoming call from a verified webhook; null when the webhook is about something else.
   * Never null when the call carries `X-DR-Task` (an Out-B bridge).
   */
  parseIncoming(hook: VerifiedHook): IncomingCall | null;
  /**
   * Reads call events from a verified webhook, for engines that send them that way (10.1); null when
   * the webhook carries none. Pure. Call setup stores them, de-duplicated on the event ID (10.1), and
   * the runner feeds them to the call's event handler with what `follow` delivers (9.1, 4b).
   */
  parseEvents(hook: VerifiedHook): WebhookVoiceEvents | null;
  /**
   * Answers the call with the plan. Throws a TypeError, before any vendor request, for a plan
   * `checkSessionPlan` refuses: an inbound plan without the notice, or a greeting without a text.
   */
  answer(call: IncomingCall, plan: SessionPlan): Promise<AnswerResult>;
  /**
   * 404 for a number not served, 603 for a blocked caller, 503 to pass the call on (IN-7, 6.2). The
   * edge returns `webhookResponse` to the engine's webhook: for engines that take their answer in that
   * response, it is the rejection (9.1, 3b).
   */
  reject(call: IncomingCall, sipStatus: 404 | 503 | 603): Promise<{ webhookResponse: WebhookResponse }>;
  /**
   * Out-A: the engine dials through the carrier's termination. Only where `can.outboundSip`. Throws a
   * TypeError, before any vendor request, for a plan `checkSessionPlan` refuses.
   */
  placeCall?(input: PlaceCallInput): Promise<{ engineCallId: string }>;
  /**
   * Follows a call: delivers the events the engine streams (the sideband on GPT-Live, 10.2) and
   * returns the session for instructions. Events an engine sends only by webhook arrive through
   * `parseEvents` instead. Calling it again re-attaches after a lost channel (9.3).
   */
  follow(engineCallId: string, onEvent: (event: VoiceEvent) => void): Promise<LiveSession>;
  hangUp(engineCallId: string): Promise<void>;
  /**
   * Transfers to a tel: URI (`…/refer` on GPT-Live, 9.1). Resolves once the engine accepts the request.
   * The outcome arrives as `ringing`, `answered` or `failed` events, which the runner attributes to its
   * pending transfer command (10.2 "transfer outcome"; 8 `call_commands`).
   */
  transfer(engineCallId: string, telUri: string): Promise<void>;
  /**
   * The call's recording once it ends (IN-8; 6.2 "recording download"): `ready`, `pending` while the
   * engine prepares it, or `none` when the engine keeps none for that call. Throws a VendorError only
   * when the request itself fails.
   */
  recording(engineCallId: string): Promise<RecordingState>;
  /**
   * The SIP address a carrier sends calls to for this credential: trunk origination (7.1, 7.3, 7.5:
   * an organization's own OpenAI project has its own, because the project ID is in it) and Out-B
   * bridges (9.2).
   */
  sipUri(credential: Credential): Promise<string>;
  /**
   * A read-only call that proves the credential works: validation on save, the daily re-check and the
   * re-check after a failure (7.5 "Validation"), and the per-minute API checks (13.4). Throws a
   * VendorError: `auth` when the credential is refused.
   */
  check(credential: Credential): Promise<void>;
  /** `drv ops prepare`: creates what the engine needs for a credential: agents, voices, webhooks (7.3). */
  prepare?(credential: Credential): Promise<void>;
  /**
   * Renders text as a recorded clip in the agent's voice and the engine's `fixtureFormat`: the
   * outbound opening per callee (9.2 "Opening") and the organization's voicemail message (11.3). Only
   * where `can.fixtures`. W2-VM stores it with BlobStore and passes a signed URL; the voicemail clip
   * must also be audio the carrier plays (WAV or MP3). QUESTIONS.md Q12.
   */
  renderClip?(text: string, voice: string, language: LanguageTag): Promise<EngineRecording>;
}
