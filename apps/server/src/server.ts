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
  /** Default: CLOSE_DEADLINE_MS. */
  closeDeadlineMs?: number;
}

export interface RunningServer {
  role: Role;
  port: number;
  /** Has clients move to another copy, lets the requests that run finish within the deadline, then resolves. */
  close(): Promise<void>;
}

/**
 * Idle connections stay open this long, above the events stream's 15 s heartbeat (10.9 "Liveness":
 * "The server's idle timeout is set above that, because Bun's default is 10 s").
 */
export const IDLE_TIMEOUT_MS = EVENT_DELIVERY.STREAM_HEARTBEAT_MS * 2;

/** How long requests may still run once the server closes, before they are cut off. */
export const CLOSE_DEADLINE_MS = 20_000;
/**
 * How long a closing server still answers, each time with `Connection: close`, before it takes no new
 * connection. A client that keeps connections open then drops them itself; closed under it, its next
 * request would be lost.
 */
export const GOODBYE_MS = 1_000;
/** How often a closing server looks for connections whose last request ended: Bun closes them only when asked. */
const CLOSE_IDLE_EVERY_MS = 100;

export function startServer(options: StartOptions): Promise<RunningServer> {
  const fetch = options.fetch ?? buildHealthOnlyApp(options.role).fetch;
  const answer = getRequestListener(fetch);
  let closing = false;
  const server = createServer((request, response) => {
    // Asked when the answer starts: a request from before the server closed may be answered after.
    const writeHead = response.writeHead;
    response.writeHead = ((...head: Parameters<typeof writeHead>) => {
      if (closing) response.setHeader('connection', 'close');
      return writeHead.apply(response, head);
    }) as typeof writeHead;
    return answer(request, response);
  });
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
            closing = true;
            const deadline = setTimeout(
              () => server.closeAllConnections(),
              options.closeDeadlineMs ?? CLOSE_DEADLINE_MS,
            );
            setTimeout(() => {
              const idle = setInterval(() => server.closeIdleConnections(), CLOSE_IDLE_EVERY_MS);
              server.close((error) => {
                clearInterval(idle);
                clearTimeout(deadline);
                if (error) fail(error);
                else done();
              });
              server.closeIdleConnections();
            }, GOODBYE_MS);
          }),
      });
    });
  });
}
