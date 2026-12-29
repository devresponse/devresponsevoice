// Where a webhook may point (brief W1-EVT; QUESTIONS.md Q7). The design doesn't say, so the
// conservative reading: `https` only, no credentials in the URL, and never a host that is or resolves
// to a loopback, private, link-local, shared, multicast, documentation or otherwise internal address.
// It is checked when an endpoint is saved and again before each delivery, since a name can resolve
// differently later; each delivery then connects to the address that check approved (pinned-fetch.ts).

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Resolves a host name to every address it has. */
export type HostLookup = (host: string) => Promise<string[]>;

export const defaultLookup: HostLookup = async (host) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

/** Why a URL is refused, in words a person can act on. */
export class WebhookUrlError extends Error {
  override readonly name = 'WebhookUrlError';
}

// IPv4 ranges that are not the public internet (IANA special-purpose registry).
const V4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function v4ToInt(address: string): number {
  const parts = address.split('.').map((part) => Number.parseInt(part, 10));
  return (((parts[0] ?? 0) << 24) | ((parts[1] ?? 0) << 16) | ((parts[2] ?? 0) << 8) | (parts[3] ?? 0)) >>> 0;
}

function v4Blocked(address: string): boolean {
  const value = v4ToInt(address);
  return V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) >>> 0 === (v4ToInt(base) & mask) >>> 0;
  });
}

/** An IPv6 address as a 128-bit integer. */
function v6ToBigInt(address: string): bigint {
  let text = address.split('%', 1)[0] ?? '';
  // A trailing dotted IPv4 part, as in ::ffff:10.0.0.1.
  // Scanned by hand, not with a regular expression, so a crafted string can't make it slow.
  const lastColon = text.lastIndexOf(':');
  const dotted = text.slice(lastColon + 1);
  if (dotted.includes('.')) {
    const value = isIP(dotted) === 4 ? v4ToInt(dotted) : 0;
    text = `${text.slice(0, lastColon + 1)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const headParts = head === '' ? [] : head.split(':');
  const tailParts = tail === undefined || tail === '' ? [] : tail.split(':');
  const missing = 8 - headParts.length - tailParts.length;
  const groups = [...headParts, ...Array.from({ length: tail === undefined ? 0 : missing }, () => '0'), ...tailParts];
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(Number.parseInt(group || '0', 16)), 0n);
}

function inV6(value: bigint, prefix: string, bits: number): boolean {
  const shift = BigInt(128 - bits);
  return value >> shift === v6ToBigInt(prefix) >> shift;
}

function v4FromBits(value: bigint): string {
  const n = Number(value & 0xffffffffn);
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function v6Blocked(address: string): boolean {
  const value = v6ToBigInt(address);
  if (value === 0n || value === 1n) return true; // unspecified, loopback
  // Addresses that carry an IPv4 address: judge that one.
  if (inV6(value, '::ffff:0:0', 96) || inV6(value, '64:ff9b::', 96) || inV6(value, '::', 96)) {
    return v4Blocked(v4FromBits(value));
  }
  if (inV6(value, '2002::', 16)) return v4Blocked(v4FromBits(value >> 80n));
  return (
    inV6(value, '64:ff9b:1::', 48) ||
    inV6(value, '100::', 64) ||
    inV6(value, '2001::', 23) ||
    inV6(value, '2001:db8::', 32) ||
    inV6(value, 'fc00::', 7) ||
    inV6(value, 'fe80::', 10) ||
    inV6(value, 'fec0::', 10) ||
    inV6(value, 'ff00::', 8)
  );
}

/** Whether an IP address is anything but a public internet address. */
export function isInternalAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return v4Blocked(address);
  if (version === 6) return v6Blocked(address);
  return true;
}

function hostOf(url: URL): string {
  const host = url.hostname;
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** Checks a URL's form: https, no credentials, a host that is not plainly internal. Returns it parsed. */
export function checkWebhookUrlForm(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError('The URL is not valid.');
  }
  if (url.protocol !== 'https:') throw new WebhookUrlError('Webhook URLs must use https.');
  if (url.username !== '' || url.password !== '') {
    throw new WebhookUrlError('Webhook URLs may not carry a user name or password.');
  }
  const host = hostOf(url).toLowerCase().replace(/\.$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost') || (!host.includes('.') && isIP(host) === 0)) {
    throw new WebhookUrlError('Webhook URLs must name a public host.');
  }
  if (isIP(host) !== 0 && isInternalAddress(host)) {
    throw new WebhookUrlError('Webhook URLs may not point to a private or internal address.');
  }
  return url;
}

/** A checked URL and the address a request to it must connect to. */
export interface WebhookTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

/**
 * Checks a URL and every address its host resolves to, and returns the address to connect to (the
 * first one; all were checked). Throws WebhookUrlError when it may not be used; a lookup that fails
 * counts as refused, so nothing is sent to a host whose address is unknown. A request must connect
 * to the returned address and not resolve the name again (pinned-fetch.ts), or a host could answer
 * this check and the request differently.
 */
export async function resolveWebhookTarget(raw: string, lookup: HostLookup = defaultLookup): Promise<WebhookTarget> {
  const url = checkWebhookUrlForm(raw);
  const host = hostOf(url);
  const literal = isIP(host);
  if (literal !== 0) return { url, address: host, family: literal === 6 ? 6 : 4 };
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new WebhookUrlError('The webhook host could not be resolved.');
  }
  if (addresses.length === 0) throw new WebhookUrlError('The webhook host could not be resolved.');
  if (addresses.some(isInternalAddress)) {
    throw new WebhookUrlError('Webhook URLs may not point to a private or internal address.');
  }
  const address = addresses[0] as string;
  return { url, address, family: isIP(address) === 6 ? 6 : 4 };
}

/** Checks a URL and every address its host resolves to (when an endpoint is saved). Returns it parsed. */
export async function checkWebhookUrl(raw: string, lookup: HostLookup = defaultLookup): Promise<URL> {
  return (await resolveWebhookTarget(raw, lookup)).url;
}
