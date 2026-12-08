// OpenAI's Live API as its documentation described it on 2026-12-08 (guides "voice-sip",
// "voice-server-controls", "live-conversations", "live-delegation"; reference "live/sessions").
// Plain fetch and WebSocket, so the same code runs on Bun and Node 24 (design 19, row 18). Every
// request, answer and sideband message goes to the recording.

import type { FixtureWriter } from './fixture.ts';
import { type Fetch, str, type VendorResponse, vendorFetch } from './http.ts';

export const OPENAI_REST = 'https://api.openai.com/v1';
export const OPENAI_WS = 'wss://api.openai.com/v1';
export const LIVE_MODEL = 'gpt-live-1.1';
/** How long a sideband may take to open unless the caller says otherwise. */
export const ATTACH_TIMEOUT_MS = 10_000;

export function openaiSipUri(projectId: string): string {
  return `sip:${projectId}@sip.api.openai.com;transport=tls`;
}

/** The developer message that makes the model speak first (live-conversations guide). */
export function speakFirst(text: string): unknown[] {
  return [
    { role: 'developer', content: [{ type: 'input_text', text: `Start the conversation now: say exactly "${text}"` }] },
  ];
}

export interface SipTrunk {
  /** `sips:host:5061` */
  providerUrl: string;
  username: string;
  password: string;
  callerNumber: string;
}

export interface LiveEvent {
  type: string;
  /** Milliseconds since the run began, when it arrived. */
  ms: number;
  raw: Record<string, unknown>;
}

/** The WebSocket constructor both runtimes share: the second argument carries the headers. */
type HeaderSocket = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

export interface LiveApiOptions {
  restBase?: string;
  wsBase?: string;
  fetch?: Fetch;
}

export class LiveApi {
  readonly #writer: FixtureWriter;
  readonly #key: string;
  readonly #rest: string;
  readonly #ws: string;
  readonly #fetch: Fetch;

  constructor(writer: FixtureWriter, apiKey: string, options: LiveApiOptions = {}) {
    this.#writer = writer;
    this.#key = apiKey;
    this.#rest = options.restBase ?? OPENAI_REST;
    this.#ws = options.wsBase ?? OPENAI_WS;
    this.#fetch = options.fetch ?? fetch;
  }

  request(
    method: string,
    path: string,
    body?: unknown,
    binary = false,
  ): Promise<VendorResponse & { bytes: Uint8Array | null }> {
    return vendorFetch(
      this.#writer,
      {
        vendor: 'openai',
        method,
        url: `${this.#rest}${path}`,
        authorization: `Bearer ${this.#key}`,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        binary,
        // Creating a call waits for the session to initialize.
        timeoutMs: 60_000,
      },
      this.#fetch,
    );
  }

  /** Out-A: places a call through the trunk. Never retried: each request is a new call. */
  async placeSipCall(
    session: Record<string, unknown>,
    destination: string,
    trunk: SipTrunk,
  ): Promise<{ sessionId: string | null; response: VendorResponse }> {
    const response = await this.request('POST', '/live/sessions', {
      session,
      transport: {
        type: 'sip',
        destination,
        trunk: {
          provider_url: trunk.providerUrl,
          auth: { type: 'digest', username: trunk.username, password: trunk.password },
          caller_number: trunk.callerNumber,
        },
      },
    });
    return { sessionId: str(response.json, 'session', 'id') ?? null, response };
  }

  accept(sessionId: string, session: Record<string, unknown>): Promise<VendorResponse> {
    return this.request('POST', `/live/sessions/${encodeURIComponent(sessionId)}/accept`, {
      session: { type: 'live', ...session },
    });
  }
  reject(sessionId: string, statusCode: number): Promise<VendorResponse> {
    return this.request('POST', `/live/sessions/${encodeURIComponent(sessionId)}/reject`, { status_code: statusCode });
  }
  hangup(sessionId: string): Promise<VendorResponse> {
    return this.request('POST', `/live/sessions/${encodeURIComponent(sessionId)}/hangup`);
  }
  refer(sessionId: string, targetUri: string): Promise<VendorResponse> {
    return this.request('POST', `/live/sessions/${encodeURIComponent(sessionId)}/refer`, { target_uri: targetUri });
  }
  /** The stored recording (a stereo WAV); only its size is written to the recording. */
  content(sessionId: string): Promise<VendorResponse & { bytes: Uint8Array | null }> {
    return this.request('GET', `/live/sessions/${encodeURIComponent(sessionId)}/content`, undefined, true);
  }

  /**
   * Attaches a sideband. `channel` names this attachment in the recording, such as `runner-a`. A
   * socket that has not opened after `timeoutMs` is closed, and the promise rejects.
   */
  attach(sessionId: string, channel = 'main', timeoutMs = ATTACH_TIMEOUT_MS): Promise<Sideband> {
    const Socket = WebSocket as unknown as HeaderSocket;
    const socket = new Socket(`${this.#ws}/live/sessions/${encodeURIComponent(sessionId)}/attach`, {
      headers: { authorization: `Bearer ${this.#key}` },
    });
    return Sideband.open(socket, this.#writer, sessionId, channel, timeoutMs);
  }
}

interface Waiter {
  match: (event: LiveEvent) => boolean;
  resolve: (event: LiveEvent) => void;
}

export class Sideband {
  readonly events: LiveEvent[] = [];
  /** How many replayed events were dropped as repeats (the 3 seconds replayed on attach). */
  duplicates = 0;
  readonly closed: Promise<{ code: number; reason: string }>;
  readonly #socket: WebSocket;
  readonly #writer: FixtureWriter;
  readonly #session: string;
  readonly #channel: string;
  readonly #seen = new Set<string>();
  readonly #waiters = new Set<Waiter>();
  #sent = 0;

