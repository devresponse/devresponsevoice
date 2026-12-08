// Twilio's REST API with plain fetch (design 19, row 18): HTTP Basic with an API key, form-encoded
// requests, JSON answers. Paths as Twilio's documentation gave them on 2026-12-08.

import type { FixtureWriter } from './fixture.ts';
import { type Fetch, type VendorResponse, vendorFetch } from './http.ts';

export const TWILIO_API = 'https://api.twilio.com/2010-04-01';
export const TWILIO_TRUNKING = 'https://trunking.twilio.com/v1';
export const TWILIO_INSIGHTS = 'https://insights.twilio.com/v1';
export const TWILIO_WEBHOOKS = 'https://webhooks.twilio.com/v1/Webhooks';

/** Form parameters; an array sends the name once per value (StatusCallbackEvent). */
export type Params = Record<string, string | number | boolean | readonly string[] | undefined>;

export function encodeParams(params: Params): string {
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value as readonly string[]) out.append(name, item);
    else out.append(name, String(value));
  }
  return out.toString();
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** `sip:user@host;transport=tls?X-Name=value`: custom headers ride on the URI (TwiML <Sip>). */
export function sipUriWithHeaders(uri: string, headers: Readonly<Record<string, string>>): string {
  const query = Object.entries(headers)
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&');
  return query === '' ? uri : `${uri}?${query}`;
}

export class TwilioApi {
  readonly accountSid: string;
  readonly #writer: FixtureWriter;
  readonly #authorization: string;
  readonly #fetch: Fetch;

  constructor(writer: FixtureWriter, accountSid: string, keySid: string, keySecret: string, fetchImpl: Fetch = fetch) {
    this.accountSid = accountSid;
    this.#writer = writer;
    this.#authorization = `Basic ${Buffer.from(`${keySid}:${keySecret}`).toString('base64')}`;
    this.#fetch = fetchImpl;
  }

  /** `…/Accounts/{sid}` */
  get account(): string {
    return `${TWILIO_API}/Accounts/${this.accountSid}`;
  }

  get(url: string, query: Params = {}): Promise<VendorResponse> {
    const qs = encodeParams(query);
    return this.#send('GET', qs === '' ? url : `${url}?${qs}`);
  }
  post(url: string, params: Params = {}): Promise<VendorResponse> {
    return this.#send('POST', url, encodeParams(params), 'application/x-www-form-urlencoded');
  }
  postJson(url: string, body: unknown): Promise<VendorResponse> {
    return this.#send('POST', url, JSON.stringify(body), 'application/json');
  }
  delete(url: string): Promise<VendorResponse> {
    return this.#send('DELETE', url);
  }

  #send(method: string, url: string, body?: string, contentType?: string): Promise<VendorResponse> {
    return vendorFetch(
      this.#writer,
      {
        vendor: 'twilio',
        method,
        url,
        authorization: this.#authorization,
        ...(contentType === undefined ? {} : { headers: { 'content-type': contentType } }),
        ...(body === undefined ? {} : { body }),
      },
      this.#fetch,
    );
  }

  /** Calls API. Never retried: each request is a new call. */
  createCall(params: Params): Promise<VendorResponse> {
    return this.post(`${this.account}/Calls.json`, params);
  }
  call(sid: string): Promise<VendorResponse> {
    return this.get(`${this.account}/Calls/${sid}.json`);
  }
  endCall(sid: string): Promise<VendorResponse> {
    return this.post(`${this.account}/Calls/${sid}.json`, { Status: 'completed' });
  }
  /** Calls to a number since a time, newest first: how a check finds the leg a trunk carried. */
  callsTo(to: string, startedAfter: Date): Promise<VendorResponse> {
    return this.get(`${this.account}/Calls.json`, {
      To: to,
      'StartTime>': startedAfter.toISOString().slice(0, 10),
      PageSize: 20,
    });
  }
  /** The account's record of a number it holds, or an empty list. */
  incomingNumber(e164: string): Promise<VendorResponse> {
    return this.get(`${this.account}/IncomingPhoneNumbers.json`, { PhoneNumber: e164 });
  }
  verifiedCallerIds(e164?: string): Promise<VendorResponse> {
    return this.get(`${this.account}/OutgoingCallerIds.json`, e164 === undefined ? {} : { PhoneNumber: e164 });
  }
}
