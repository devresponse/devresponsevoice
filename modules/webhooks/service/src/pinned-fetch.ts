// The transport of a webhook attempt (review item 23). The URL check resolves the host and refuses
// any internal address; if the request then resolved the name again, a host could answer the check
// with a public address and the request with an internal one (DNS rebinding). So the request
// connects to the address the check approved and never asks DNS itself: node:https with a `lookup`
// that answers with that address. The URL keeps its host name, so the TLS server name (SNI) and the
// certificate check are still against the name, and the Host header is the name too. No redirect is
// followed (a 3xx is the answer), and the response body is not read.

import { request } from 'node:https';
import type { LookupFunction } from 'node:net';

/** The address an attempt must connect to: one the URL check approved. */
export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

/** What a delivery attempt sends with: a fetch that also gets the approved address. */
export type WebhookFetch = (url: string, init: RequestInit, target: PinnedAddress) => Promise<Response>;

export interface PinnedFetchOptions {
  /** Extra trusted certificates (tests). Default: the runtime's own roots. */
  ca?: string;
}

function headersOf(init: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/** A WebhookFetch that connects only to `target`. Only https URLs and string or absent bodies. */
export function pinnedFetch(options: PinnedFetchOptions = {}): WebhookFetch {
  return (url, init, target) =>
    new Promise<Response>((resolve, reject) => {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') {
        reject(new TypeError('webhook URLs must use https'));
        return;
      }
      if (init.body !== undefined && init.body !== null && typeof init.body !== 'string') {
        reject(new TypeError('webhook bodies are strings'));
        return;
      }
      const lookup: LookupFunction = (_host, lookupOptions, callback) => {
        if ((lookupOptions as { all?: boolean }).all === true) {
          (callback as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [
            { address: target.address, family: target.family },
          ]);
        } else {
          callback(null, target.address, target.family);
        }
      };
      const req = request(
        parsed,
        {
          method: init.method ?? 'GET',
          headers: headersOf(init),
          lookup,
          // A fresh connection each time, so no pooled socket outlives the check that approved it.
          agent: false,
          ...(init.signal ? { signal: init.signal } : {}),
          ...(options.ca === undefined ? {} : { ca: options.ca }),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          // The body is never read: drop the connection once the status is known.
          res.destroy();
          if (status < 200 || status > 599) {
            reject(new TypeError(`unexpected status ${status}`));
            return;
          }
          resolve(new Response(null, { status }));
        },
      );
      req.on('error', reject);
      req.end(typeof init.body === 'string' ? init.body : undefined);
    });
}
