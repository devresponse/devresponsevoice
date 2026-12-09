// The server side of a WebSocket (RFC 6455) over a node:http upgrade, for the vendor fake's sideband.
// Small on purpose: text frames, close, ping and pong, no extensions. It runs on Bun and Node 24
// alike, so the adapter's real WebSocket client is exercised on both runtimes.

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface ServerSocket {
  sendText(text: string): void;
  /** A clean close: a close frame with the code, then the TCP connection ends. */
  close(code?: number): void;
  /** Drops the TCP connection without a close frame, as a lost network does. */
  destroy(): void;
  readonly open: boolean;
}

export interface ServerSocketHandlers {
  onText(text: string): void;
  onClose(): void;
}

/** Answers an upgrade with an HTTP error instead of switching protocols. */
export function refuseUpgrade(
  socket: Duplex,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  const lines = [
    `HTTP/1.1 ${status} Refused`,
    'connection: close',
    'content-type: application/json',
    `content-length: ${Buffer.byteLength(body)}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`);
}

/** Completes the handshake and returns the open socket. */
export function acceptUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handlers: ServerSocketHandlers,
): ServerSocket {
  const key = req.headers['sec-websocket-key'];
  const accept = createHash('sha1')
    .update(`${String(key)}${GUID}`)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n' +
      `sec-websocket-accept: ${accept}\r\n\r\n`,
  );
  let open = true;
  let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  const finish = (): void => {
    if (!open) return;
    open = false;
    handlers.onClose();
  };
  const write = (opcode: number, payload: Buffer): void => {
    if (!open) return;
    const length = payload.length;
    let header: Buffer;
    if (length < 126) header = Buffer.from([0x80 | opcode, length]);
    else if (length < 65_536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  };
  const server: ServerSocket = {
    sendText: (text) => write(0x1, Buffer.from(text, 'utf8')),
    close: (code = 1000) => {
      if (!open) return;
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      write(0x8, payload);
      finish();
      socket.end();
    },
    destroy: () => {
      finish();
      socket.destroy();
    },
    get open() {
      return open;
    },
  };
  const read = (): void => {
    for (;;) {
      if (buffer.length < 2) return;
      const first = buffer[0] ?? 0;
      const second = buffer[1] ?? 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskAt = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (masked)
        for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (buffer[maskAt + (i % 4)] ?? 0);
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x1) handlers.onText(payload.toString('utf8'));
      else if (opcode === 0x8) {
        // The client closes: answer with a close frame, then end the connection.
        write(0x8, payload.subarray(0, 2));
        finish();
        socket.end();
        return;
      } else if (opcode === 0x9) write(0xa, payload);
    }
  };
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    read();
  });
  socket.on('close', finish);
  socket.on('error', finish);
  if (buffer.length > 0) read();
  return server;
}
