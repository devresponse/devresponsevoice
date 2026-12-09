// OpenAI GPT-Live, the live voice engine (4.1, 7.1), as a VoiceEngine (10.6). W1-OA.
//
// Calls (10.2, following OpenAI's Live API reference read on 9 December 2026):
//   POST /v1/live/sessions/{id}/accept | reject | hangup | refer      answer, reject, hangUp, transfer
//   POST /v1/live/sessions                                            placeCall (Out-A)
//   GET  /v1/live/sessions/{id}/content                               recording
//   wss  /v1/live/sessions/{id}/attach                                follow (the sideband)
//   GET  /v1/models/{model}                                           check
//   POST /v1/audio/speech                                             renderClip
//
// Whose key (7.5; contracts Q4, Q5, Q73): it reads no key from the environment. It is given a
// CredentialResolver and a binding, as the adapter lookup makes it: bound to `{ orgId }`, every
// request asks `credentialFor(orgId, 'openai')`; bound to `{ credential }`, exactly that credential,
// which is how everything after a call starts keeps the call's version; unbound, the operator's
// default, `byId('env:openai')`. `verifyWebhook` finds the credential by its route token, and
// `sipUri` and `check` use the credential they are given. Keys travel only in the Authorization
// header and are never logged: `Secret` keeps them out of messages.

import {
  type AnswerResult,
  type Credential,
  type CredentialBinding,
  type CredentialResolver,
  checkSessionPlan,
  type EngineCapabilities,
  type EngineRecording,
  type IncomingCall,
  type LanguageTag,
  type LiveSession,
  type OpenAiCredential,
  type PlaceCallInput,
  type RawRequest,
  type RecordingState,
  type SessionPlan,
  VendorError,
  type VerifiedHook,
  type VoiceEngine,
  type VoiceEvent,
  type WebhookResponse,
  type WebhookVoiceEvents,
} from '@devresponse/voice-contracts';
import {
  drain,
  type Fetch,
  failureKindOf,
  GPT_LIVE_ID,
  parseJson,
  readJson,
  retryAfterMs,
  text,
  vendorError,
  vendorRequest,
  wordsOf,
} from './http.ts';
import { DEFAULT_LIVE_MODEL, DEFAULT_RESPONSES_MODEL, sessionConfig } from './session.ts';
import { type HeaderWebSocket, Sideband } from './sideband.ts';
import { checkSignature, readIncoming, verifiedHook } from './webhook.ts';

export const OPENAI_API_BASE = 'https://api.openai.com/v1';
/** OpenAI's global SIP host; `sip-eu.api.openai.com` and `sip-in.api.openai.com` keep data in a region. */
export const OPENAI_SIP_HOST = 'sip.api.openai.com';
/** The speech model clips are rendered with (`renderClip`; QUESTIONS.md Q9). */
export const DEFAULT_SPEECH_MODEL = 'gpt-4o-mini-tts';

/**
 * What GPT-Live can do (10.6). The design reads it as everything (contracts Q100). OpenAI's reference
 * documents no event for playing a clip, so `fixtures` is the design's assumption until phase 0 (Q4).
 * Clips are rendered by OpenAI's speech endpoint as 24 kHz mono WAV, which is what it returns for
 * `response_format: wav`.
 */
export const GPT_LIVE_CAPABILITIES: EngineCapabilities = {
  outboundSip: true,
  fixtures: true,
  fixtureFormat: { contentType: 'audio/wav', sampleRateHz: 24_000, channels: 1 },
  keypadEvents: true,
  sideband: true,
  clientDelegation: true,
};

/** OpenAI's `content` answer for a session that wasn't stored (provisional, Q10): no recording at all. */
const NOT_STORED_CODES = new Set(['session_not_stored', 'content_not_stored', 'storage_not_enabled']);

export interface GptLiveSettings {
  /** W1-CRED's resolver. */
  credentials: Pick<CredentialResolver, 'credentialFor' | 'byId' | 'byRouteToken'>;
  /** Default `https://api.openai.com/v1`. The sideband's `wss:` address is built from it. */
  baseUrl?: string;
  /** Default `sip.api.openai.com`. */
  sipHost?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Default: the runtime's own WebSocket, which takes headers on Bun and Node 24. */
  webSocket?: HeaderWebSocket;
  /** The clock webhooks are checked against and events stamped with. Default: the system clock. */
  now?: () => Date;
  /** Default `gpt-live-1.1` (10.2). */
  liveModel?: string;
  /** The Responses delegation model. Default `gpt-6-luna` (10.2). */
  responsesModel?: string;
  /** The model `renderClip` speaks with. Default `gpt-4o-mini-tts`. */
  speechModel?: string;
  /** Milliseconds for most requests. Default 30,000. */
  timeoutMs?: number;
  /** Milliseconds for accept and for placing a call, which wait for the session to start. Default 60,000. */
  sessionTimeoutMs?: number;
  /** Milliseconds for the sideband to open. Default 10,000. */
  attachTimeoutMs?: number;
  /** Milliseconds the vendor has to answer a sideband command. Default 5,000. */
  ackTimeoutMs?: number;
}

