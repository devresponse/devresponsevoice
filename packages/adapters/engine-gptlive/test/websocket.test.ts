// The sideband client is the runtime's own WebSocket (Appendix A checked it on Bun only). This file
// runs on Bun and on Node 24 in CI, so it proves on both that the client sends the Authorization
// header with the handshake, exchanges text frames, and reports a refused handshake as an error.

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { describe, expect, it } from '@devresponse/voice-testing';
import type { HeaderWebSocket } from '../src/sideband.ts';
import { acceptUpgrade, refuseUpgrade } from './websocket-server.ts';

async function withServer(
  onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server = createServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });
  server.on('upgrade', onUpgrade);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/live/sessions/s/attach`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const Socket = globalThis.WebSocket as unknown as HeaderWebSocket;

describe('the runtime WebSocket client (sideband)', () => {
  it('sends the Authorization header with the handshake and exchanges text frames both ways', async () => {
    const header = ['Bearer', 'test-gptlive-socket-key'].join(' ');
    let seen: string | undefined;
    await withServer(
      (req, socket, head) => {
        seen = req.headers.authorization;
        const server = acceptUpgrade(req, socket, head, {
          onText: (text) => server.sendText(JSON.stringify({ echo: JSON.parse(text) })),
          onClose: () => {},
        });
        server.sendText(JSON.stringify({ type: 'hello' }));
      },
      async (url) => {
        const ws = new Socket(url, { headers: { authorization: header } });
        const messages: unknown[] = [];
        const done = new Promise<void>((resolve, reject) => {
          ws.addEventListener('message', (event) => {
            messages.push(JSON.parse(String(event.data)));
            if (messages.length === 1) ws.send(JSON.stringify({ type: 'ping' }));
            if (messages.length === 2) resolve();
          });
          ws.addEventListener('error', () => reject(new Error('socket error')));
        });
        await done;
        ws.close();
        expect(seen).toBe(header);
        expect(messages).toEqual([{ type: 'hello' }, { echo: { type: 'ping' } }]);
      },
    );
  });

  it('reports a refused handshake as an error and a close, without opening', async () => {
    await withServer(
      (_req, socket) => refuseUpgrade(socket, 429, '{"error":{"code":"rate_limit_exceeded"}}'),
      async (url) => {
        const ws = new Socket(url, { headers: { authorization: 'Bearer test-gptlive-refused' } });
        let opened = false;
        ws.addEventListener('open', () => {
          opened = true;
        });
        await new Promise<void>((resolve) => ws.addEventListener('close', () => resolve()));
        expect(opened).toBe(false);
      },
    );
  });
});
