// An HTTP-level fake of OpenAI's Live API, built from OpenAI's reference and guides (read on 9 December
// 2026) and design 10.2: a real local HTTP server (node:http) with a WebSocket side for the sideband,
// so the adapter's own `fetch` and WebSocket client run against it on Bun and Node 24. It signs
// webhooks as Standard Webhooks, keeps the sessions it announced or placed, logs every request with
// the credential its key belongs to, and can fail the next request of a method the way OpenAI
// answers it (`failNext`). PROVISIONAL like the contracts' fakes: phase 0's recordings correct it.
//
// Where OpenAI documents nothing, the fake does what the adapter's QUESTIONS.md reads: a sideband
// failure is an `error` event naming the command's `event_id` (Q5), the clip event gets no answer (Q4),
// the `content` of a session that kept no recording is a 404 saying it wasn't stored (Q10), and a
// question's words are what the caller said before it (Q7).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  type Credential,
  type CredentialRef,
  type CredentialResolver,
  credentialRef,
  type OpenAiCredential,
  type RawRequest,
  type VendorFailureKind,
  type WebhookResponse,
} from '@devresponse/voice-contracts';
import type {
  VoiceEngineCallEnd,
  VoiceEngineDialledCall,
  VoiceEngineFailurePoint,
  VoiceEngineIncomingCallInput,
  VoiceEngineOtherHookInput,
  VoiceEngineReceivedPlan,
  VoiceEngineRecordingInput,
  VoiceEngineSessionInput,
  VoiceEngineSignedCall,
  VoiceEngineVendorRequest,
  VoiceEventInput,
} from '@devresponse/voice-contracts/suites';
import { webhookSignature } from '../src/webhook.ts';
import { acceptUpgrade, refuseUpgrade, type ServerSocket } from './websocket-server.ts';

export const FAKE_EDGE = 'https://edge.example.test';
export const FAKE_SIP_HOST = 'sip.openai.example.test';

/** The recording a session keeps unless the test says otherwise: a few bytes, as the adapter passes them on unread. */
export const DEFAULT_RECORDING: VoiceEngineRecordingInput = {
  bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x20]),
  contentType: 'audio/wav',
};

/** A 24 kHz mono 16-bit WAV of `ms` of silence: what OpenAI's speech endpoint returns for `wav`. */
export function silentWav(ms: number, sampleRateHz = 24_000): Uint8Array {
  const samples = Math.round((sampleRateHz * ms) / 1000);
  const data = samples * 2;
  const wav = Buffer.alloc(44 + data);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + data, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRateHz, 24);
  wav.writeUInt32LE(sampleRateHz * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(data, 40);
  return new Uint8Array(wav);
}

/** PCM16LE samples whose RMS is `rms` (a square wave), as base64: reflected audio on the sideband. */
export function pcm16AtRms(rms: number, samples = 240): string {
  const amplitude = Math.round(Math.min(1, Math.max(0, rms)) * 32767);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  return pcm.toString('base64');
}

/** How OpenAI answers each failure kind (7.3; Q6, Q194): `quota` as a 429 that names it, the rest by status. */
export function failureAnswer(kind: VendorFailureKind): { status: number; error: { type: string; code: string } } {
  switch (kind) {
    case 'unavailable':
      return { status: 503, error: { type: 'server_error', code: 'server_error' } };
    case 'timeout':
      return { status: 504, error: { type: 'server_error', code: 'timeout' } };
    case 'quota':
      return { status: 429, error: { type: 'insufficient_quota', code: 'insufficient_quota' } };
    case 'rate_limited':
      return { status: 429, error: { type: 'requests', code: 'rate_limit_exceeded' } };
    case 'auth':
      return { status: 401, error: { type: 'invalid_request_error', code: 'invalid_api_key' } };
    case 'invalid_request':
      return { status: 400, error: { type: 'invalid_request_error', code: 'invalid_value' } };
    case 'not_found':
      return { status: 404, error: { type: 'invalid_request_error', code: 'not_found' } };
  }
}

