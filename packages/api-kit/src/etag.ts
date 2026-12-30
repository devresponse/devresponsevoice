// ETag and If-Match (10.4 "Concurrency"; 10.9 "Data": optimistic edits guarded by ETags).
// - Every successful JSON GET carries a strong ETag of its body, and `If-None-Match` with the same
//   value answers 304 (`etags` middleware).
// - A change to one resource (PATCH, PUT, DELETE) may send `If-Match` with the ETag the client
//   read; the handler compares it with the resource as it is now (`assertIfMatch`) and answers 412
//   when another change came first. A change without `If-Match` goes ahead (QUESTIONS.md Q4).
// A handler computes the current ETag with `etagOf(representation)`, the same function the GET's
// ETag comes from, so the two always agree for the same JSON.
// - Where the resource also shows what goes on by itself, such as a balance, its ETag is `etagOf` with
//   the part a change replaces (`replaced`). `If-Match` then looks at that part alone, so a change isn't
//   refused because of a call that came in between; `If-None-Match` still looks at everything.

import { createHash } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import type { ApiEnv } from './context.ts';
import { ApiProblem } from './problem.ts';

/**
 * The strong ETag of a JSON body: what `c.json(value)` sends for `value`. With `replaced`, the part of it
 * that a change replaces, the ETag says that part's version too; the GET then sets the header itself.
 */
export function etagOf(value: unknown, replaced?: unknown): string {
  const whole = etagOfText(JSON.stringify(value));
  return replaced === undefined ? whole : `${etagOfText(JSON.stringify(replaced)).slice(0, -1)}.${whole.slice(1)}`;
}

/** The version of the part that a change replaces; the whole tag when it says none. */
const replacedPart = (tag: string): string => tag.split('.', 1)[0] ?? tag;

export function etagOfText(text: string): string {
  return `"${createHash('sha256').update(text).digest('base64url').slice(0, 27)}"`;
}

/** The entity tags a conditional header lists; `*` matches any. Weak tags compare weakly (RFC 9110 8.8.3.2). */
function listedTags(header: string): string[] {
  return header
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '')
    .map((tag) => (tag.startsWith('W/') ? tag.slice(2) : tag));
}

/** Whether `If-None-Match` matches the current tag. */
export function ifNoneMatchMatches(header: string, current: string): boolean {
  const tags = listedTags(header);
  return tags.includes('*') || tags.includes(current);
}

/** Whether `If-Match` allows a change of a resource whose current tag is `current` (strong comparison). */
export function ifMatchSatisfied(header: string, current: string): boolean {
  const tags = header
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '');
  return tags.includes('*') || tags.some((tag) => replacedPart(tag) === replacedPart(current));
}

/**
 * For a handler that changes one resource: 412 when the request's `If-Match` names another version
 * than `current` (the resource's `etagOf` now). Without the header the change goes ahead.
 */
export function assertIfMatch(c: Context, current: string): void {
  const header = c.req.header('if-match');
  if (header === undefined) return;
  if (!ifMatchSatisfied(header, current)) {
    throw new ApiProblem('precondition_failed', {
      detail: 'The resource changed since it was read. Read it again, then repeat the change with its new ETag.',
      headers: { etag: current },
    });
  }
}

/** Adds the ETag to successful JSON GETs and answers 304 to a matching `If-None-Match`. */
export function etags(): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    await next();
    if (c.req.method !== 'GET' || c.res.status !== 200) return;
    const type = c.res.headers.get('content-type') ?? '';
    if (!type.startsWith('application/json')) return;
    let tag = c.res.headers.get('etag');
    if (tag === null) {
      tag = etagOfText(await c.res.clone().text());
      c.res.headers.set('etag', tag);
    }
    const condition = c.req.header('if-none-match');
    if (condition !== undefined && ifNoneMatchMatches(condition, tag)) {
      const headers = new Headers(c.res.headers);
      headers.delete('content-type');
      headers.delete('content-length');
      c.res = new Response(null, { status: 304, headers });
    }
  };
}
