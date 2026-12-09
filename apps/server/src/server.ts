// Serves one role over node:http, which Bun and Node 24 both provide (design 5: no Bun.* APIs), with
// Hono's Node adapter turning each request into a web-standard Request. The edge serves the API
// (app.ts), the parser its private endpoints and /healthz, the runner /healthz only (main.ts).

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EVENT_DELIVERY } from '@devresponse/voice-contracts';
import { getRequestListener } from '@hono/node-server';
import { buildHealthOnlyApp } from './app.ts';
import type { Role } from './role.ts';

export interface StartOptions {
  role: Role;
  port: number;
  host?: string;
  /** What to serve; defaults to the role's /healthz-only app. The edge passes the API app. */
  fetch?: (request: Request) => Response | Promise<Response>;
}

export interface RunningServer {
  role: Role;
  port: number;
  close(): Promise<void>;
}

/**
 * Idle connections stay open this long, above the events stream's 15 s heartbeat (10.9 "Liveness":
 * "The server's idle timeout is set above that, because Bun's default is 10 s").
 */
export const IDLE_TIMEOUT_MS = EVENT_DELIVERY.STREAM_HEARTBEAT_MS * 2;

export function startServer(options: StartOptions): Promise<RunningServer> {
  const fetch = options.fetch ?? buildHealthOnlyApp(options.role).fetch;
  const server = createServer(getRequestListener(fetch));
  server.keepAliveTimeout = IDLE_TIMEOUT_MS;
  server.timeout = 0;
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
