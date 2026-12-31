// `Idempotency-Key` on every POST (10.4 "Idempotency"). A POST without one is refused, so a client
// that retries after a timeout never creates a second call task or campaign. The first answer to a
// key is kept for the window and replayed to every retry with the same key and the same body; the
// same key with another body is refused, and so is a retry while the first is still running.
//
// Keys are scoped to the token source, the organization the request works on, the method and the
// path, so two credentials can't see each other's answers. Server errors (5xx) are not kept, so a
// client can retry them; nor is a refusal for want of a tier (`plan_required`), which a purchase ends.
// The design gives no window: the default is in QUESTIONS.md Q2.
//
// An answer may hold a secret shown once, such as a new webhook's signing secret, and the server's store
// is a table. So the body is sealed before it is kept, with a key made from what names the request, the
// Idempotency-Key included. The store sees only a hash of that, and can't open what it keeps.

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { type Logger, problemStatus } from '@devresponse/voice-core';
import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './context.ts';
import { ApiProblem, fieldError } from './problem.ts';

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
/** Set on a replayed answer. */
export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';
/** Printable ASCII without spaces, 1 to 255 characters (a UUID fits). */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

/** The headers a replay repeats. */
const KEPT_HEADERS = ['content-type', 'location', 'etag'] as const;

export interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * How long a request may hold its key before a retry may run instead, for a copy that died with it: well
 * past the longest a route takes, whose statements end after 30 s and whose vendor calls time out.
 */
export const IDEMPOTENCY_CLAIM_MS = 300_000;

export type IdempotencyBegin =
  /** This request runs. `claim` names the run: `complete` and `abandon` do nothing for any other. */
  | { state: 'new'; claim: string }
  | { state: 'in_progress' }
  | { state: 'mismatch' }
  | { state: 'done'; response: StoredResponse };

/** Keeps first answers by key. The server's is shared by every copy (shared-stores.ts; QUESTIONS.md Q2). */
export interface IdempotencyStore {
  /** Claims the key for this request's fingerprint, or says what happened to it before. */
  begin(
    key: string,
    fingerprint: string,
    nowMs: number,
    windowMs: number,
  ): Promise<IdempotencyBegin> | IdempotencyBegin;
  complete(key: string, claim: string, response: StoredResponse): Promise<void> | void;
  /** Releases the key after an answer that isn't kept (a 5xx or a thrown error), so a retry runs again. */
  abandon(key: string, claim: string): Promise<void> | void;
}

interface Entry {
  fingerprint: string;
  claim: string;
  expiresAt: number;
  response: StoredResponse | null;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly #entries = new Map<string, Entry>();

  begin(key: string, fingerprint: string, nowMs: number, windowMs: number): IdempotencyBegin {
    for (const [k, entry] of this.#entries) if (entry.expiresAt <= nowMs) this.#entries.delete(k);
    const entry = this.#entries.get(key);
    if (entry === undefined) {
      const claim = randomUUID();
      this.#entries.set(key, { fingerprint, claim, expiresAt: nowMs + windowMs, response: null });
      return { state: 'new', claim };
    }
    if (entry.fingerprint !== fingerprint) return { state: 'mismatch' };
    if (entry.response === null) return { state: 'in_progress' };
    return { state: 'done', response: entry.response };
  }

  complete(key: string, claim: string, response: StoredResponse): void {
    const entry = this.#entries.get(key);
    if (entry?.claim === claim) entry.response = response;
  }

  abandon(key: string, claim: string): void {
    if (this.#entries.get(key)?.claim === claim) this.#entries.delete(key);
  }
}

/** The code of a problem's body; undefined for a body that isn't one. */
function problemCode(body: string): unknown {
  try {
    return (JSON.parse(body) as { code?: unknown } | null)?.code;
  } catch {
    return undefined;
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function answerKey(scope: string): Buffer {
  return Buffer.from(hkdfSync('sha256', scope, '', 'voice idempotency answer', 32));
}

function sealBody(scope: string, body: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', answerKey(scope), nonce);
  return Buffer.concat([nonce, cipher.update(body, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

function openBody(scope: string, sealed: string): string {
  const bytes = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', answerKey(scope), bytes.subarray(0, NONCE_BYTES));
  decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
  return Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]).toString('utf8');
}

/** Runs after `authorize`, on POST only. */
export function idempotency(options: {
  store: IdempotencyStore;
  windowMs: number;
  logger: Logger;
  now?: () => number;
}): MiddlewareHandler<ApiEnv> {
  const now = options.now ?? Date.now;
  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    const key = c.req.header(IDEMPOTENCY_KEY_HEADER);
    if (key === undefined || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new ApiProblem('invalid_input', {
        detail: 'Every POST needs an Idempotency-Key header of 1 to 255 printable characters, such as a UUID.',
        errors: [fieldError('headers', ['idempotency-key'], key === undefined ? 'required' : 'not a valid key')],
      });
    }
    const caller = c.get('caller');
    const scope = [caller.source.kind, caller.source.id, c.get('orgId'), c.req.method, c.req.path, key].join('\n');
    const storeKey = sha256(scope);
    // Hono keeps the body it read, so the route's validator reads the same text again. Hashed with the scope,
    // whose key the store never sees, so a short body can't be guessed from its hash.
    const fingerprint = sha256(`${scope}\n${await c.req.text()}`);
    const begun = await options.store.begin(storeKey, fingerprint, now(), options.windowMs);
    switch (begun.state) {
      case 'mismatch':
        throw new ApiProblem('invalid_input', {
          detail: 'This Idempotency-Key was used with another request body. Use a new key for a new request.',
          errors: [fieldError('headers', ['idempotency-key'], 'already used with another request body')],
        });
      case 'in_progress':
        throw new ApiProblem('conflict', {
          detail: 'A request with this Idempotency-Key is still running. Retry after it ends.',
          headers: { 'retry-after': '1' },
        });
      case 'done': {
        const { status, headers } = begun.response;
        const body = openBody(scope, begun.response.body);
        return new Response(status === 204 || status === 304 ? null : body, {
          status,
          headers: { ...headers, [IDEMPOTENT_REPLAYED_HEADER.toLowerCase()]: 'true' },
        });
      }
      case 'new':
        break;
    }
    const { claim } = begun;
    // The request has run by the time either is called, so its answer stands even if the store fails:
    // the key then stays claimed, and a retry within IDEMPOTENCY_CLAIM_MS is refused, not run again.
    const settle = async (what: string, step: () => Promise<void> | void): Promise<void> => {
      try {
        await step();
      } catch (error) {
        options.logger.error(`idempotency: ${what} failed`, {
          path: c.req.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const abandon = () => settle('letting the key go', () => options.store.abandon(storeKey, claim));
    try {
      await next();
    } catch (error) {
      await abandon();
      throw error;
    }
    const res = c.res;
    if (res.status >= 500) {
      await abandon();
      return;
    }
    const body = await res.clone().text();
    if (res.status === problemStatus('plan_required') && problemCode(body) === 'plan_required') {
      await abandon();
      return;
    }
    const headers: Record<string, string> = {};
    for (const name of KEPT_HEADERS) {
      const value = res.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    await settle('keeping the answer', () =>
      options.store.complete(storeKey, claim, { status: res.status, headers, body: sealBody(scope, body) }),
    );
  };
}
