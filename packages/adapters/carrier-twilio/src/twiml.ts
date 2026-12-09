// The TwiML the AMD reply sends (9.2): text escaped for XML, and SIP headers carried on the URI.

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** `sip:user@host?X-Name=value`: TwiML `<Sip>` sends a URI's X- query parameters as SIP headers. */
export function sipUriWithHeaders(uri: string, headers: Readonly<Record<string, string>>): string {
  const query = Object.entries(headers)
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&');
  if (query === '') return uri;
  return `${uri}${uri.includes('?') ? '&' : '?'}${query}`;
}