/** A factory as the adapter lookup takes one (`AdapterFactory` in packages/jobs): one instance per binding. */
export type GptLiveFactory = (bind: CredentialBinding | undefined) => VoiceEngine;

export function gptLiveFactory(settings: GptLiveSettings): GptLiveFactory {
  return (bind) => new GptLiveEngine(settings, bind);
}

/** The engine on the operator's default credential, or as bound. */
export function createGptLive(settings: GptLiveSettings, bind?: CredentialBinding): GptLiveEngine {
  return new GptLiveEngine(settings, bind);
}

const EMPTY_OK: WebhookResponse = { status: 200, headers: {}, body: null };

function isOpenAi(credential: Credential | null): credential is OpenAiCredential {
  return credential !== null && credential.vendor === 'openai';
}

export class GptLiveEngine implements VoiceEngine {
  readonly id = GPT_LIVE_ID;
  readonly vendor = 'openai' as const;
  readonly can: EngineCapabilities = GPT_LIVE_CAPABILITIES;
  readonly #settings: GptLiveSettings;
  readonly #bind: CredentialBinding | undefined;
  readonly #base: string;
  readonly #fetch: Fetch;
  readonly #now: () => Date;
  readonly #timeoutMs: number;
  readonly #sessionTimeoutMs: number;

  constructor(settings: GptLiveSettings, bind?: CredentialBinding) {
    this.#settings = settings;
    this.#bind = bind;
    this.#base = trimEnd(settings.baseUrl ?? OPENAI_API_BASE);
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
    this.#now = settings.now ?? (() => new Date());
    this.#timeoutMs = settings.timeoutMs ?? 30_000;
    this.#sessionTimeoutMs = settings.sessionTimeoutMs ?? 60_000;
  }

  // Webhooks (10.1) ------------------------------------------------------------------------------

  async verifyWebhook(req: RawRequest, routeToken: string): Promise<VerifiedHook | null> {
    const credential = await this.#settings.credentials.byRouteToken('openai', routeToken);
    // No credential, or no webhook secret yet: never a check with an empty key (Q2, Q73).
    if (!isOpenAi(credential) || credential.webhookSecret === null) return null;
    const secret = credential.webhookSecret.reveal();
    if (secret === '') return null;
    const receivedAt = this.#now();
    const checked = checkSignature({ secret, headers: req.headers, body: req.body, nowMs: receivedAt.getTime() });
    if (checked === null) return null;
    return verifiedHook(req, credential, checked, receivedAt);
  }

  parseIncoming(hook: VerifiedHook): IncomingCall | null {
    const call = readIncoming(hook.payload, hook.credential, hook.receivedAt);
    return call === null ? null : { engine: GPT_LIVE_ID, ...call };
  }

  /** GPT-Live sends call events on its sideband (`follow`), never by webhook. */
  parseEvents(_hook: VerifiedHook): WebhookVoiceEvents | null {
    return null;
  }

  // Answering (9.1) ------------------------------------------------------------------------------

