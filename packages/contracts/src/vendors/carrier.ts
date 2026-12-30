// The phone carrier: trunks, numbers, texts and Out-B dialing (10.6). Twilio is live, Telnyx the
// fallback (7.1). Adapters: W1-TW, W3-TX. Existing numbers stay with their carrier. New numbers follow
// `carrier.numbers`, which only an operator switches; outbound calls follow the route list; the
// `carrier` binding, which switches automatically, holds the rest (7.1, 4.2; QUESTIONS.md Q1).
//
// A carrier sends a text, and shows a caller ID, only from a number its own account holds
// (`sendText`, `dialAndBridge`). So a text goes out through the carrier and the account that hold its
// number, whatever the `carrier` binding answers, and code that sends one binds the carrier to them
// (`adapter('carrier', id, { credential })`). While that carrier is down, the text waits and is tried
// again; it never moves to the other carrier (Yuri, 8 December 2026, review item 65). For a number in
// an organization's own account, its texts and outbound calls wait while that account can't be used
// (OwnCarrierUnavailableError; review item 64). QUESTIONS.md Q199, Q202.
//
// A carrier may also place 13.4's synthetic probe calls (`placeProbeCall`, `probeCallStatus`;
// QUESTIONS.md Q270): it plays a caller who rings a test organization's number, says a few lines and
// hangs up.

import { z } from 'zod';
import { type CredentialId, type E164, E164Schema } from '../common.ts';
import type { Credential, DefaultCredentialId, Secret, Vendor } from './credentials.ts';
import type { RawRequest, VerifiedHook, WebhookResponse } from './http.ts';

export type CarrierId = 'twilio' | 'telnyx';

/**
 * What `ensureTrunk` sets on a trunk, as a patch (QUESTIONS.md Q8, Q9): a field left out keeps the
 * trunk's current value, and `null` removes it. So a failover sends only `origination`, and the monthly
 * rotation only `termination`, and neither undoes the other or drops the safety net.
 */
export interface TrunkSpec {
  /**
   * The trunk's name at the carrier, unique within the account: `ensureTrunk` creates the trunk of
   * this name or patches it. Whoever creates a trunk keeps the name on its row (8 `trunks.name`), so
   * a later patch (an inbound failover's `origination`, the monthly rotation's `termination`) finds
   * the same trunk (QUESTIONS.md Q250).
   */
  name: string;
  /**
   * Engine SIP addresses (VoiceEngine.sipUri), tried in priority order, lowest first: the carrier
   * moves on after a 5xx or no answer (7.1). Required when the trunk doesn't exist yet: without it,
   * creating one fails with `invalid_request`.
   */
  origination?: Array<{ uri: string; priority: number }>;
  /**
   * For engines that dial out through the carrier (Out-A). `credentialRef` names the carrier's
   * credential list; `ensureTrunk` creates it or rotates it to this username and password (7.3
   * "termination credentials"; 12: rotated monthly), and engines present them (TerminationRef.auth).
   * Each trunk has a list of its own (8 `trunks.termination_credential_ref`, unique per carrier
   * account; QUESTIONS.md Q250): rotating a list replaces what it holds, so a list two trunks shared
   * would lock one of them out.
   */
  termination?: { credentialRef: string; username: string; password: Secret; geo: Array<'CA' | 'US'> } | null;
  /** Where the carrier sends a call when every origination address fails: the safety net (9.1, IN-10). */
  disasterRecoveryUrl?: string | null;
}

/** A trunk at the carrier (8, `trunks`). */
export interface TrunkRef {
  carrier: CarrierId;
  /** The carrier's own trunk ID. */
  carrierTrunkId: string;
  /**
   * Set when the trunk has termination: where engines dial out through it (Out-A), as a `sips:` URI
   * with its port, such as `sips:<host>:5061`. Engines reach the carrier over SIP/TLS with SRTP (6.1, 9.1),
   * so a carrier adapter answers its TLS address, and an engine adapter passes it on in its vendor's
   * form (TerminationRef.uri; QUESTIONS.md Q251).
   */
  terminationUri: string | null;
  /**
   * The Voice credential whose account holds the trunk (8, `trunks.credential_id`): an organization's
   * own Twilio account, or the default (7.5 "Trunks"). Later work on the trunk binds to it.
   */
  credentialId: CredentialId | DefaultCredentialId;
}

