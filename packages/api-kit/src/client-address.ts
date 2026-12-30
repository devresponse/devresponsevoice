// Whom a public route's limit counts: the visitor's address, as the hosting platform's proxy gives it.

import { isIPv4, isIPv6 } from 'node:net';

/**
 * The key of a visitor's address for a rate limit. An IPv6 address counts as its /64, which one home or
 * one server holds whole: counted apart, its 2^64 addresses would each have a limit of their own.
 */
export function addressKey(header: string | undefined): string {
  const address = header?.trim().slice(0, 64) ?? '';
  if (address === '') return 'unknown';
  if (!isIPv6(address)) return address;
  const mapped = address.slice(address.lastIndexOf(':') + 1);
  // ::ffff:192.0.2.1 is the IPv4 address in it. Any other dotted ending is two groups.
  if (isIPv4(mapped) && /^(?:0*:){2,5}ffff:[\d.]+$/i.test(address)) return mapped;
  const [head = '', tail] = address
    .replace(/%.*$/, '')
    .replace(mapped, isIPv4(mapped) ? '0:0' : mapped)
    .split('::');
  const first = head === '' ? [] : head.split(':');
  const last = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups = tail === undefined ? first : [...first, ...Array(8 - first.length - last.length).fill('0'), ...last];
  return `${groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(':')}::/64`;
}