  async answer(call: IncomingCall, plan: SessionPlan): Promise<AnswerResult> {
    checkSessionPlan(plan);
    try {
      const credential = await this.#credential();
      const response = await vendorRequest({
        fetch: this.#fetch,
        timeoutMs: this.#sessionTimeoutMs,
        method: 'POST',
        url: this.#sessionUrl(call.engineCallId, 'accept'),
        apiKey: credential.apiKey.reveal(),
        body: { session: sessionConfig(plan, this.#models()) },
      });
      await drain(response);
      // GPT-Live takes the plan in the accept request; its webhook gets an empty 200 (9.1, 3b).
      return { ok: true, webhookResponse: EMPTY_OK };
    } catch (error) {
      if (error instanceof VendorError) return { ok: false, failure: error.kind, detail: error.message };
      throw error;
    }
  }

  async reject(call: IncomingCall, sipStatus: 404 | 503 | 603): Promise<{ webhookResponse: WebhookResponse }> {
    await this.#post(this.#sessionUrl(call.engineCallId, 'reject'), { status_code: sipStatus });
    return { webhookResponse: EMPTY_OK };
  }

  // Out-A (4.2) ----------------------------------------------------------------------------------

  async placeCall(input: PlaceCallInput): Promise<{ engineCallId: string }> {
    checkSessionPlan(input.plan);
    const credential = await this.#credential();
    // One request, never retried: a retried create places a second call (OpenAI's reference).
    const response = await vendorRequest({
      fetch: this.#fetch,
      timeoutMs: this.#sessionTimeoutMs,
      method: 'POST',
      url: `${this.#base}/live/sessions`,
      apiKey: credential.apiKey.reveal(),
      body: {
        session: sessionConfig(input.plan, this.#models()),
        transport: {
          type: 'sip',
          destination: input.to,
          trunk: {
            // OpenAI takes only `sips:` here; the carrier's termination address is already one, passed on as given (Q11).
            provider_url: input.trunk.uri,
            caller_number: input.from,
            auth: {
              type: 'digest',
              username: input.trunk.auth.username,
              password: input.trunk.auth.password.reveal(),
            },
          },
        },
      },
    });
    const body = await readJson(response, 'POST /live/sessions');
    const engineCallId = text(body, 'session', 'id');
    if (engineCallId === undefined || engineCallId === '') {
      // The call may exist without an ID we can hang up: reported as the vendor's fault (9.2).
      throw vendorError('unavailable', 'POST /live/sessions answered without session.id', {
        status: response.status,
      });
    }
    return { engineCallId };
  }

  // Following a call (10.2, 9.3) -----------------------------------------------------------------

  async follow(engineCallId: string, onEvent: (event: VoiceEvent) => void): Promise<LiveSession> {
    const credential = await this.#credential();
    const apiKey = credential.apiKey.reveal();
    const url = this.#sessionUrl(engineCallId, 'attach');
    const Socket = this.#settings.webSocket ?? (globalThis.WebSocket as unknown as HeaderWebSocket);
    let socket: WebSocket;
    try {
      socket = new Socket(url.replace(/^http/, 'ws'), { headers: { authorization: `Bearer ${apiKey}` } });
    } catch (cause) {
      throw vendorError('unavailable', 'the sideband socket could not be created', { cause });
    }
    return Sideband.open({
      engineCallId,
      socket,
      onEvent,
      now: this.#now,
      attachTimeoutMs: this.#settings.attachTimeoutMs ?? 10_000,
      ackTimeoutMs: this.#settings.ackTimeoutMs ?? 5_000,
      handshakeFailed: () => this.#whyAttachFailed(url, apiKey),
      fixtures: this.can.fixtures,
      clientDelegation: this.can.clientDelegation,
    });
  }

  /**
   * The WebSocket API doesn't say why a handshake failed, so the same address is asked once over HTTPS
   * with the same key (Q1): an error answer gives the failure its kind (an exhausted quota, a refused
   * key, a 429), and an answer that asks for an upgrade means the failure was the connection's.
   */
  async #whyAttachFailed(url: string, apiKey: string): Promise<VendorError> {
    try {
      const response = await vendorRequest({
        fetch: this.#fetch,
        timeoutMs: this.#timeoutMs,
        method: 'GET',
        url,
        apiKey,
        allow: () => true,
      });
      const body = parseJson(await response.text());
      if (response.ok || response.status === 426) {
        return vendorError('unavailable', 'the sideband handshake failed, though the address takes the key');
      }
      const wait = retryAfterMs(response);
      return vendorError(
        failureKindOf(response.status, body),
        `the sideband handshake failed; its address answered ${response.status}`,
        { status: response.status, ...(wait === undefined ? {} : { retryAfterMs: wait }) },
      );
    } catch (error) {
      if (error instanceof VendorError) return error;
      return vendorError('unavailable', 'the sideband handshake failed', { cause: error });
    }
  }

  // Call control (9.1, 10.2) ---------------------------------------------------------------------

  async hangUp(engineCallId: string): Promise<void> {
    await this.#post(this.#sessionUrl(engineCallId, 'hangup'));
  }

  async transfer(engineCallId: string, telUri: string): Promise<void> {
    await this.#post(this.#sessionUrl(engineCallId, 'refer'), { target_uri: telUri });
  }

  /**
   * `GET …/content` (IN-8; Q12). A 404, or a 409 while the session is still live, is `pending`: right
   * after a call a recording being prepared can't be told from a missing one. An answer that says the
   * session wasn't stored is `none` (provisional until phase 0's `store-false` check, Q10).
   */
  async recording(engineCallId: string): Promise<RecordingState> {
    const credential = await this.#credential();
    const response = await vendorRequest({
      fetch: this.#fetch,
      timeoutMs: this.#timeoutMs,
      method: 'GET',
      url: this.#sessionUrl(engineCallId, 'content'),
      apiKey: credential.apiKey.reveal(),
      allow: (status) => status === 404 || status === 409 || status === 410,
    });
    if (response.ok) {
      const body = response.body;
      if (body === null) return { status: 'none' };
      return {
        status: 'ready',
        recording: { body, contentType: response.headers.get('content-type') ?? 'application/octet-stream' },
      };
    }
    const errorBody = parseJson(await response.text());
    const code = text(errorBody, 'error', 'code') ?? '';
    if (
      response.status === 410 ||
      NOT_STORED_CODES.has(code) ||
      /not started with storage|storage (?:is |was )?not enabled|was not stored/.test(wordsOf(errorBody))
    ) {
      return { status: 'none' };
    }
    return { status: 'pending', retryAfterMs: retryAfterMs(response) ?? null };
  }

  // Credentials (7.5) ----------------------------------------------------------------------------

  /** The project's SIP address: `sip:{projectId}@sip.api.openai.com;transport=tls` (SIP guide). No request. */
  async sipUri(credential: Credential): Promise<string> {
    if (!isOpenAi(credential))
      throw vendorError('invalid_request', `takes an OpenAI credential, not ${credential.vendor}`);
    const host = this.#settings.sipHost ?? OPENAI_SIP_HOST;
    return `sip:${encodeURIComponent(credential.projectId)}@${host};transport=tls`;
  }

  /**
   * Reads the live model with the credential: it proves the key works and that the project may use
   * the model (7.5 "Validation", 13.4). Read-only.
   */
  async check(credential: Credential): Promise<void> {
    if (!isOpenAi(credential))
      throw vendorError('invalid_request', `takes an OpenAI credential, not ${credential.vendor}`);
    const response = await vendorRequest({
      fetch: this.#fetch,
      timeoutMs: this.#timeoutMs,
      method: 'GET',
      url: `${this.#base}/models/${encodeURIComponent(this.#models().live)}`,
      apiKey: credential.apiKey.reveal(),
    });
    await drain(response);
  }

  // Clips (9.2 Opening, 11.3) --------------------------------------------------------------------

  /**
   * The text spoken in the agent's voice by OpenAI's speech endpoint, as 24 kHz mono WAV
   * (`can.fixtureFormat`). A small part of its own, so a speech dependency with two adapters can
   * replace it if Yuri chooses one (contracts Q12; QUESTIONS.md Q9).
   */
  async renderClip(text: string, voice: string, language: LanguageTag): Promise<EngineRecording> {
    const credential = await this.#credential();
    const response = await vendorRequest({
      fetch: this.#fetch,
      timeoutMs: this.#timeoutMs,
      method: 'POST',
      url: `${this.#base}/audio/speech`,
      apiKey: credential.apiKey.reveal(),
      body: {
        model: this.#settings.speechModel ?? DEFAULT_SPEECH_MODEL,
        input: text,
        voice,
        response_format: 'wav',
        instructions: `Speak in the language of the text (${language}), clearly, at a calm pace, as a receptionist would.`,
      },
    });
    const body = response.body;
    if (body === null) throw vendorError('unavailable', 'POST /audio/speech answered without audio');
    const format = GPT_LIVE_CAPABILITIES.fixtureFormat;
    return { body, contentType: format?.contentType ?? 'audio/wav' };
  }

  // Helpers ----------------------------------------------------------------------------------------

  #models(): { live: string; responses: string } {
    return {
      live: this.#settings.liveModel ?? DEFAULT_LIVE_MODEL,
      responses: this.#settings.responsesModel ?? DEFAULT_RESPONSES_MODEL,
    };
  }

  #sessionUrl(engineCallId: string, action: string): string {
    return `${this.#base}/live/sessions/${encodeURIComponent(engineCallId)}/${action}`;
  }

  async #post(url: string, body?: unknown): Promise<void> {
    const credential = await this.#credential();
    const response = await vendorRequest({
      fetch: this.#fetch,
      timeoutMs: this.#timeoutMs,
      method: 'POST',
      url,
      apiKey: credential.apiKey.reveal(),
      ...(body === undefined ? {} : { body }),
    });
    await drain(response);
  }

  /** The credential this instance's requests use (CredentialBinding; Q4, Q5). */
  async #credential(): Promise<OpenAiCredential> {
    const bind = this.#bind;
    const { credentials } = this.#settings;
    let credential: Credential | null;
    if (bind === undefined) credential = await credentials.byId('env:openai');
    else if ('orgId' in bind) credential = await credentials.credentialFor(bind.orgId, 'openai');
    else credential = bind.credential;
    if (credential === null) {
      throw vendorError('auth', 'no OpenAI credential for this binding: set OPENAI_API_KEY for the default');
    }
    if (!isOpenAi(credential)) {
      throw vendorError('invalid_request', `bound to a ${credential.vendor} credential, not an OpenAI one`);
    }
    return credential;
  }
}

function trimEnd(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}
