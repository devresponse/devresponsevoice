// A local stand-in for OpenAI's Live API, for the checks' tests: the REST paths the checks call and a
// sideband WebSocket, on node:http so it runs on Bun and Node 24. It follows the documented shapes
// only as far as the checks read them; it is not a model of the vendor.

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

type Json = Record<string, unknown>;

export interface FakeSocket {
  open: boolean;
  send(event: Json): void;
  close(): void;
}

export interface FakeSession {
  id: string;
  /** The body of the create request. */
  created: Json;
  sockets: FakeSocket[];
  /** How many sidebands have attached so far. */
  attaches: number;
  /** Every client event received, oldest first. */
  received: Json[];
  hangups: number;
  closed: boolean;
  /** Sends to every attached sideband and keeps the event for the replay on attach. */
  emit(event: Json): void;
  /** Emits session.closed once and closes the sockets. */
  end(reason: string): void;
}

export interface FakeAnswer {
  status: number;
  json?: unknown;
  bytes?: Uint8Array;
}

export interface FakeLiveOptions {
  /** The answer to POST /live/sessions; default 201 with a new session. */
  create?: (body: Json) => FakeAnswer | undefined;
  /** Runs after a session is created: schedule its events here. */
  onCreate?: (session: FakeSession) => void;
  onAttach?: (session: FakeSession, socket: FakeSocket) => void;
  /** Runs for each client event after the built-in answers. */
  onClientEvent?: (session: FakeSession, event: Json, socket: FakeSocket) => void;
  /** The answer to GET …/content; default 404. */
  content?: (session: FakeSession) => FakeAnswer;
  /** The answer to any other GET; default 404. */
  get?: (path: string) => FakeAnswer | undefined;
  /** Whether a new attachment closes the ones before it. */
  singleAttachment?: boolean;
  usageSeconds?: number;
}

export interface FakeLive {
  restBase: string;
  wsBase: string;
  sessions: FakeSession[];
  /** Every HTTP request received, as `METHOD path`. */
  requests: string[];
  close(): Promise<void>;
}

const NOT_FOUND: FakeAnswer = { status: 404, json: { error: { code: 'not_found', message: 'Not found (fake)' } } };
/** Events the vendor documents without an event_id. */
const NO_ID = /^session\.(input_audio\.append|output_audio\.delta)$/;

function frame(opcode: number, payload: Buffer): Buffer {
  const head =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : payload.length < 65_536
        ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), bigLength(payload.length)]);
  return Buffer.concat([head, payload]);
}

function bigLength(length: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(length));
  return out;
}

/** Splits the client's masked frames out of `buffer`; returns what is left over. */
function readFrames(buffer: Buffer, onFrame: (opcode: number, payload: Buffer) => void): Buffer {
  let rest = buffer;
  for (;;) {
    if (rest.length < 2) return rest;
    const opcode = (rest[0] as number) & 0x0f;
    const masked = ((rest[1] as number) & 0x80) !== 0;
    let length = (rest[1] as number) & 0x7f;
    let at = 2;
    if (length === 126) {
      if (rest.length < 4) return rest;
      length = rest.readUInt16BE(2);
      at = 4;
    } else if (length === 127) {
      if (rest.length < 10) return rest;
      length = Number(rest.readBigUInt64BE(2));
      at = 10;
    }
    const need = at + (masked ? 4 : 0) + length;
    if (rest.length < need) return rest;
    const payload = Buffer.from(rest.subarray(need - length, need));
    if (masked) {
      const key = rest.subarray(at, at + 4);
      for (let i = 0; i < payload.length; i += 1) payload[i] = (payload[i] as number) ^ (key[i % 4] as number);
    }
    onFrame(opcode, payload);
    rest = rest.subarray(need);
  }
}

async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? {} : (JSON.parse(text) as Json);
}

function answer(res: ServerResponse, reply: FakeAnswer): void {
  if (reply.bytes !== undefined) {
    res.writeHead(reply.status, { 'content-type': 'audio/wav' });
    res.end(Buffer.from(reply.bytes));
    return;
  }
  res.writeHead(reply.status, { 'content-type': 'application/json' });
  res.end(reply.json === undefined ? '' : JSON.stringify(reply.json));
}

