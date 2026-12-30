// `Idempotency-Key` on every POST (10.4 "Idempotency"). A POST without one is refused, so a client
// that retries after a timeout never creates a second call task or campaign. The first answer to a
// key is kept for the window and replayed to every retry with the same key and the same body; the
// same key with another body is refused, and so is a retry while the first is still running.
//
// Keys are scoped to the token source, the organization the request works on, the method and the
// path, so two credentials can't see each other's answers. Server errors (5xx) are not kept, so a
// client can retry them; nor is a refusal for want of a tier (`plan_required`), which a purchase ends.
// The design gives no window: the default is in QUESTIONS.md Q2.

import { createHash } from 'node:crypto';
import { problemStatus } from '@devresponse/voice-core';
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

export type IdempotencyBegin =
  | { state: 'new' }
  | { state: 'in_progress' }
  | { state: 'mismatch' }
  | { state: 'done'; response: StoredResponse };

/** Keeps first answers by key. The default is one edge copy's memory (QUESTIONS.md Q2). */
export interface IdempotencyStore {
  /** Claims the key for this request's fingerprint, or says what happened to it before. */
  begin(
    key: string,
    fingerprint: string,
    nowMs: number,
    windowMs: number,
  ): Promise<IdempotencyBegin> | IdempotencyBegin;
  complete(key: string, response: StoredResponse): Promise<void> | void;
  /** Releases the key after an answer that isn't kept (a 5xx or a thrown error), so a retry runs again. */
  abandon(key: string): Promise<void> | void;
}

interface Entry {
  fingerprint: string;
  expiresAt: number;
  response: StoredResponse | null;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly #entries = new Map<string, Entry>();

  begin(key: string, fingerprint: string, nowMs: number, windowMs: number): IdempotencyBegin {
    for (const [k, entry] of this.#entries) if (entry.expiresAt <= nowMs) this.#entries.delete(k);
    const entry = this.#entries.get(key);
    if (entry === undefined) {
      this.#entries.set(key, { fingerprint, expiresAt: nowMs + windowMs, response: null });
      return { state: 'new' };
    }
    if (entry.fingerprint !== fingerprint) return { state: 'mismatch' };
    if (entry.response === null) return { state: 'in_progress' };
    return { state: 'done', response: entry.response };
  }

  complete(key: string, response: StoredResponse): void {
    const entry = this.#entries.get(key);
    if (entry !== undefined) entry.response = response;
  }

  abandon(key: string): void {
    this.#entries.delete(key);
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

/** Runs after `authorize`, on POST only. */
export function idempotency(options: {
  store: IdempotencyStore;
  windowMs: number;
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
    // Hono keeps the body it read, so the route's validator reads the same text again.
    const fingerprint = sha256(await c.req.text());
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
        const { status, headers, body } = begun.response;
        return new Response(status === 204 || status === 304 ? null : body, {
          status,
          headers: { ...headers, [IDEMPOTENT_REPLAYED_HEADER.toLowerCase()]: 'true' },
        });
      }
      case 'new':
        break;
    }
    try {
      await next();
    } catch (error) {
      await options.store.abandon(storeKey);
      throw error;
    }
    const res = c.res;
    if (res.status >= 500) {
      await options.store.abandon(storeKey);
      return;
    }
    const body = await res.clone().text();
    if (res.status === problemStatus('plan_required') && problemCode(body) === 'plan_required') {
      await options.store.abandon(storeKey);
      return;
    }
    const headers: Record<string, string> = {};
    for (const name of KEPT_HEADERS) {
      const value = res.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    await options.store.complete(storeKey, { status: res.status, headers, body });
  };
}
