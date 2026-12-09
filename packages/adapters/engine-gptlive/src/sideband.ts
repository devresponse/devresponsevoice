// The GPT-Live sideband (10.2): `wss://api.openai.com/v1/live/sessions/{session_id}/attach`, opened
// with the project's `Authorization: Bearer` header. Each attach first replays the last 3 seconds of
// events with their original `event_id`, so a session drops a repeat (OpenAI's server-controls guide).
//
// The runtime's own WebSocket client is used on both runtimes: Bun's and Node 24's (undici) each take
// the headers as `new WebSocket(url, { headers })` (test/websocket.test.ts proves it on both).
//
// `toVoiceEvents` maps one message to VoiceEvents, pure, so the replay test runs recorded traffic
// through exactly what a live session does. PROVISIONAL until phase 0's recordings (P0-2): it maps
// the messages 10.2 and OpenAI's guides name, and returns every other message with the reason it is
// ignored, so a recording shows what is missing instead of losing it (QUESTIONS.md Q5 to Q8).

import { randomUUID } from 'node:crypto';
import type { LiveSession, VendorError, VendorFailureKind, VoiceEvent } from '@devresponse/voice-contracts';
import { field, isQuotaError, text, vendorError } from './http.ts';

/** A VoiceEvent before the session stamps its `id` and `at`. */
type Unstamped = VoiceEvent extends infer E ? (E extends VoiceEvent ? Omit<E, 'id' | 'at'> : never) : never;

/** What the mapping keeps between the messages of one session. */
export interface SidebandState {
  /** Where the call or transfer leg is, for a `failed` event's `phase` (Q6). */
  phase: 'pre_ring' | 'ringing' | 'after_answer';
  /** What the caller said since the agent last spoke: a client-delegation question's text (Q7). */
  callerWords: string;
}

export function newSidebandState(): SidebandState {
  return { phase: 'pre_ring', callerWords: '' };
}

export type Mapped = { events: Unstamped[]; ignored: null } | { events: []; ignored: string };

const ignore = (reason: string): Mapped => ({ events: [], ignored: reason });
const map = (...events: Unstamped[]): Mapped => ({ events, ignored: null });

/** The final SIP response, when an error code is one: a whole number from 300 to 699. */
function sipCodeOf(code: unknown): number | null {
  const value =
    typeof code === 'number' ? code : typeof code === 'string' && /^[0-9]{3}$/.test(code) ? Number(code) : null;
  return value !== null && Number.isInteger(value) && value >= 300 && value <= 699 ? value : null;
}

