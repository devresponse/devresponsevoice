// One recorded HTTP exchange with a vendor. The Authorization header is added here and never written.

import type { FixtureWriter } from './fixture.ts';

export interface VendorResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
  /** The body as JSON, or null when it isn't JSON. */
  json: unknown;
}

export interface VendorRequest {
  vendor: 'openai' | 'twilio';
  method: string;
  url: string;
  authorization: string;
  headers?: Record<string, string>;
  body?: string;
  /** Read the body as bytes (a recording) and record only its size. */
  binary?: boolean;
  timeoutMs?: number;
}

export type Fetch = typeof fetch;

export async function vendorFetch(
  writer: FixtureWriter,
  request: VendorRequest,
  fetchImpl: Fetch = fetch,
): Promise<VendorResponse & { bytes: Uint8Array | null }> {
  const headers = { ...(request.headers ?? {}) };
  const recorded = { method: request.method, url: request.url, headers, body: request.body ?? null };
  let res: Response;
  try {
    res = await fetchImpl(request.url, {
      method: request.method,
      headers: { ...headers, authorization: request.authorization },
      ...(request.body === undefined ? {} : { body: request.body }),
      signal: AbortSignal.timeout(request.timeoutMs ?? 30_000),
    });
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    writer.write({ kind: 'rest', vendor: request.vendor, request: recorded, response: null, error: message });
    throw new Error(`${request.method} ${new URL(request.url).pathname} failed: ${message}`);
  }
  const resHeaders: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    resHeaders[name.toLowerCase()] = value;
  });
  let text = '';
  let bytes: Uint8Array | null = null;
  if (request.binary === true && res.ok) {
    bytes = new Uint8Array(await res.arrayBuffer());
    text = `<binary:${bytes.length} bytes>`;
  } else {
    text = await res.text();
  }
  let json: unknown = null;
  try {
    json = text === '' ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  writer.write({
    kind: 'rest',
    vendor: request.vendor,
    request: recorded,
    response: { status: res.status, headers: resHeaders, body: text === '' ? null : text },
  });
  return { status: res.status, ok: res.ok, headers: resHeaders, text, json, bytes };
}

/** A property of a JSON object, or undefined: vendor answers are read defensively. */
export function field(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
export function str(value: unknown, ...path: string[]): string | undefined {
  const found = field(value, ...path);
  return typeof found === 'string' ? found : undefined;
}
export function num(value: unknown, ...path: string[]): number | undefined {
  const found = field(value, ...path);
  return typeof found === 'number' ? found : undefined;
}
