// The parser role's app on a real HTTP server in the test process, and a `local` client talking to it
// over loopback (W1-PARSE brief, "Tests on both runtimes"). The driver makes the parser fail or lose
// files the ways the contract suites name: its own timer and watchdog kill a real child (a test child
// that hangs or eats memory, through `childOverride`), the server drops the connection once it has
// the file (the container dying with it), and the fetch the client uses fails before it reaches the
// parser.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VendorFailureKind } from '@devresponse/voice-contracts';
import { getRequestListener } from '@hono/node-server';
import { createParserApp, type ParserApp, type ParserAppOptions } from '../src/app.ts';
import type { ChildOverride } from '../src/children.ts';
import type { Fetch } from '../src/client.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const HANG_CHILD = join(HERE, 'children', 'hang.ts');
export const HOG_CHILD = join(HERE, 'children', 'hog.ts');
export const ENV_CHILD = join(HERE, 'children', 'env.ts');

export type Kill = 'timer' | 'watchdog' | 'container';

/** A test child the parser's timer kills within this. */
export const TEST_TIMEOUT_MS = 500;
/** A test child the parser's watchdog kills past this. */
export const TEST_MEMORY_BYTES = 200_000_000;

export interface Harness {
  url: string;
  parser: ParserApp;
  /** The fetch to give a client: real, unless a failure is planned for its next request. */
  fetch: Fetch;
  failNext(kind: VendorFailureKind): void;
  killNext(by: Kill): void;
  /** Runs the next file with this override instead (another entry, other limits). */
  nextChild(override: ChildOverride): void;
  /** The parser can't be reached from now on: connections are refused. */
  makeUnreachable(): void;
  close(): Promise<void>;
}

export async function startHarness(options: ParserAppOptions = {}): Promise<Harness> {
  let nextChild: ChildOverride | undefined;
  let dropNext = false;
  let failure: VendorFailureKind | null = null;
  let unreachable = false;
  const parser = createParserApp({
    ...options,
    childOverride: () => {
      const override = nextChild;
      nextChild = undefined;
      return override;
    },
  });
  const listener = getRequestListener(parser.app.fetch);
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (dropNext && request.method === 'POST') {
      dropNext = false;
      // The parser has the file, then its container dies: the connection drops without an answer.
      request.on('data', () => {});
      request.on('end', () => request.socket.destroy());
      return;
    }
    void listener(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const refused = await closedPort();

  const fetchFor: Fetch = async (input, init) => {
    const planned = failure;
    failure = null;
    if (unreachable || planned === 'unavailable') return fetch(input.replace(url, refused), init);
    if (planned === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError');
    if (planned === 'quota') return new Response('{"error":"quota exhausted"}', { status: 402 });
    if (planned === 'rate_limited') return new Response('{"error":"busy"}', { status: 429 });
    if (planned === 'auth') return new Response('{"error":"unauthorized"}', { status: 401 });
    if (planned === 'invalid_request') return new Response('{"error":"invalid"}', { status: 400 });
    if (planned === 'not_found') return new Response('{"error":"not found"}', { status: 404 });
    return fetch(input, init);
  };

  return {
    url,
    parser,
    fetch: fetchFor,
    failNext: (kind) => {
      failure = kind;
    },
    killNext: (by) => {
      if (by === 'container') dropNext = true;
      else if (by === 'timer') nextChild = { entry: HANG_CHILD, limits: { timeoutMs: TEST_TIMEOUT_MS } };
      else nextChild = { entry: HOG_CHILD, limits: { memoryBytes: TEST_MEMORY_BYTES } };
    },
    nextChild: (override) => {
      nextChild = override;
    },
    makeUnreachable: () => {
      unreachable = true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A loopback URL nothing listens on: a port opened, then closed. */
async function closedPort(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}
