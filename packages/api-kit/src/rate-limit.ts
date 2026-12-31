// Rate limits per token source, with RateLimit headers (10.4 "Rate limits": "Per token source
// (session or credential), with `RateLimit` headers"). The key is the token's `cid` (contracts
// `KitCaller.source`), so every tab of one session shares a budget, and so does every token minted
// from one API key. The design gives no number: the defaults are in QUESTIONS.md Q1 and the
// environment can change them (env.ts).
//
// Headers follow the IETF draft "RateLimit header fields for HTTP" (draft-ietf-httpapi-ratelimit-
// headers): `RateLimit-Policy: "default";q=<limit>;w=<window s>` and
// `RateLimit: "default";r=<remaining>;t=<seconds to reset>`, and `Retry-After` on a 429.

import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './context.ts';
import { ApiProblem } from './problem.ts';

/** How many requests a token source may make in one window. */
export interface RateLimitPolicy {
  limit: number;
  windowMs: number;
}

export interface RateLimitHit {
  /** Requests counted in this window, this one included. */
  count: number;
  /** When the window ends, in ms since the epoch. */
  resetAt: number;
}

/**
 * Counts requests per key in fixed windows. The server's store is shared by every copy, in Postgres
 * (shared-stores.ts); the memory one below is for tests and for while Postgres can't answer.
 */
export interface RateLimitStore {
  /** `limit` is what the count is held to, so that a shared store knows how closely it must count. */
  hit(key: string, windowMs: number, nowMs: number, limit?: number): Promise<RateLimitHit> | RateLimitHit;
}

/** The most sources a store remembers. Past it the oldest is forgotten, so many addresses can't fill the memory. */
export const MAX_RATE_LIMIT_KEYS = 100_000;

export class MemoryRateLimitStore implements RateLimitStore {
  readonly #maxKeys: number;
  readonly #windows = new Map<string, RateLimitHit>();
  #lastSweep = 0;

  constructor(maxKeys: number = MAX_RATE_LIMIT_KEYS) {
    this.#maxKeys = maxKeys;
  }

  hit(key: string, windowMs: number, nowMs: number): RateLimitHit {
    this.#sweep(nowMs, windowMs);
    const current = this.#windows.get(key);
    if (current === undefined || current.resetAt <= nowMs) {
      const start = nowMs - (nowMs % windowMs);
      const fresh = { count: 1, resetAt: start + windowMs };
      // Taken out first, so that the map stays in the order the windows began.
      this.#windows.delete(key);
      if (this.#windows.size >= this.#maxKeys) {
        const oldest = this.#windows.keys().next();
        if (!oldest.done) this.#windows.delete(oldest.value);
      }
      this.#windows.set(key, fresh);
      return { ...fresh };
    }
    current.count += 1;
    return { ...current };
  }

  /** Drops ended windows at most once per window, so the map holds only active sources. */
  #sweep(nowMs: number, windowMs: number): void {
    if (nowMs - this.#lastSweep < windowMs) return;
    this.#lastSweep = nowMs;
    for (const [key, hit] of this.#windows) if (hit.resetAt <= nowMs) this.#windows.delete(key);
  }
}

const POLICY_NAME = 'default';

/** The `RateLimit-Policy` header value. */
export function rateLimitPolicyHeader(policy: RateLimitPolicy): string {
  return `"${POLICY_NAME}";q=${policy.limit};w=${Math.ceil(policy.windowMs / 1000)}`;
}

/** The `RateLimit` header value. */
export function rateLimitHeader(remaining: number, resetInSeconds: number): string {
  return `"${POLICY_NAME}";r=${Math.max(0, remaining)};t=${Math.max(0, resetInSeconds)}`;
}

/** Counts the request against its token source; 429 when the source is over its limit. Runs after `authenticate`. */
export function rateLimit(options: {
  policy: RateLimitPolicy;
  store: RateLimitStore;
  now?: () => number;
}): MiddlewareHandler<ApiEnv> {
  const now = options.now ?? Date.now;
  const policyHeader = rateLimitPolicyHeader(options.policy);
  return async (c, next) => {
    const source = c.get('caller').source;
    const at = now();
    const hit = await options.store.hit(
      `${source.kind}:${source.id}`,
      options.policy.windowMs,
      at,
      options.policy.limit,
    );
    const resetIn = Math.ceil((hit.resetAt - at) / 1000);
    const headers = {
      'ratelimit-policy': policyHeader,
      ratelimit: rateLimitHeader(options.policy.limit - hit.count, resetIn),
    };
    if (hit.count > options.policy.limit) {
      throw new ApiProblem('rate_limited', {
        detail: `This token's source may make ${options.policy.limit} requests every ${Math.ceil(options.policy.windowMs / 1000)} seconds.`,
        headers: { ...headers, 'retry-after': String(resetIn) },
      });
    }
    await next();
    for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
  };
}