  private constructor(socket: WebSocket, writer: FixtureWriter, session: string, channel: string) {
    this.#socket = socket;
    this.#writer = writer;
    this.#session = session;
    this.#channel = channel;
    this.closed = new Promise((resolve) => {
      socket.addEventListener('close', (event) => {
        writer.write({
          kind: 'channel',
          vendor: 'openai',
          session,
          channel,
          event: 'close',
          detail: `${event.code} ${event.reason}`.trim(),
        });
        resolve({ code: event.code, reason: event.reason });
      });
    });
    socket.addEventListener('message', (event) => this.#onMessage(event.data));
  }

  static open(
    socket: WebSocket,
    writer: FixtureWriter,
    session: string,
    channel: string,
    timeoutMs = ATTACH_TIMEOUT_MS,
  ): Promise<Sideband> {
    const sideband = new Sideband(socket, writer, session, channel);
    return new Promise((resolve, reject) => {
      let state: 'opening' | 'open' | 'gave-up' = 'opening';
      const fail = (detail: string): void => {
        writer.write({ kind: 'channel', vendor: 'openai', session, channel, event: 'error', detail });
        reject(new Error(`Sideband ${channel}: ${detail}`));
      };
      const timer = setTimeout(() => {
        state = 'gave-up';
        fail(`the sideband did not open within ${timeoutMs} ms; its socket was closed`);
        // Without this the socket could still open later, attached to a call nobody is watching.
        try {
          socket.close();
        } catch {
          // A socket that cannot be closed has nothing left to close.
        }
      }, timeoutMs);
      socket.addEventListener('open', () => {
        if (state !== 'opening') return;
        state = 'open';
        clearTimeout(timer);
        writer.write({ kind: 'channel', vendor: 'openai', session, channel, event: 'open' });
        resolve(sideband);
      });
      socket.addEventListener('error', (event) => {
        // Closing a socket that never opened is itself reported as an error: the timeout already said so.
        if (state === 'gave-up') return;
        clearTimeout(timer);
        fail((event as { message?: string }).message ?? 'the sideband could not be opened or failed');
      });
    });
  }

  /** Whether a message can be sent now. */
  get open(): boolean {
    return this.#socket.readyState === WebSocket.OPEN;
  }

  #onMessage(data: unknown): void {
    let raw: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(
        typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString('utf8'),
      );
      // Every documented message is a JSON object. A list or a bare value is noted, not kept as an event.
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.#writer.note(`sideband ${this.#channel}: a message that is not a JSON object arrived`);
        return;
      }
      raw = parsed as Record<string, unknown>;
    } catch {
      this.#writer.note(`sideband ${this.#channel}: a message that is not JSON arrived`);
      return;
    }
    this.#writer.write({
      kind: 'sideband',
      vendor: 'openai',
      session: this.#session,
      channel: this.#channel,
      direction: 'in',
      message: raw,
    });
    const id = typeof raw.event_id === 'string' ? raw.event_id : null;
    if (id !== null) {
      if (this.#seen.has(id)) {
        this.duplicates += 1;
        return;
      }
      this.#seen.add(id);
    }
    const event: LiveEvent = { type: typeof raw.type === 'string' ? raw.type : '', ms: this.#writer.elapsed(), raw };
    this.events.push(event);
    for (const waiter of [...this.#waiters]) {
      if (waiter.match(event)) {
        this.#waiters.delete(waiter);
        waiter.resolve(event);
      }
    }
  }

  /**
   * Sends a client event, with an `event_id` of its own unless one is given, and returns that ID.
   * Throws when the socket is not open, so that nothing is recorded as sent that never left.
   */
  send(message: Record<string, unknown>): string {
    if (!this.open) throw new Error(`Sideband ${this.#channel} is not open: ${String(message.type)} was not sent`);
    const eventId = typeof message.event_id === 'string' ? message.event_id : `p0_${this.#channel}_${++this.#sent}`;
    const full = { ...message, event_id: eventId };
    this.#writer.write({
      kind: 'sideband',
      vendor: 'openai',
      session: this.#session,
      channel: this.#channel,
      direction: 'out',
      message: full,
    });
    this.#socket.send(JSON.stringify(full));
    return eventId;
  }

  first(type: string): LiveEvent | undefined {
    return this.events.find((event) => event.type === type);
  }
  all(type: string): LiveEvent[] {
    return this.events.filter((event) => event.type === type);
  }

  /** An event already received that matches, or the next one. Null after `timeoutMs`. */
  waitFor(match: (event: LiveEvent) => boolean, timeoutMs: number, sinceMs = 0): Promise<LiveEvent | null> {
    const already = this.events.find((event) => event.ms >= sinceMs && match(event));
    if (already !== undefined) return Promise.resolve(already);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        match,
        resolve: (event) => {
          clearTimeout(timer);
          resolve(event);
        },
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        resolve(null);
      }, timeoutMs);
      this.#waiters.add(waiter);
    });
  }
  waitForType(types: readonly string[], timeoutMs: number, sinceMs = 0): Promise<LiveEvent | null> {
    return this.waitFor((event) => types.includes(event.type), timeoutMs, sinceMs);
  }

  /** Asks the session to close and waits for `session.closed`, which carries the final usage. */
  async closeSession(timeoutMs = 15_000): Promise<LiveEvent | null> {
    if (this.open) this.send({ type: 'session.close' });
    return this.waitForType(['session.closed'], timeoutMs);
  }

  /** Drops this attachment only; the call carries on. */
  detach(): void {
    this.#socket.close();
  }
}