const KEY_PATTERN = /^[0-9*#A-D]$/;

/** RMS of base64 PCM16LE audio, from 0 to 1; null when there is none. */
export function pcm16Rms(base64: string): number | null {
  const bytes = Buffer.from(base64, 'base64');
  const samples = Math.floor(bytes.length / 2);
  if (samples === 0) return null;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const sample = bytes.readInt16LE(i * 2) / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}

/**
 * Maps one sideband message to VoiceEvents (10.2, 10.6):
 *
 *   session.started                   started
 *   transport.ringing                 ringing (also a transfer leg's)
 *   transport.answered                answered
 *   transport.failed                  failed: `phase` from what came before it on this leg; `sipCode`
 *                                     when error.code is a SIP status, else null; `code` is error.code
 *   transport.dtmf.received           key, one per key in `digit` (or `digits`)
 *   session.input_transcript.delta    said by the caller, not final (no end-of-turn marker exists)
 *   session.output_transcript.delta   said by the agent, not final
 *   session.input_audio.append        audio-level of the caller, from the PCM16 in `audio`
 *   session.output_audio.delta        audio-level of the agent, from the PCM16 in `delta`
 *   session.delegation.created        question, for target `client` only: its text is what the caller
 *                                     said since the agent last spoke, as the event carries none (Q7)
 *   session.usage.updated             usage, `usage.seconds` rounded up
 *   session.closed                    ended, with the vendor's reason
 *
 * Every other message, and a mapped one whose documented fields are missing, is ignored with a reason.
 */
export function toVoiceEvents(message: unknown, state: SidebandState): Mapped {
  const type = text(message, 'type');
  if (type === undefined) return ignore('a message without a type');
  switch (type) {
    case 'session.started':
      return map({ type: 'started' });
    case 'transport.ringing':
      state.phase = 'ringing';
      return map({ type: 'ringing' });
    case 'transport.answered':
      state.phase = 'after_answer';
      return map({ type: 'answered' });
    case 'transport.failed': {
      const code = field(field(message, 'error'), 'code');
      const phase = state.phase;
      // A failure ends its leg: the next progress is a new leg's, such as a transfer's.
      state.phase = 'pre_ring';
      const detail = typeof code === 'string' || typeof code === 'number' ? { code: String(code) } : {};
      return map({ type: 'failed', phase, sipCode: sipCodeOf(code), ...detail });
    }
    case 'transport.dtmf.received': {
      const raw = field(message, 'digit') ?? field(message, 'digits');
      const keys = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw : '';
      const events: Unstamped[] = [];
      for (const key of keys.toUpperCase()) if (KEY_PATTERN.test(key)) events.push({ type: 'key', key });
      return events.length === 0 ? ignore(`${type} without a key in digit or digits`) : map(...events);
    }
    case 'session.input_transcript.delta':
    case 'session.output_transcript.delta': {
      const delta = text(message, 'delta');
      if (delta === undefined) return ignore(`${type} without a delta`);
      const caller = type === 'session.input_transcript.delta';
      state.callerWords = caller ? state.callerWords + delta : '';
      return map({ type: 'said', who: caller ? 'caller' : 'agent', text: delta, final: false });
    }
    case 'session.input_audio.append':
    case 'session.output_audio.delta': {
      const caller = type === 'session.input_audio.append';
      const audio = text(message, caller ? 'audio' : 'delta');
      const rms = audio === undefined ? null : pcm16Rms(audio);
      if (rms === null) return ignore(`${type} without audio`);
      return map({ type: 'audio-level', who: caller ? 'caller' : 'agent', rms });
    }
    case 'session.delegation.created': {
      const id = text(message, 'delegation', 'id');
      const target = text(message, 'delegation', 'target');
      if (target !== 'client') return ignore(`${type} for target ${target ?? '(none)'}: the engine answers it itself`);
      if (id === undefined || id === '') return ignore(`${type} without delegation.id`);
      const words = state.callerWords.trim();
      state.callerWords = '';
      return map({ type: 'question', delegationId: id, text: words });
    }
    case 'session.usage.updated': {
      const seconds = field(field(message, 'usage'), 'seconds');
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        return ignore(`${type} without usage.seconds`);
      }
      return map({ type: 'usage', billedSeconds: Math.ceil(seconds) });
    }
    case 'session.closed':
      return map({ type: 'ended', reason: text(message, 'reason') ?? 'session.closed' });
    case 'error':
      return ignore('an error for no command of this session');
    default:
      return ignore(`${type} is not a call event`);
  }
}

/**
 * The failure kind of a sideband `error` event: its code or type, as OpenAI's REST errors use them
 * (Q194); `invalid_request` when it names neither.
 */
export function sidebandFailureKind(error: unknown): VendorFailureKind {
  const code = text(error, 'code') ?? '';
  const type = text(error, 'type') ?? '';
  const names = new Set([code, type]);
  if (isQuotaError(0, { error })) return 'quota';
  if (names.has('rate_limit_exceeded') || names.has('rate_limit_error')) return 'rate_limited';
  if (names.has('invalid_api_key') || names.has('authentication_error') || names.has('permission_error')) {
    return 'auth';
  }
  if (names.has('timeout') || names.has('request_timeout')) return 'timeout';
  if (names.has('server_error') || names.has('internal_error') || names.has('service_unavailable')) {
    return 'unavailable';
  }
  if (names.has('not_found') || names.has('session_not_found')) return 'not_found';
  return 'invalid_request';
}

