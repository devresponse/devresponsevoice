// The empty service F1 needs (design 20.5, F1: it builds and starts in every role on both
// runtimes). It answers /healthz and nothing else. F4 replaces it with the Hono app factory and
// the discovery of routes, jobs and migrations.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { currentRuntime, type Role } from './role.ts';

export interface StartOptions {
  role: Role;
  port: number;
  host?: string;
}

export interface RunningServer {
  role: Role;
  port: number;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json'): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function handler(role: Role) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      send(res, 200, { status: 'ok', role, runtime: currentRuntime() });
      return;
    }
    send(res, 404, { type: 'about:blank', title: 'Not Found', status: 404 }, 'application/problem+json');
  };
}

export function startServer(options: StartOptions): Promise<RunningServer> {
  const server = createServer(handler(options.role));
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host ?? '0.0.0.0', () => {
      const { port } = server.address() as AddressInfo;
      resolvePromise({
        role: options.role,
        port,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
            server.closeAllConnections();
          }),
      });
    });
  });
}
