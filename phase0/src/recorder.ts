// The traffic recorder: an HTTP listener behind the operator's tunnel. It saves every webhook OpenAI
// and Twilio send as a fixture record, checks its signature where it holds the key, and answers it:
// from a handler a check registered for the path, or with the default below.
//
//   POST /hooks/openai            OpenAI webhooks (live.transport.incoming)
//   POST /hooks/twilio/{kind}     Twilio callbacks: call-status, amd, dial-action ...
//   GET|POST /twiml/{name}        TwiML a check serves (answered as a Twilio webhook)
//   GET /healthz                  what `doctor` calls through the tunnel

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FixtureWriter } from './fixture.ts';
import {
  twilioBodyHashMatches,
  twilioSignatureSettings,
  verifyStandardWebhook,
  verifyTwilioSignature,
} from './signatures.ts';

export interface Hook {
  vendor: 'openai' | 'twilio';
  method: string;
  /** The path without the query, such as `/hooks/twilio/amd`. */
  path: string;
  /** The public URL the vendor called, rebuilt from the configured origin (Twilio signs it). */
  url: string;
  headers: Record<string, string>;
  body: string;
  /** The body as JSON (OpenAI), else null. */
  json: unknown;
  /** Form and query parameters (Twilio). */
  params: Record<string, string>;
  /** Whether the signature checked out; null when the recorder holds no key for it. */
  verified: boolean | null;
  /** Milliseconds since the run began. */
  ms: number;
}
export interface HookAnswer {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}
export type HookHandler = (hook: Hook) => HookAnswer | undefined | Promise<HookAnswer | undefined>;

export interface RecorderOptions {
  port: number;
  host?: string;
  publicOrigin: string;
  writer: FixtureWriter;
  openaiWebhookSecret?: string;
  twilioAuthToken?: string;
  /** Shared keys set through Twilio's Webhooks configuration API, by key ID (design 19, row 16). */
  twilioSharedKeys?: Readonly<Record<string, string>>;
  /** The largest body read; a larger one is answered 413. Default MAX_BODY_BYTES. */
  maxBodyBytes?: number;
  log?: (line: string) => void;
}

export interface Recorder {
  port: number;
  /** Answers webhooks whose path is exactly `path`; returns a function that removes the handler. */
  on(path: string, handler: HookHandler): () => void;
  /** The next webhook that matches, from now on. Rejects after `timeoutMs`. */
  next(match: (hook: Hook) => boolean, timeoutMs: number, what: string): Promise<Hook>;
  /** Every webhook received so far. */
  hooks(): readonly Hook[];
  close(): Promise<void>;
}

export const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

/** The largest body the recorder reads. The vendors' webhooks are a few kilobytes. */
export const MAX_BODY_BYTES = 1_048_576;
/** How much of a larger body is thrown away before the connection is cut. */
const MAX_DISCARDED_BYTES = 16 * MAX_BODY_BYTES;

/**
 * The body, or null when it is larger than `limit`. The tunnel is open to anyone who has its address,
 * and every body is redacted before it is written, which takes time in step with its size: without a
 * limit one large request would keep the script from hanging a call up on time. The rest of a body
 * that is too large is read and thrown away, so that the sender can read the answer.
 */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const declared = Number(req.headers['content-length'] ?? 0);
  let over = Number.isFinite(declared) && declared > limit;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      over = true;
      chunks.length = 0;
    }
    if (size > MAX_DISCARDED_BYTES) {
      req.destroy();
      break;
    }
    if (!over) chunks.push(chunk as Buffer);
  }
  return over ? null : Buffer.concat(chunks);
}

function lowerHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