/** The WebSocket constructor both runtimes share: the second argument carries the headers. */
/**
 * The most recent event IDs a socket delivered, first in first out, so a long call holds a fixed number.
 * It drops repeats within one socket only: a re-attach's replay reaches the runner with the same IDs,
 * and the runner de-duplicates by `VoiceEvent.id` (Q19).
 */
export class RecentIds {
  readonly #limit: number;
  readonly #ids = new Set<string>();

  constructor(limit = 1024) {
    this.#limit = limit;
  }

  get size(): number {
    return this.#ids.size;
  }

  /** Records the ID; false when it is already among the most recent. */
  add(id: string): boolean {
    if (this.#ids.has(id)) return false;
    this.#ids.add(id);
    if (this.#ids.size > this.#limit) {
      const oldest = this.#ids.values().next().value;
      if (oldest !== undefined) this.#ids.delete(oldest);
    }
    return true;
  }
}

export type HeaderWebSocket = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

/** A command the session sent and the vendor has yet to answer. */
interface Pending {
  type: string;
  /** Whether the vendor documents an answer naming it; one with none resolves when none comes. */
  acknowledged: boolean;
  resolve(): void;
  reject(error: VendorError): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface SidebandOptions {
  engineCallId: string;
  socket: WebSocket;
  onEvent: (event: VoiceEvent) => void;
  now: () => Date;
  attachTimeoutMs: number;
  ackTimeoutMs: number;
  /** Learns why the handshake failed (the WebSocket API doesn't say), as a VendorError. */
  handshakeFailed: () => Promise<VendorError>;
  fixtures: boolean;
  clientDelegation: boolean;
}

/** A followed call (LiveSession) over one sideband socket. */
export class Sideband implements LiveSession {
  readonly engineCallId: string;
  readonly closed: Promise<{ reason: 'ended' | 'detached' | 'lost' }>;
  readonly playFixture?: (url: string) => Promise<void>;
  readonly answerQuestion?: (delegationId: string, text: string) => Promise<void>;
  readonly #socket: WebSocket;
  readonly #options: SidebandOptions;
  readonly #state = newSidebandState();
  readonly #seen = new RecentIds();
  readonly #pending = new Map<string, Pending>();
  #close: (value: { reason: 'ended' | 'detached' | 'lost' }) => void = () => {};
  #done = false;
  #ended = false;

  private constructor(options: SidebandOptions) {
    this.engineCallId = options.engineCallId;
    this.#socket = options.socket;
    this.#options = options;
    this.closed = new Promise((resolve) => {
      this.#close = resolve;
    });
    if (options.fixtures) {
      this.playFixture = (url) =>
        // OpenAI documents no such event: it is the design's (10.2), and no answer is documented (Q4).
        this.#command('session.output_audio.fixture.play', { url }, false);
    }
    if (options.clientDelegation) {
      this.answerQuestion = (delegationId, content) =>
        this.#command('session.commentary.append', { delegation_id: delegationId, content }, true);
    }
  }

  /** Opens the sideband: resolves once the socket is open, or rejects with a VendorError. */
  static open(options: SidebandOptions): Promise<Sideband> {
    const sideband = new Sideband(options);
    const socket = options.socket;
    socket.binaryType = 'arraybuffer';
    return new Promise((resolve, reject) => {
      let state: 'opening' | 'open' | 'failed' = 'opening';
      const fail = (error: Promise<VendorError> | VendorError): void => {
        if (state !== 'opening') return;
        state = 'failed';
        clearTimeout(timer);
        Promise.resolve(error).then(reject, reject);
      };
      const timer = setTimeout(() => {
        fail(vendorError('timeout', `the sideband did not open within ${options.attachTimeoutMs} ms`));
        // Without this the socket could still open later, attached to a call nobody follows.
        try {
          socket.close();
        } catch {
          // A socket that can't be closed has nothing left to close.
        }
      }, options.attachTimeoutMs);
      socket.addEventListener('open', () => {
        if (state !== 'opening') {
          socket.close();
          return;
        }
        state = 'open';
        clearTimeout(timer);
        resolve(sideband);
      });
      socket.addEventListener('error', () => fail(options.handshakeFailed()));
      socket.addEventListener('close', () => {
        if (state === 'opening') fail(options.handshakeFailed());
        else if (state === 'open') sideband.#onClose();
      });
      socket.addEventListener('message', (event) => {
        if (state === 'open') sideband.#onMessage(event.data);
      });
    });
  }