/** The sideband commands and the method that sends each (VoiceEngineFailurePoint). */
const COMMANDS: Readonly<Record<string, VoiceEngineFailurePoint>> = {
  'session.instructions.append': 'instruct',
  'session.output_audio.fixture.play': 'playFixture',
  'session.commentary.append': 'answerQuestion',
};

/** The acknowledgement OpenAI documents for a command; none for the clip event (Q4). */
const ACKS: Readonly<Record<string, string>> = {
  'session.instructions.append': 'session.instructions.appended',
  'session.commentary.append': 'session.commentary.appended',
};

interface Account {
  credential: OpenAiCredential;
}

interface Follower {
  socket: ServerSocket;
  credential: CredentialRef;
}

interface FakeSession {
  id: string;
  projectId: string;
  state: 'incoming' | 'accepted' | 'rejected' | 'dialled' | 'ended';
  session: Record<string, unknown> | null;
  rejectedWith: number | null;
  transfers: string[];
  dialled: VoiceEngineDialledCall | null;
  recording: VoiceEngineRecordingInput | null;
  held: { retryAfterMs: number | null } | null;
  followers: Set<Follower>;
  inputs: VoiceEngineSessionInput[];
  /** The leg's progress as the vendor reported it, for `failed` events (Q6). */
  phase: 'pre_ring' | 'ringing' | 'after_answer';
}

export interface FakeOpenAiOptions {
  credentials: Pick<CredentialResolver, 'byRouteToken'>;
  /** The clock webhooks are signed at, shared with the engine. */
  now: () => Date;
}

export class FakeOpenAi {
  readonly #options: FakeOpenAiOptions;
  readonly #accounts = new Map<string, Account>();
  readonly #refused = new Set<string>();
  readonly #sessions = new Map<string, FakeSession>();
  readonly #requests: VoiceEngineVendorRequest[] = [];
  readonly #failNext = new Map<VoiceEngineFailurePoint, VendorFailureKind>();
  /** The failure a sideband handshake answered, which the adapter's follow-up HTTPS request meets too. */
  readonly #attachFailure = new Map<string, VendorFailureKind>();
  #server: Server | null = null;
  #count = 0;
  #events = 0;

  constructor(options: FakeOpenAiOptions) {
    this.#options = options;
  }

