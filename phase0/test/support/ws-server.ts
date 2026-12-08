// A minimal WebSocket server for the core's tests, on node:http so it runs on Bun and Node 24: the
// handshake, text frames both ways, and close. It is not a general server (no fragments, no ping).

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

export interface WsConnection {
  /** The path and query of the upgrade request. */
  url: string;
  /** The upgrade request's headers, names in lower case. */
  headers: Record<string, string>;
  /** Every text frame the client sent, oldest first. */
  received: string[];
  open: boolean;
  send(text: string): void;
  sendJson(value: unknown): void;
  close(code?: number, reason?: string): void;
  /** Resolves with the next text frame from the client; rejects after `timeoutMs`. */
  nextMessage(timeoutMs?: number): Promise<string>;
}

export interface WsServer {
  port: number;
  /** `ws://127.0.0.1:{port}` */
  wsBase: string;
  connections: WsConnection[];
  /** With `neverAnswer`: one entry per upgrade request left unanswered; `closed` once the client gave up. */
  stalled: Array<{ closed: boolean }>;
  /** Resolves with connection number `index` once it has attached. */
  connection(index?: number, timeoutMs?: number): Promise<WsConnection>;
  close(): Promise<void>;
}

export interface WsServerOptions {
  onConnection?: (connection: WsConnection) => void;
  /** Refuse the upgrade with this HTTP status instead of accepting it. */
  refuseWith?: number;
  /** Take the upgrade request and never answer it: a socket that neither opens nor fails. */
  neverAnswer?: boolean;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode: number, payload: Buffer): Buffer {
  let head: Buffer;
  if (payload.length < 126) head = Buffer.from([0x80 | opcode, payload.length]);
  else if (payload.length < 65_536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(payload.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([head, payload]);
}

/** Calls `onFrame` for each whole client frame in `buffer` and returns the bytes left over. */
function takeFrames(buffer: Buffer, onFrame: (opcode: number, payload: Buffer) => void): Buffer {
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
    const start = at + (masked ? 4 : 0);
    if (rest.length < start + length) return rest;
    const payload = Buffer.from(rest.subarray(start, start + length));
    if (masked) {
      for (let i = 0; i < payload.length; i += 1) payload[i] = (payload[i] as number) ^ (rest[at + (i % 4)] as number);
    }
    onFrame(opcode, payload);
    rest = rest.subarray(start + length);
  }
}

export function startWsServer(options: WsServerOptions = {}): Promise<WsServer> {
  const connections: WsConnection[] = [];
  const streams = new Set<Duplex>();
  const arrivals = new Set<() => void>();
  const stalled: Array<{ closed: boolean }> = [];
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req: IncomingMessage, stream: Duplex) => {
    if (options.refuseWith !== undefined) {
      stream.end(`HTTP/1.1 ${options.refuseWith} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    if (options.neverAnswer === true) {
      const entry = { closed: false };
      stalled.push(entry);
      streams.add(stream);
      stream.on('error', () => {});
      stream.on('close', () => {
        entry.closed = true;
        streams.delete(stream);
      });
      // The client's side of the connection ending is how the server learns that it gave up.
      stream.on('end', () => stream.destroy());
      stream.resume();
      return;
    }
    const key = req.headers['sec-websocket-key'] ?? '';
    const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64');
    stream.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    streams.add(stream);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
    }
    const waiting: Array<(text: string) => void> = [];
    let unread = 0;
    const connection: WsConnection = {
      url: req.url ?? '',
      headers,
      received: [],
      open: true,
      send(text) {
        if (connection.open) stream.write(frame(1, Buffer.from(text, 'utf8')));
      },
      sendJson(value) {
        connection.send(JSON.stringify(value));
      },
      close(code = 1000, reason = '') {
        if (!connection.open) return;
        connection.open = false;
        const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
        payload.writeUInt16BE(code, 0);
        payload.write(reason, 2, 'utf8');
        stream.end(frame(8, payload));
      },
      nextMessage(timeoutMs = 1000) {
        if (unread < connection.received.length) {
          const text = connection.received[unread] as string;
          unread += 1;
          return Promise.resolve(text);
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('the client sent nothing in time')), timeoutMs);
          waiting.push((text) => {
            clearTimeout(timer);
            unread += 1;
            resolve(text);
          });
        });
      },
    };
    let pending: Buffer = Buffer.alloc(0);
    stream.on('data', (chunk: Buffer) => {
      pending = takeFrames(Buffer.concat([pending, chunk]), (opcode, payload) => {
        if (opcode === 1) {
          connection.received.push(payload.toString('utf8'));
          waiting.shift()?.(payload.toString('utf8'));
        } else if (opcode === 8 && connection.open) {
          // The client closed: echo its close frame, as the protocol asks.
          connection.open = false;
          stream.end(frame(8, payload.subarray(0, 2)));
        }
      });
    });
    const gone = () => {
      connection.open = false;
      streams.delete(stream);
    };
    stream.on('close', gone);
    stream.on('error', gone);
    connections.push(connection);
    options.onConnection?.(connection);
    for (const arrived of [...arrivals]) arrived();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        wsBase: `ws://127.0.0.1:${port}`,
        connections,
        stalled,
        connection(index = 0, timeoutMs = 1000) {
          return new Promise((found, missing) => {
            const check = () => {
              const connection = connections[index];
              if (connection === undefined) return;
              arrivals.delete(check);
              clearTimeout(timer);
              found(connection);
            };
            const timer = setTimeout(() => {
              arrivals.delete(check);
              missing(new Error(`connection ${index} never attached`));
            }, timeoutMs);
            arrivals.add(check);
            check();
          });
        },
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