/** A minimal WAV: a header saying `channels`, and a few silent samples. */
export function fakeWav(channels: number): Uint8Array {
  const data = Buffer.alloc(16);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(8000 * channels * 2, 28);
  head.writeUInt16LE(channels * 2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return new Uint8Array(Buffer.concat([head, data]));
}

export function startFakeLive(options: FakeLiveOptions = {}): Promise<FakeLive> {
  const sessions: FakeSession[] = [];
  const requests: string[] = [];
  const streams = new Set<Duplex>();
  // The replay on attach: the fake's calls are shorter than 3 s, so that is everything so far.
  const histories = new Map<FakeSession, Json[]>();
  let eventCount = 0;

  const newSession = (created: Json): FakeSession => {
    const history: Json[] = [];
    const session: FakeSession = {
      id: `live_fake${String(sessions.length + 1).padStart(6, '0')}`,
      created,
      sockets: [],
      attaches: 0,
      received: [],
      hangups: 0,
      closed: false,
      emit(event) {
        const full = NO_ID.test(String(event.type)) ? event : { event_id: `fake-event-${++eventCount}`, ...event };
        history.push(full);
        for (const socket of session.sockets) socket.send(full);
      },
      end(reason) {
        if (session.closed) return;
        session.closed = true;
        session.emit({ type: 'session.closed', reason, usage: { seconds: options.usageSeconds ?? 7 } });
        for (const socket of [...session.sockets]) socket.close();
      },
    };
    histories.set(session, history);
    sessions.push(session);
    return session;
  };

  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      const method = req.method ?? 'GET';
      requests.push(`${method} ${path}`);
      const body = method === 'POST' ? await readJson(req) : {};
      const match = /^\/live\/sessions\/([^/]+)\/(hangup|content)$/.exec(path);
      const session = match === null ? undefined : sessions.find((s) => s.id === match[1]);
      if (method === 'POST' && path === '/live/sessions') {
        const refused = options.create?.(body);
        if (refused !== undefined) return answer(res, refused);
        const made = newSession(body);
        answer(res, { status: 201, json: { session: { id: made.id }, transport: { type: 'sip' } } });
        options.onCreate?.(made);
        return;
      }
      if (method === 'POST' && match?.[2] === 'hangup' && session !== undefined) {
        session.hangups += 1;
        session.end('close_requested');
        return answer(res, { status: 200 });
      }
      if (method === 'GET' && match?.[2] === 'content' && session !== undefined)
        return answer(res, options.content?.(session) ?? NOT_FOUND);
      if (method === 'GET') return answer(res, options.get?.(path) ?? NOT_FOUND);
      answer(res, NOT_FOUND);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  server.on('upgrade', (req: IncomingMessage, stream: Duplex) => {
    streams.add(stream);
    stream.on('close', () => streams.delete(stream));
    stream.on('error', () => {});
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    requests.push(`UPGRADE ${path}`);
    const match = /^\/live\/sessions\/([^/]+)\/attach$/.exec(path);
    const session = match === null ? undefined : sessions.find((s) => s.id === match[1]);
    const key = req.headers['sec-websocket-key'];
    if (session === undefined || session.closed || typeof key !== 'string' || !req.headers.authorization) {
      stream.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    stream.write(
      `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`,
    );
    const socket: FakeSocket = {
      open: true,
      send(event) {
        if (socket.open) stream.write(frame(1, Buffer.from(JSON.stringify(event))));
      },
      close() {
        if (!socket.open) return;
        socket.open = false;
        session.sockets = session.sockets.filter((s) => s !== socket);
        stream.end(frame(8, Buffer.from([0x03, 0xe8])));
      },
    };
    if (options.singleAttachment === true) for (const other of [...session.sockets]) other.close();
    session.sockets.push(socket);
    session.attaches += 1;
    for (const past of histories.get(session) ?? []) socket.send(past);
    options.onAttach?.(session, socket);

    const onEvent = (event: Json): void => {
      session.received.push(event);
      const id = typeof event.event_id === 'string' ? event.event_id : null;
      switch (event.type) {
        case 'session.close':
          session.end('close_requested');
          break;
        case 'session.instructions.append':
          session.emit({ type: 'session.instructions.appended', client_event_id: id });
          break;
        case 'session.commentary.append':
          session.emit({ type: 'session.commentary.appended', client_event_id: id });
          break;
        default:
          socket.send({
            type: 'error',
            event_id: `fake-error-${++eventCount}`,
            error: {
              type: 'invalid_request_error',
              code: 'unknown_event_type',
              message: `Unknown event type ${String(event.type)} (fake)`,
              client_event_id: id,
            },
          });
      }
      options.onClientEvent?.(session, event, socket);
    };
    let pending: Buffer = Buffer.alloc(0);
    stream.on('data', (chunk: Buffer) => {
      pending = readFrames(Buffer.concat([pending, chunk]), (opcode, payload) => {
        if (opcode === 8) socket.close();
        else if (opcode === 9) stream.write(frame(10, payload));
        else if (opcode === 1) onEvent(JSON.parse(payload.toString('utf8')) as Json);
      });
    });
    stream.on('close', () => {
      socket.open = false;
      session.sockets = session.sockets.filter((s) => s !== socket);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        restBase: `http://127.0.0.1:${port}`,
        wsBase: `ws://127.0.0.1:${port}`,
        sessions,
        requests,
        close: () =>
          new Promise<void>((done) => {
            for (const stream of streams) stream.destroy();
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
