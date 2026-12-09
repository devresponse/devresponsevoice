// Twilio's webhook signature (10.1; contracts Q2, Q3): `X-Twilio-Signature` is the base64 HMAC-SHA1,
// keyed with the account's auth token, of the full URL Twilio called, then each form parameter's name
// and value, sorted by name (a repeated name: its distinct values sorted, each with the name). Twilio
// signs no time, so the replay window can't apply: event-ID de-duplication alone guards (12; Q104).
// crypto.subtle runs the same on Bun and Node 24.

const encoder = new TextEncoder();

/** The form parameters of a webhook body, in the order received, repeated names included. */
export function formParams(body: Uint8Array): Array<[string, string]> {
  return [...new URLSearchParams(new TextDecoder().decode(body)).entries()];
}

/** The string Twilio signs: the URL, then name+value for each parameter, sorted by name. */
export function signedData(url: string, params: ReadonlyArray<readonly [string, string]>): string {
  const byName = new Map<string, string[]>();
  for (const [name, value] of params) {
    const values = byName.get(name) ?? [];
    values.push(value);
    byName.set(name, values);
  }
  let data = url;
  for (const name of [...byName.keys()].sort()) {
    for (const value of [...new Set(byName.get(name))].sort()) data += name + value;
  }
  return data;
}

/** Twilio's signature of a URL and its form parameters with this auth token. */
export async function twilioSignature(
  authToken: string,
  url: string,
  params: ReadonlyArray<readonly [string, string]>,
): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(authToken), { name: 'HMAC', hash: 'SHA-1' }, false, [
    'sign',
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(signedData(url, params))));
  let binary = '';
  for (const byte of mac) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Compares in time that depends only on the lengths. */
export function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Lowercase hex SHA-256 of a text. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