  instruct(content: string): Promise<void> {
    return this.#command('session.instructions.append', { delegation_id: null, content }, true);
  }

  async detach(): Promise<void> {
    if (this.#done) return;
    this.#finish('detached');
    try {
      this.#socket.close(1000);
    } catch {
      // Already closing.
    }
  }

  #finish(reason: 'ended' | 'detached' | 'lost'): void {
    if (this.#done) return;
    this.#done = true;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(vendorError('unavailable', `the sideband closed before ${pending.type} was answered`));
      this.#pending.delete(id);
    }
    this.#close({ reason });
  }

  #onClose(): void {
    this.#finish(this.#ended ? 'ended' : 'lost');
  }

  #onMessage(data: unknown): void {
    if (this.#done) return;
    const raw = typeof data === 'string' ? data : data instanceof ArrayBuffer ? new TextDecoder().decode(data) : null;
    if (raw === null) return;
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return;
    const eventId = text(message, 'event_id');
    if (eventId !== undefined) {
      // Repeats within this socket only; the runner de-duplicates a re-attach's replay by ID (Q19).
      if (!this.#seen.add(eventId)) return;
    }
    if (this.#answers(message)) return;
    const mapped = toVoiceEvents(message, this.#state);
    const at = this.#options.now().getTime();
    for (const [index, event] of mapped.events.entries()) {
      const id = eventId === undefined ? `gpt-live:${randomUUID()}` : index === 0 ? eventId : `${eventId}:${index}`;
      try {
        this.#options.onEvent({ ...event, id, at } as VoiceEvent);
      } catch {
        // The runner's handler owns its own errors; the session keeps delivering.
      }
      if (event.type === 'ended') this.#ended = true;
    }
    if (this.#ended) {
      this.#finish('ended');
      try {
        this.#socket.close(1000);
      } catch {
        // Already closing.
      }
    }
  }

  /** Settles the command a message answers: an acknowledgement naming it, or an error naming it. */
  #answers(message: unknown): boolean {
    const type = text(message, 'type');
    const error = field(message, 'error');
    const named =
      type === 'error'
        ? (text(error, 'event_id') ?? text(message, 'client_event_id'))
        : text(message, 'client_event_id');
    if (named === undefined) return false;
    const pending = this.#pending.get(named);
    if (pending === undefined) return type === 'error';
    this.#pending.delete(named);
    clearTimeout(pending.timer);
    if (type === 'error') {
      const label = text(error, 'code') ?? text(error, 'type') ?? 'error';
      pending.reject(vendorError(sidebandFailureKind(error), `${pending.type} was refused (${label})`));
    } else pending.resolve();
    return true;
  }

  #command(type: string, fields: Record<string, unknown>, acknowledged: boolean): Promise<void> {
    if (this.#done || this.#socket.readyState !== 1) {
      return Promise.reject(vendorError('unavailable', `the sideband is closed: ${type} was not sent`));
    }
    const eventId = `dr_${randomUUID()}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(eventId);
        if (acknowledged) {
          reject(vendorError('timeout', `${type} was not answered within ${this.#options.ackTimeoutMs} ms`));
        } else resolve();
      }, this.#options.ackTimeoutMs);
      this.#pending.set(eventId, { type, acknowledged, resolve, reject, timer });
      try {
        this.#socket.send(JSON.stringify({ type, event_id: eventId, ...fields }));
      } catch (cause) {
        clearTimeout(timer);
        this.#pending.delete(eventId);
        reject(vendorError('unavailable', `${type} could not be sent`, { cause }));
      }
    });
  }
}