/**
 * The query parameters a sender adds to a carrier status URL, which the carrier's signature covers
 * (10.1), so call setup can tell whose status it is: `call`, the call's ID, on an Out-B leg's
 * (DialAndBridgeInput.statusUrl; QUESTIONS.md Q174), and `number`, the sending number, on a text's
 * (Carrier.sendText; Q265), and `code`, the code message's ID, on both of a code call's URLs
 * (CodeCallInput; Q280).
 */
export const CARRIER_STATUS_URL_PARAMS = { call: 'call', number: 'number', code: 'code' } as const;

export interface DialAndBridgeInput {
  to: E164;
  from: E164;
  /** The engine's SIP address the carrier bridges to on "human" (9.2; VoiceEngine.sipUri). */
  sipUri: string;
  /** Sent with the bridge, including `X-DR-Task` (9.2). */
  headers: Readonly<Record<string, string>>;
  /** Answering-machine detection is always on for Out-B (9.2). */
  amd: true;
  /**
   * Call-status webhooks: `/hooks/{carrier}/{routeToken}/call-status` (10.1), with the token of the
   * credential the carrier is bound to. The dialer adds the call's ID as the `call` query parameter
   * (CARRIER_STATUS_URL_PARAMS.call), so call setup can report a status that arrives before `place`
   * answers (DialerProgress.report; QUESTIONS.md Q174). The adapter keeps the URL's query and may add its own.
   *
   * The `call` parameter alone proves nothing: an organization with its own carrier account can sign
   * a status that names another organization's call. Call setup reports a status only when the
   * webhook's credential (`VerifiedHook.credential`) is the one the dialer placed that call's legs
   * with, and drops it otherwise, before it opens the call's organization transaction (Q174).
   */
  statusUrl: string;
  /**
   * The AMD webhook: `/hooks/{carrier}/{routeToken}/amd` (10.1). The adapter carries what its reply
   * needs (the SIP address, the headers, the voicemail audio) in its own callback, because adapters
   * keep no state.
   */
  amdUrl: string;
  /** Played on "machine"; the call never reaches the engine (9.2). */
  voicemailAudioUrl: string;
}

/** A call's status as the carrier reports it (4.2 Out-B "outcome signals: carrier statuses"; OUT-4). */
export type CarrierCallStatus =
  | 'queued'
  | 'ringing'
  | 'answered'
  | 'completed'
  | 'busy'
  | 'no_answer'
  | 'failed'
  | 'canceled';

/**
 * The limits of a synthetic probe call (13.4; Carrier.placeProbeCall; QUESTIONS.md Q270). They keep
 * a script short enough for any carrier's call script (Twilio's TwiML takes up to 4,000 characters)
 * and a probe from holding a line for long.
 */
export const PROBE_CALLS = {
  MAX_STEPS: 8,
  MAX_PAUSE_SECONDS: 30,
  MAX_LINE_CHARS: 200,
  MIN_RING_SECONDS: 5,
  MAX_RING_SECONDS: 60,
  MIN_DURATION_SECONDS: 10,
  MAX_DURATION_SECONDS: 300,
} as const;

/** The languages a probe says its lines in: English and French (IN-1). */
export const PROBE_LANGUAGES = ['en', 'fr'] as const;
export type ProbeLanguage = (typeof PROBE_LANGUAGES)[number];

/**
 * A line a probe says: letters, digits, spaces and plain punctuation, at most
 * PROBE_CALLS.MAX_LINE_CHARS. No markup characters, so a line can't add a command to the carrier's
 * call script; adapters still escape it for their script's format.
 */