  /** Starts the server; returns the base URL the adapter is given, such as `http://127.0.0.1:1234/v1`. */
  async start(): Promise<string> {
    const server = createServer((req, res) => {
      this.#http(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.#upgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.#server = server;
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/v1`;
  }

  async stop(): Promise<void> {
    for (const session of this.#sessions.values()) for (const follower of session.followers) follower.socket.destroy();
    const server = this.#server;
    this.#server = null;
    if (server === null) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** The vendor takes this credential's key from now on, as its account. */
  accept(credential: Credential): void {
    if (credential.vendor !== 'openai') throw new Error('the OpenAI fake takes OpenAI credentials');
    this.#accounts.set(credential.apiKey.reveal(), { credential });
  }

  refuse(credential: Credential): void {
    this.#refused.add(refKey(credentialRef(credential)));
  }

  requests(): readonly VoiceEngineVendorRequest[] {
    return [...this.#requests];
  }

  /** Fails the next request of the method; false for a method that makes none here (`sipUri`, `prepare`). */
  failNext(point: VoiceEngineFailurePoint, kind: VendorFailureKind): boolean {
    if (point === 'sipUri' || point === 'prepare') return false;
    this.#failNext.set(point, kind);
    return true;
  }

  sipUriOf(credential: Credential): string {
    if (credential.vendor !== 'openai') throw new Error('not an OpenAI credential');
    return `sip:${credential.projectId}@${FAKE_SIP_HOST};transport=tls`;
  }

  // Webhooks ------------------------------------------------------------------------------------

  async signedIncomingCall(input: VoiceEngineIncomingCallInput): Promise<VoiceEngineSignedCall> {
    const credential = await this.#byRouteToken(input.routeToken);
    this.#count += 1;
    const id = `sess_fake_${this.#count}`;
    this.#sessions.set(id, newSession(id, credential.projectId, 'incoming'));
    const fromUser = input.from;
    const sipHeaders = [
      { name: 'From', value: `"Caller" <sip:${fromUser}@203.0.113.10>;tag=fake${this.#count}` },
      {
        name: 'To',
        value: `<sip:${input.to ?? credential.projectId}@${FAKE_SIP_HOST}>`,
      },
      { name: 'Call-ID', value: `fake-call-${this.#count}@203.0.113.10` },
      ...(input.taskId === undefined ? [] : [{ name: 'X-DR-Task', value: input.taskId }]),
    ];
    const request = this.#signed(credential, input.routeToken, input.signedAt, input.eventId, {
      type: 'live.transport.incoming',
      data: { type: 'sip', session_id: id, sip_headers: sipHeaders },
    });
    return { request, engineCallId: id };
  }

  async signedOtherHook(input: VoiceEngineOtherHookInput): Promise<RawRequest> {
    const credential = await this.#byRouteToken(input.routeToken);
    this.#count += 1;
    return this.#signed(credential, input.routeToken, input.signedAt, undefined, {
      type: 'batch.completed',
      data: { id: `batch_fake_${this.#count}` },
    });
  }

  #signed(
    credential: Credential,
    routeToken: string,
    signedAt: Date | undefined,
    eventId: string | undefined,
    event: { type: string; data: unknown },
  ): RawRequest {
    this.#count += 1;
    const id = eventId ?? `evt_fake_${this.#count}`;
    const seconds = Math.floor((signedAt ?? this.#options.now()).getTime() / 1000);
    const body = new TextEncoder().encode(
      JSON.stringify({ object: 'event', id, type: event.type, created_at: seconds, data: event.data }),
    );
    const secret =
      'webhookSecret' in credential && credential.webhookSecret !== null ? credential.webhookSecret.reveal() : '';
    const timestamp = String(seconds);
    return {
      method: 'POST',
      url: `${FAKE_EDGE}/hooks/openai/${routeToken}`,
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': timestamp,
        'webhook-signature': webhookSignature(secret, id, timestamp, body),
      },
      body,
    };
  }

  async #byRouteToken(routeToken: string): Promise<OpenAiCredential> {
    const credential = await this.#options.credentials.byRouteToken('openai', routeToken);
    if (credential === null || credential.vendor !== 'openai') throw new Error(`no OpenAI credential ${routeToken}`);
    return credential;
  }

  // What the vendor side saw ------------------------------------------------------------------------

  receivedPlan(engineCallId: string, _response: WebhookResponse | null): VoiceEngineReceivedPlan | null {
    const session = this.#sessions.get(engineCallId)?.session;
    if (session === null || session === undefined) return null;
    const input = (session.input as Array<{ content: Array<{ text: string }> }> | undefined) ?? [];
    const delegation = session.delegation as { type: string; responses?: { tools?: unknown[] } } | undefined;
    const mcp = (delegation?.responses?.tools ?? []).find(
      (tool): tool is { server_url: string; authorization: string; allowed_tools: string[] } =>
        typeof tool === 'object' && tool !== null && (tool as { type?: unknown }).type === 'mcp',
    );
    return {
      instructions: String(session.instructions ?? ''),
      greeting: input.map((message) => message.content.map((part) => part.text).join(' ')).join('\n'),
      store: session.store === true,
      voice: String((session.audio as { output?: { voice?: unknown } } | undefined)?.output?.voice ?? ''),
      callToken: mcp?.authorization ?? '',
      allowedTools: mcp?.allowed_tools ?? [],
      toolUrls: mcp === undefined ? [] : [mcp.server_url],
    };
  }

  rejectedWith(engineCallId: string): number | null {
    return this.#sessions.get(engineCallId)?.rejectedWith ?? null;
  }

  transfersOf(engineCallId: string): readonly string[] {
    return [...(this.#sessions.get(engineCallId)?.transfers ?? [])];
  }

  dialledCall(engineCallId: string): VoiceEngineDialledCall | null {
    return this.#sessions.get(engineCallId)?.dialled ?? null;
  }

  callIsUp(engineCallId: string): boolean {
    const state = this.#sessions.get(engineCallId)?.state;
    return state === 'incoming' || state === 'accepted' || state === 'dialled';
  }

  sessionInputs(engineCallId: string): readonly VoiceEngineSessionInput[] {
    return [...(this.#sessions.get(engineCallId)?.inputs ?? [])];
  }

  // Driving a call ----------------------------------------------------------------------------------

  /** Sends one raw sideband message to every attachment of the session, with an `event_id` unless it has one. */
  send(engineCallId: string, message: Record<string, unknown>): void {
    const session = this.#session(engineCallId);
    this.#events += 1;
    const full = { event_id: `event_fake_${this.#events}`, ...message };
    for (const follower of session.followers) follower.socket.sendText(JSON.stringify(full));
  }

  /** A VoiceEvent as the vendor sends it on the sideband (10.2), with the progress it implies first (Q6, Q7). */
  emit(engineCallId: string, event: VoiceEventInput): void {
    const session = this.#session(engineCallId);
    const send = (message: Record<string, unknown>) => this.send(engineCallId, message);
    switch (event.type) {
      case 'started':
        send({ type: 'session.started' });
        return;
      case 'ringing':
        session.phase = 'ringing';
        send({ type: 'transport.ringing' });
        return;
      case 'answered':
        session.phase = 'after_answer';
        send({ type: 'transport.answered' });
        return;
      case 'failed': {
        if (event.phase === 'ringing' && session.phase !== 'ringing') send({ type: 'transport.ringing' });
        if (event.phase === 'after_answer' && session.phase !== 'after_answer') send({ type: 'transport.answered' });
        if (event.phase === 'pre_ring' && session.phase !== 'pre_ring') {
          throw new Error('the fake cannot fail a leg before ringing after it rang');
        }
        session.phase = 'pre_ring';
        const code = event.sipCode === null ? (event.code ?? 'call_failed') : String(event.sipCode);
        send({ type: 'transport.failed', error: { code, message: 'the call failed' } });
        return;
      }
      case 'said':
        send({
          type: event.who === 'caller' ? 'session.input_transcript.delta' : 'session.output_transcript.delta',
          delta: event.text,
        });
        return;
      case 'audio-level':
        event.who === 'caller'
          ? this.#sendAudio(engineCallId, { type: 'session.input_audio.append', audio: pcm16AtRms(event.rms) })
          : this.#sendAudio(engineCallId, {
              type: 'session.output_audio.delta',
              delta: pcm16AtRms(event.rms),
              start_ms: 0,
              end_ms: 10,
            });
        return;
      case 'key':
        send({ type: 'transport.dtmf.received', digit: event.key });
        return;
      case 'question':
        // The documented event carries no words: the caller said them first (Q7).
        if (event.text !== '') send({ type: 'session.input_transcript.delta', delta: event.text });
        send({ type: 'session.delegation.created', delegation: { id: event.delegationId, target: 'client' } });
        return;
      case 'usage':
        send({ type: 'session.usage.updated', usage: { seconds: event.billedSeconds } });
        return;
      case 'ended':
        send({ type: 'session.closed', reason: event.reason });
        return;
    }
  }

  /** Reflected audio carries no `event_id` (server-controls guide). */
  #sendAudio(engineCallId: string, message: Record<string, unknown>): void {
    for (const follower of this.#session(engineCallId).followers) follower.socket.sendText(JSON.stringify(message));
  }

  endCall(engineCallId: string, end: VoiceEngineCallEnd = {}): void {
    this.#end(this.#session(engineCallId), end.reason ?? 'ended', end.recording);
  }

  loseChannel(engineCallId: string): void {
    const session = this.#session(engineCallId);
    for (const follower of session.followers) follower.socket.destroy();
    session.followers.clear();
  }

  holdRecording(engineCallId: string, retryAfterMs: number | null): void {
    this.#session(engineCallId).held = { retryAfterMs };
  }

  releaseRecording(engineCallId: string): void {
    this.#session(engineCallId).held = null;
  }

  #end(session: FakeSession, reason: string, recording?: VoiceEngineRecordingInput | null): void {
    if (session.state !== 'ended') {
      session.state = 'ended';
      session.recording = recording === undefined ? DEFAULT_RECORDING : recording;
    } else if (recording !== undefined) session.recording = recording;
    for (const follower of session.followers) {
      this.#events += 1;
      follower.socket.sendText(
        JSON.stringify({ type: 'session.closed', event_id: `event_fake_${this.#events}`, reason }),
      );
      follower.socket.close(1000);
    }
    session.followers.clear();
  }

  #session(engineCallId: string): FakeSession {
    const session = this.#sessions.get(engineCallId);
    if (session === undefined) throw new Error(`no session ${engineCallId}`);
    return session;
  }

  // The HTTP side -----------------------------------------------------------------------------------

  /** The account the request's key belongs to, logged with its method; or the answer to send instead. */
  #authorize(
    authorization: string | undefined,
    point: VoiceEngineFailurePoint,
  ): { account: Account } | { status: number; body: unknown } {
    const key = authorization?.startsWith('Bearer ') === true ? authorization.slice('Bearer '.length) : '';
    const account = this.#accounts.get(key);
    if (account === undefined) return { status: 401, body: { error: failureAnswer('auth').error } };
    const ref = credentialRef(account.credential);
    this.#requests.push({ method: point, credential: ref });
    if (this.#refused.has(refKey(ref))) return { status: 401, body: { error: failureAnswer('auth').error } };
    const kind = this.#failNext.get(point);
    if (kind !== undefined) {
      this.#failNext.delete(point);
      const answer = failureAnswer(kind);
      return { status: answer.status, body: { error: { ...answer.error, message: `fake ${kind}` } } };
    }
    return { account };
  }

  async #http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake');
    const body = await readBody(req);
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(value === null ? '' : JSON.stringify(value));
    };
    const route = routeOf(req.method ?? 'GET', url.pathname);
    if (route === null) return json(404, { error: { code: 'unknown_url' } });
    const authorized = this.#authorize(req.headers.authorization, route.point);
    if (route.point === 'follow') {
      // The adapter's HTTPS request after a failed handshake meets the same failure (Q1).
      const failure = this.#attachFailure.get(route.sessionId ?? '');
      this.#attachFailure.delete(route.sessionId ?? '');
      if ('status' in authorized) return json(authorized.status, authorized.body);
      if (failure !== undefined) {
        const answer = failureAnswer(failure);
        return json(answer.status, { error: answer.error });
      }
      return json(426, { error: { code: 'upgrade_required' } });
    }
    if ('status' in authorized) return json(authorized.status, authorized.body);
    const { account } = authorized;
    const projectId = account.credential.projectId;
    const payload = body.length === 0 ? null : (JSON.parse(body) as Record<string, unknown>);
    switch (route.point) {
      case 'check':
        return json(200, { id: route.model, object: 'model', owned_by: 'openai' });
      case 'renderClip': {
        const audio = silentWav(100);
        res.writeHead(200, { 'content-type': 'audio/wav' });
        return void res.end(Buffer.from(audio));
      }
      case 'placeCall': {
        const transport = payload?.transport as
          | { type?: string; destination?: string; trunk?: Record<string, unknown> }
          | undefined;
        const trunk = transport?.trunk as
          | { provider_url?: string; caller_number?: string; auth?: { username?: string; password?: string } }
          | undefined;
        if (transport?.type !== 'sip' || trunk === undefined || typeof payload?.session !== 'object') {
          return json(400, { error: { code: 'invalid_value' } });
        }
        this.#count += 1;
        const id = `sess_fake_${this.#count}`;
        const session = newSession(id, projectId, 'dialled');
        session.session = payload.session as Record<string, unknown>;
        session.dialled = {
          to: String(transport.destination),
          from: String(trunk.caller_number),
          terminationUri: String(trunk.provider_url),
          auth: { username: String(trunk.auth?.username), password: String(trunk.auth?.password) },
        };
        this.#sessions.set(id, session);
        return json(201, { session: { id }, transport: { type: 'sip' } });
      }
      default:
        break;
    }
    const session = this.#sessions.get(route.sessionId ?? '');
    if (session === undefined || session.projectId !== projectId) {
      return json(404, { error: { code: 'session_not_found' } });
    }
    switch (route.point) {
      case 'answer':
        if (session.state !== 'incoming') return json(409, { error: { code: 'decision_already_made' } });
        session.state = 'accepted';
        session.session = (payload?.session as Record<string, unknown> | undefined) ?? null;
        return json(200, null);
      case 'reject': {
        const status = Number(payload?.status_code);
        if (!Number.isInteger(status) || status < 300 || status > 699)
          return json(400, { error: { code: 'invalid_value' } });
        if (session.state !== 'incoming') return json(409, { error: { code: 'decision_already_made' } });
        session.state = 'rejected';
        session.rejectedWith = status;
        return json(200, null);
      }
      case 'hangUp':
        this.#end(session, 'hangup');
        return json(200, null);
      case 'transfer':
        if (session.state !== 'accepted' && session.state !== 'dialled') {
          return json(409, { error: { code: 'session_not_active' } });
        }
        session.transfers.push(String(payload?.target_uri));
        return json(200, null);
      case 'recording': {
        if (session.state !== 'ended') return json(404, null);
        if (session.held !== null) {
          const wait = session.held.retryAfterMs;
          return json(404, null, wait === null ? {} : { 'retry-after': String(Math.ceil(wait / 1000)) });
        }
        if (session.recording === null) {
          return json(404, {
            error: { code: 'session_not_stored', message: 'The session was not started with storage enabled.' },
          });
        }
        res.writeHead(200, { 'content-type': session.recording.contentType });
        return void res.end(Buffer.from(session.recording.bytes));
      }
      default:
        return json(404, { error: { code: 'unknown_url' } });
    }
  }

  // The sideband ------------------------------------------------------------------------------------

  #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://fake');
    const route = routeOf('GET', url.pathname);
    if (route === null || route.point !== 'follow') {
      refuseUpgrade(socket, 404, '{}');
      return;
    }
    const sessionId = route.sessionId ?? '';
    const authorized = this.#authorize(req.headers.authorization, 'follow');
    // Node 24's client repeats a handshake refused with 401 once; the vendor refuses it the same way.
    const failing = this.#attachFailure.get(sessionId);
    if (failing !== undefined && !('status' in authorized)) {
      const answer = failureAnswer(failing);
      refuseUpgrade(socket, answer.status, JSON.stringify({ error: answer.error }));
      return;
    }
    if ('status' in authorized) {
      const kind = failureKind(authorized.status, authorized.body);
      if (kind !== null) this.#attachFailure.set(sessionId, kind);
      refuseUpgrade(socket, authorized.status, JSON.stringify(authorized.body));
      return;
    }
    const session = this.#sessions.get(sessionId);
    if (
      session === undefined ||
      session.projectId !== authorized.account.credential.projectId ||
      session.state === 'ended' ||
      session.state === 'rejected'
    ) {
      this.#attachFailure.set(sessionId, 'not_found');
      refuseUpgrade(socket, 404, JSON.stringify({ error: { code: 'session_not_found' } }));
      return;
    }
    const credential = credentialRef(authorized.account.credential);
    const follower: Follower = {
      credential,
      socket: acceptUpgrade(req, socket, head, {
        onText: (text) => this.#command(session, follower, text),
        onClose: () => session.followers.delete(follower),
      }),
    };
    session.followers.add(follower);
  }

  #command(session: FakeSession, follower: Follower, raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(message.type);
    const eventId = typeof message.event_id === 'string' ? message.event_id : undefined;
    const point = COMMANDS[type];
    const answer = (value: Record<string, unknown>) => {
      this.#events += 1;
      follower.socket.sendText(JSON.stringify({ event_id: `event_fake_${this.#events}`, ...value }));
    };
    if (point === undefined) {
      answer({
        type: 'error',
        error: { type: 'invalid_request_error', code: 'unknown_event', event_id: eventId },
      });
      return;
    }
    this.#requests.push({ method: point, credential: follower.credential });
    const kind = this.#failNext.get(point);
    if (kind !== undefined) {
      this.#failNext.delete(point);
      answer({
        type: 'error',
        error: { ...failureAnswer(kind).error, message: `fake ${kind}`, event_id: eventId },
      });
      return;
    }
    const content = String(message.content ?? '');
    if (point === 'instruct') session.inputs.push({ kind: 'instruction', text: content });
    else if (point === 'playFixture') session.inputs.push({ kind: 'fixture', url: String(message.url) });
    else session.inputs.push({ kind: 'answer', delegationId: String(message.delegation_id), text: content });
    const ack = ACKS[type];
    if (ack !== undefined) answer({ type: ack, client_event_id: eventId });
  }
}

