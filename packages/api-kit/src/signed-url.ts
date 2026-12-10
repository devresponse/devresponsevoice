// How a route serves a stored file (10.4 "Files"): a call's recording, a voicemail's recording and a
// knowledge document's original. The API never sends the bytes. It signs a URL to the one object,
// valid 5 minutes and served as an attachment, and by default redirects to it (302), which a link or
// `curl -L` follows. A client that can't follow a redirect with its token, such as a page that plays
// a recording in an `<audio>` element, asks with `Accept: application/json` and gets the URL itself
// with its expiry, `200 { url, expires_at }` (the catalog's `SignedUrl`). Either way the answer is
// `no-store`: the URL works for anyone who holds it until it expires.

import type { Context } from 'hono';

/**
 * Whether `Accept` asks for JSON: it names `application/json` with a quality above 0 (RFC 9110
 * 12.4.2, 12.5.1). A wildcard alone, as a browser sends for a link or a media element, keeps the
 * redirect, as does no `Accept` at all.
 */
export function acceptsJson(accept: string | undefined): boolean {
  if (accept === undefined) return false;
  return accept.split(',').some((range) => {
    const [type = '', ...params] = range.split(';').map((part) => part.trim());
    if (type.toLowerCase() !== 'application/json') return false;
    const weight = params.find((param) => /^q\s*=/i.test(param));
    if (weight === undefined) return true;
    const q = Number(weight.slice(weight.indexOf('=') + 1).trim());
    return Number.isFinite(q) && q > 0;
  });
}

/**
 * When a URL signed for `ttlSeconds` stops working. A signature counts whole seconds from its signing
 * time (S3's `X-Amz-Date`), so `signedAt` is rounded down to the second. Read the clock before
 * signing, and the answer's `expires_at` is never later than the URL's own expiry.
 */
export function signedUrlExpiry(signedAt: Date, ttlSeconds: number): Date {
  return new Date((Math.floor(signedAt.getTime() / 1000) + ttlSeconds) * 1000);
}

/**
 * Answers a signed URL to a stored file: `200 { url, expires_at }` when the request asks for JSON
 * (`acceptsJson`), otherwise a 302 to the URL. Both carry `Cache-Control: no-store` and
 * `Vary: Accept`.
 */
export function answerSignedUrl(c: Context, url: string, expiresAt: Date) {
  c.header('cache-control', 'no-store');
  c.header('vary', 'Accept', { append: true });
  if (acceptsJson(c.req.header('accept'))) return c.json({ url, expires_at: expiresAt.toISOString() }, 200);
  return c.redirect(url, 302);
}