export const ProbeLineSchema = z
  .string()
  .min(1)
  .max(PROBE_CALLS.MAX_LINE_CHARS)
  .regex(/^[\p{L}\p{N} .,?!'\u2019:-]+$/u, "letters, digits, spaces and . , ? ! ' \u2019 : - only");

/** One step of a probe's script, run in order once the call is answered (13.4). */
export const ProbeStepSchema = z.discriminatedUnion('kind', [
  /** Silence, while the agent speaks: its greeting, or its answer. */
  z.strictObject({ kind: z.literal('pause'), seconds: z.number().int().min(1).max(PROBE_CALLS.MAX_PAUSE_SECONDS) }),
  /** A line, spoken by the carrier's text-to-speech in this language. */
  z.strictObject({ kind: z.literal('say'), text: ProbeLineSchema, language: z.enum(PROBE_LANGUAGES) }),
]);
export type ProbeStep = z.infer<typeof ProbeStepSchema>;

/** What `placeProbeCall` takes (13.4; QUESTIONS.md Q270). */
export const ProbeCallInputSchema = z.strictObject({
  /** The probe's test number: one the bound credential's account holds or has verified (as dialAndBridge). */
  from: E164Schema,
  /** The test organization's number, which the probe rings. */
  to: E164Schema,
  /** What the probe does once the call is answered, in order; then it hangs up. */
  script: z.array(ProbeStepSchema).min(1).max(PROBE_CALLS.MAX_STEPS),
  /** How long it lets the call ring before the carrier gives up (`no_answer`). */
  ringSeconds: z.number().int().min(PROBE_CALLS.MIN_RING_SECONDS).max(PROBE_CALLS.MAX_RING_SECONDS),
  /** The carrier ends the call this long after it is answered, whatever the script. */
  maxDurationSeconds: z.number().int().min(PROBE_CALLS.MIN_DURATION_SECONDS).max(PROBE_CALLS.MAX_DURATION_SECONDS),
});
export type ProbeCallInput = z.infer<typeof ProbeCallInputSchema>;

/** A probe call as the carrier reports it now (13.4; Carrier.probeCallStatus). */
export interface ProbeCallStatus {
  status: CarrierCallStatus;
  /** Billed duration once the call is over; null before, or where the carrier gives none. */
  durationSeconds: number | null;
  /** The SIP response code, where the carrier gives one. */
  sipCode: number | null;
}

/** The limits of a code call (Carrier.placeCodeCall; QUESTIONS.md Q280). */
export const CODE_CALLS = { MAX_LINES: 8, RING_SECONDS: 30, MAX_DURATION_SECONDS: 120, KEY_WAIT_SECONDS: 8 } as const;

/** What a code call says: lines in order, as a probe's (ProbeLineSchema), so no line can add a command. */
export const CodeCallLinesSchema = z
  .array(z.strictObject({ text: ProbeLineSchema, language: z.enum(PROBE_LANGUAGES) }))
  .min(1)
  .max(CODE_CALLS.MAX_LINES);
export type CodeCallLines = z.infer<typeof CodeCallLinesSchema>;

/** What `placeCodeCall` takes (QUESTIONS.md Q280). */
export const CodeCallInputSchema = z.strictObject({
  /** A number the bound credential's account holds or has verified (as dialAndBridge). */
  from: E164Schema,
  to: E164Schema,
  /** Said once the call is answered, and once more when no key was pressed; then the carrier hangs up. */
  prompt: CodeCallLinesSchema,
  /** The keypress webhook: `/hooks/{carrier}/{routeToken}/code-key`, with the message's ID as `code`. */
  keyUrl: z.url(),
  /** Status webhooks: `/hooks/{carrier}/{routeToken}/call-status`, with the message's ID as `code`. */
  statusUrl: z.url(),
});
export type CodeCallInput = z.infer<typeof CodeCallInputSchema>;

/** What a code call does after a keypress: says the lines, then hangs up or waits for one more key. */
export interface CodeCallReply {
  lines: CodeCallLines;
  /** Where the next keypress goes; null hangs up after the lines. */
  keyUrl: string | null;
}

/** What a carrier webhook says, in vendor-neutral terms (10.1). */
export type CarrierEvent =
  | {
      type: 'call.status';
      carrierCallId: string;
      status: CarrierCallStatus;
      /** Billed duration once the call is over; null before. */
      durationSeconds: number | null;
      /** The SIP response code, where the carrier gives one. */
      sipCode: number | null;
    }
  | {
      /** The Out-B detection result: "human" bridges to the engine, "machine" plays the voicemail (9.2). */
      type: 'amd';
      carrierCallId: string;
      result: 'human' | 'machine' | 'unknown';
    }
  | {
      /** The callee pressed a key on a code call (Carrier.placeCodeCall): `0` to `9`, `*` or `#`. */
      type: 'code.key';
      carrierCallId: string;
      key: string;
    }
  | {
      type: 'sms.received';
      messageId: string;
      /** As received: E.164 when the sender has one, otherwise the carrier's text. */
      from: string;
      to: E164;
      body: string;
    }
  | {
      type: 'sms.status';
      messageId: string;
      status: 'queued' | 'sent' | 'delivered' | 'failed' | 'undelivered';
      /** Segments as the carrier settles them (14.4 "text segments"); null until known. */
      segments: number | null;
    };

/** A carrier webhook, read: the event, and what the edge answers the carrier with. */
export interface CarrierWebhook {
  /** Null for a webhook that needs no handling. */
  event: CarrierEvent | null;
  /**
   * The reply the carrier expects. On Out-B's AMD webhook it bridges a human to the engine or plays
   * the voicemail (9.2). A carrier that takes commands instead of replies (Telnyx Call Control) has
   * them sent by `handleWebhook` itself, and the reply is an empty 200.
   */
  response: WebhookResponse;
}

/** Starting caller-ID verification (11.3): some carriers give a code the owner enters during the carrier's verification call. */
export type CallerIdVerification =
  | { status: 'verified' }
  | {
      status: 'pending';
      /** A code to show the owner, who enters it when the carrier calls (Twilio); null when the carrier sends one instead (Telnyx). */
      code: string | null;
    }
  | { status: 'unsupported' };

/**
 * A carrier (10.6). Methods that take a credential use it. The others use the credential the instance
 * was bound to by the adapter lookup (CredentialBinding): the organization's for new work, or the
 * account that holds the trunk, number or call (7.5 "Trunks", "Per call").
 */
export interface Carrier {
  readonly id: CarrierId;
  /** The vendor whose credentials it uses (7.5). */
  readonly vendor: Vendor;
  /**
   * Creates the trunk named `spec.name`, or patches it: fields the spec leaves out keep their value,
   * and `null` removes one (TrunkSpec). Idempotent; reordering origination is how inbound fails over
   * (7.3).
   */
  ensureTrunk(spec: TrunkSpec): Promise<TrunkRef>;
  searchNumbers(query: { country: 'CA' | 'US'; areaCode?: string }): Promise<E164[]>;
  buyNumber(e164: E164, trunk: TrunkRef, smsUrl: string): Promise<{ numberId: string }>;
  releaseNumber(numberId: string): Promise<void>;
  /** Starts verifying a number held elsewhere, so it can be shown as caller ID (11.3), or reports that it already is. */
  verifyCallerId(e164: E164): Promise<CallerIdVerification>;
  /** Completes a pending verification: submits the code the carrier sent the owner, or re-checks when the owner entered it on the carrier's call (code null). */
  confirmCallerId(e164: E164, code: string | null): Promise<'verified' | 'pending' | 'failed'>;
  /**
   * Registers a number the account holds for outbound caller ID: SHAKEN/STIR attestation and the
   * branded name (CNAM) shown to callees (11.3, 12 "Outbound spam labelling"; 10.2 Twilio "Trust Hub").
   * W2-CID calls it for each number it uses as outbound caller ID. The account's business profile and
   * the free carrier registries are one-time operator steps (runbook). A carrier with no equivalent
   * yet answers `unsupported` (QUESTIONS.md Q12).
   */
  registerOutboundNumber?(e164: E164, callerName: string): Promise<'registered' | 'pending' | 'unsupported'>;
  /**
   * Texts a message. `segments` is the carrier's count when it knows it at once; `sms.status` events
   * settle it (14.4). `from` is a number the bound credential's account holds at this carrier: for any
   * other sender it throws a VendorError `invalid_request` and sends nothing, as carriers refuse it
   * (7.1 "Existing numbers stay with their carrier"; Q199).
   *
   * `statusUrl` is the text's status webhook, `/hooks/{carrier}/{routeToken}/sms` (10.1), with the
   * route token of the credential that sends it, and the sender adds `from` as the `number` query
   * parameter (CARRIER_STATUS_URL_PARAMS.number). `sms.status` names only the carrier's message ID, and
   * the operator's default account holds every organization's numbers, so call setup counts a status's
   * segments (14.4) only when that number is in `phone_numbers` with the webhook's credential, and drops
   * any other (Q265). The adapter keeps the URL's query and may add its own.
   */
  sendText(message: { from: E164; to: E164; body: string; statusUrl?: string }): Promise<{
    id: string;
    segments: number | null;
  }>;
  /**
   * Out-B: the carrier dials, detects a machine, and bridges a human to the engine (9.2). `from` is a
   * number the bound credential's account holds, or one it has verified as caller ID (`verifyCallerId`):
   * for any other it throws a VendorError `invalid_request` and dials nothing (11.3 "caller ID only
   * from numbers held at the dialing carrier"; Q199).
   */
  dialAndBridge(input: DialAndBridgeInput): Promise<{ carrierCallId: string }>;
  /**
   * Ends or cancels a call the carrier dialled, before or after the bridge, so a phone is never rung
   * twice when the dialer moves to the next route (9.2), and an operator can hang up during AMD (10.4).
   * Ends a probe call too (placeProbeCall). Idempotent.
   */
  hangUp(carrierCallId: string): Promise<void>;
  /**
   * A synthetic probe call (13.4; QUESTIONS.md Q270): the carrier rings `to` from `from`, lets it ring
   * at most `ringSeconds`, and once the call is answered runs the script in order (pauses while the
   * agent speaks, lines in the probe's voice), then hangs up; it ends the call after
   * `maxDurationSeconds` whatever the script. No answering-machine detection and no webhooks: the
   * prober reads the outcome with probeCallStatus, and what the agent did from Voice's own records of
   * the call.
   *
   * An input ProbeCallInputSchema refuses throws a VendorError `invalid_request` before any request.
   * `from` is a number the bound credential's account holds or has verified as caller ID, as for
   * dialAndBridge: for any other it throws `invalid_request` and dials nothing (11.3; Q199).
   *
   * Optional, with probeCallStatus: a carrier has both or neither. A probe can ring a number any
   * carrier holds, so a carrier without them leaves its numbers to probes placed from another's.
   */
  placeProbeCall?(input: ProbeCallInput): Promise<{ carrierCallId: string }>;
  /**
   * A probe call's state as the carrier reports it now: its status, the billed duration once it is
   * over, and the SIP code where the carrier gives one (13.4). For a call that isn't in the bound
   * credential's account, or an unknown ID: a VendorError `not_found`. Present exactly when
   * placeProbeCall is.
   */
  probeCallStatus?(carrierCallId: string): Promise<ProbeCallStatus>;
  /**
   * A code call (QUESTIONS.md Q280): the carrier rings `to` from `from`, says the prompt and waits for
   * one key, which it sends to `keyUrl` (`code.key`); the edge answers with what codeCallReply makes.
   * The code is never in the input: whoever places the call says it only in that answer, so a
   * voicemail, which presses nothing, never records it. The carrier's statuses go to `statusUrl`.
   *
   * An input CodeCallInputSchema refuses throws a VendorError `invalid_request` before any request.
   * `from` is a number the bound credential's account holds or has verified as caller ID, as for
   * dialAndBridge: for any other it throws `invalid_request` and dials nothing (Q199).
   *
   * Optional, with codeCallReply: a carrier has both or neither. Without them a code goes by text only.
   */
  placeCodeCall?(input: CodeCallInput): Promise<{ carrierCallId: string }>;
  /** The answer to a `code-key` webhook, in the carrier's own form. Makes no request. */
  codeCallReply?(reply: CodeCallReply): WebhookResponse;
  /**
   * Checks a webhook's signature with the secret of the credential its route token names (10.1, 7.5).
   * Null when the token is unknown, the credential has no webhook secret yet (never a check with an
   * empty key), the signature fails, or the time the vendor signed is more than
   * INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before or after now (12; `VerifiedHook.signedAt`).
   */
  verifyWebhook(req: RawRequest, routeToken: string): Promise<VerifiedHook | null>;
  /**
   * Reads a verified webhook: `sms`, `call-status`, `amd`, `code-key` (10.1). Keeps no state. Any request it makes
   * (the commands of a carrier that takes commands, such as Telnyx Call Control) uses the webhook's
   * credential, `hook.credential`, whatever the instance is bound to: the call lives in the account
   * that dialled it (7.5 "Per call", 10.1).
   */
  handleWebhook(hook: VerifiedHook): Promise<CarrierWebhook>;
  /** A read-only call that proves the credential works (7.5 "Validation": Twilio `GET /Accounts/{sid}`; 13.4 API checks). Throws a VendorError: `auth` when refused. */
  check(credential: Credential): Promise<void>;
}