function newSession(id: string, projectId: string, state: FakeSession['state']): FakeSession {
  return {
    id,
    projectId,
    state,
    session: null,
    rejectedWith: null,
    transfers: [],
    dialled: null,
    recording: null,
    held: null,
    followers: new Set(),
    inputs: [],
    phase: 'pre_ring',
  };
}

function refKey(ref: CredentialRef): string {
  return `${ref.id}@${ref.version}`;
}

/** The kind a refused handshake stands for, so the follow-up HTTPS request meets the same failure. */
function failureKind(status: number, body: unknown): VendorFailureKind | null {
  const code = (body as { error?: { code?: string } } | null)?.error?.code;
  if (code === 'insufficient_quota') return 'quota';
  if (code === 'rate_limit_exceeded') return 'rate_limited';
  if (status === 401) return 'auth';
  if (status === 503) return 'unavailable';
  if (status === 504) return 'timeout';
  if (status === 404) return 'not_found';
  if (status === 400) return 'invalid_request';
  return null;
}

interface Route {
  point: VoiceEngineFailurePoint;
  sessionId?: string;
  model?: string;
}

function routeOf(method: string, path: string): Route | null {
  if (method === 'POST' && path === '/v1/live/sessions') return { point: 'placeCall' };
  if (method === 'POST' && path === '/v1/audio/speech') return { point: 'renderClip' };
  const model = /^\/v1\/models\/([^/]+)$/.exec(path);
  if (method === 'GET' && model !== null) return { point: 'check', model: decodeURIComponent(model[1] ?? '') };
  const session = /^\/v1\/live\/sessions\/([^/]+)\/([a-z]+)$/.exec(path);
  if (session === null) return null;
  const sessionId = decodeURIComponent(session[1] ?? '');
  const action = session[2];
  const points: Record<string, [string, VoiceEngineFailurePoint]> = {
    accept: ['POST', 'answer'],
    reject: ['POST', 'reject'],
    hangup: ['POST', 'hangUp'],
    refer: ['POST', 'transfer'],
    content: ['GET', 'recording'],
    attach: ['GET', 'follow'],
  };
  const found = points[action ?? ''];
  if (found === undefined || found[0] !== method) return null;
  return { point: found[1], sessionId };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