export function startRecorder(options: RecorderOptions): Promise<Recorder> {
  const { writer } = options;
  const log = options.log ?? (() => {});
  const handlers = new Map<string, HookHandler>();
  const seen: Hook[] = [];
  const waiters = new Set<{ match: (hook: Hook) => boolean; resolve: (hook: Hook) => void }>();

  const verify = (
    vendor: Hook['vendor'],
    url: string,
    headers: Record<string, string>,
    body: string,
    form: Record<string, string>,
  ): boolean | null => {
    if (vendor === 'openai') {
      if (options.openaiWebhookSecret === undefined) return null;
      return verifyStandardWebhook(options.openaiWebhookSecret, headers, body, Date.now());
    }
    const settings = twilioSignatureSettings(headers['x-twilio-webhooks-signature-settings']);
    const key = settings === null ? options.twilioAuthToken : options.twilioSharedKeys?.[settings.key];
    if (key === undefined) return null;
    const signed = verifyTwilioSignature(key, url, form, headers['x-twilio-signature'], settings?.algorithm ?? 'sha1');
    // A JSON body is not in the signature: the signed URL carries its hash instead.
    const hashed = new URL(url).searchParams.has('bodySHA256');
    return signed && (!hashed || twilioBodyHashMatches(url, body));
  };

  const server = createServer((req, res) => {
    void (async () => {
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      const path = parsed.pathname;
      const method = req.method ?? 'GET';
      const raw = await readBody(req, options.maxBodyBytes ?? MAX_BODY_BYTES);
      if (raw === null) {
        // Unless the connection was cut because the sender would not stop.
        if (res.socket?.destroyed === false) {
          res.writeHead(413, { 'content-type': 'text/plain' });
          res.end('payload too large');
        }
        // The path only: nothing else of the request is kept.
        writer.note(
          `A ${method} request to ${path.slice(0, 200)} had a body larger than ${options.maxBodyBytes ?? MAX_BODY_BYTES} bytes. It was answered 413 and was not recorded or passed to a check.`,
        );
        log(`${method} ${path.slice(0, 200)} -> 413 (the body was too large; not recorded)`);
        return;
      }
      if (path === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', recorder: 'phase0' }));
        return;
      }
      // Exactly the path or something under it: `/hooks/openaiXYZ` is not an OpenAI webhook.
      const vendor: Hook['vendor'] | null =
        path === '/hooks/openai' || path.startsWith('/hooks/openai/')
          ? 'openai'
          : path.startsWith('/hooks/twilio/') || path.startsWith('/twiml/')
            ? 'twilio'
            : null;
      if (vendor === null) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const headers = lowerHeaders(req);
      const body = raw.toString('utf8');
      const url = `${options.publicOrigin}${path}${parsed.search}`;
      const type = headers['content-type'] ?? '';
      const form = type.includes('x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(body)) : {};
      let json: unknown = null;
      if (type.includes('json')) {
        try {
          json = JSON.parse(body);
        } catch {
          json = null;
        }
      }
      const hook: Hook = {
        vendor,
        method,
        path,
        url,
        headers,
        body,
        json,
        params: { ...Object.fromEntries(parsed.searchParams), ...form },
        verified: verify(vendor, url, headers, body, form),
        ms: writer.elapsed(),
      };
      let answer: HookAnswer | undefined;
      try {
        answer = await handlers.get(path)?.(hook);
      } catch (error) {
        log(`handler for ${path} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // A status the HTTP server would refuse to send counts as a failed handler: the webhook is still
      // answered and recorded.
      if (answer !== undefined && !(Number.isInteger(answer.status) && answer.status >= 200 && answer.status <= 599)) {
        log(`handler for ${path} returned the status ${String(answer.status)}, which is not an HTTP status`);
        answer = undefined;
      }
      answer ??=
        vendor === 'twilio' && path.startsWith('/twiml/')
          ? { status: 200, headers: { 'content-type': 'text/xml' }, body: EMPTY_TWIML }
          : { status: vendor === 'openai' ? 200 : 204 };
      const answerHeaders = answer.headers ?? {};
      res.writeHead(answer.status, answerHeaders);
      res.end(answer.body ?? '');
      writer.write({
        kind: 'webhook',
        vendor,
        verified: hook.verified,
        request: { method, url, headers, body: raw.length === 0 ? null : body },
        response: { status: answer.status, headers: answerHeaders, body: answer.body ?? null },
      });
      log(
        `${vendor} ${method} ${path} -> ${answer.status}${hook.verified === false ? ' (signature did NOT verify)' : ''}`,
      );
      seen.push(hook);
      for (const waiter of [...waiters]) {
        if (waiter.match(hook)) {
          waiters.delete(waiter);
          waiter.resolve(hook);
        }
      }
    })().catch((error: unknown) => {
      log(`recorder error: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host ?? '127.0.0.1', () => {
      resolvePromise({
        port: (server.address() as AddressInfo).port,
        on(path, handler) {
          handlers.set(path, handler);
          return () => {
            if (handlers.get(path) === handler) handlers.delete(path);
          };
        },
        next(match, timeoutMs, what) {
          return new Promise<Hook>((resolve, rejectNext) => {
            const waiter = {
              match,
              resolve: (hook: Hook) => {
                clearTimeout(timer);
                resolve(hook);
              },
            };
            const timer = setTimeout(() => {
              waiters.delete(waiter);
              rejectNext(new Error(`No ${what} arrived within ${Math.round(timeoutMs / 1000)} s`));
            }, timeoutMs);
            waiters.add(waiter);
          });
        },
        hooks: () => seen,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
            server.closeAllConnections();
          }),
      });
    });
  });
}
