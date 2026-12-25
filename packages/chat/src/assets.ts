// The widget's files (design 21.2, 21.3): built by packages/chat-widget into one folder, read once,
// and sent compressed. The panel's page is written here, because it carries the widget and the headers
// that say who may frame it.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { CHAT_LIMITS } from '@devresponse/voice-contracts';
import { findRepoRoot } from '@devresponse/voice-core';
import type { Context } from 'hono';
import { z } from 'zod';
import type { HumanCheck } from './human-check.ts';
import { type LiveWidget, publicWidgetJson } from './widgets.ts';

const JS = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';

export interface WidgetFile {
  type: string;
  plain: Uint8Array<ArrayBuffer>;
  gzip: Uint8Array<ArrayBuffer>;
  brotli: Uint8Array<ArrayBuffer>;
}

export interface WidgetFiles {
  loader: WidgetFile;
  /** The names of the panel's script and style, which carry a hash of their content. */
  script: string;
  style: string;
  assets: ReadonlyMap<string, WidgetFile>;
}

const ManifestSchema = z.looseObject({ loader: z.string(), script: z.string(), style: z.string() });

function read(path: string, type: string): WidgetFile {
  const plain = new Uint8Array(readFileSync(path));
  return {
    type,
    plain,
    gzip: new Uint8Array(gzipSync(plain, { level: 9 })),
    brotli: new Uint8Array(brotliCompressSync(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })),
  };
}

/** The built widget in `folder` (default: where its build puts it), or null when there is none. */
export function widgetFiles(folder: string | undefined): WidgetFiles | null {
  const dir = folder ?? join(findRepoRoot(), 'packages/chat-widget/dist');
  const manifest = join(dir, 'manifest.json');
  if (!existsSync(manifest)) return null;
  const { loader, script, style } = ManifestSchema.parse(JSON.parse(readFileSync(manifest, 'utf8')));
  return {
    loader: read(join(dir, loader), JS),
    script,
    style,
    assets: new Map([
      [script, read(join(dir, script), JS)],
      [style, read(join(dir, style), CSS)],
    ]),
  };
}

const BASE_HEADERS = { 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'cross-origin' };

export function fileResponse(c: Context, file: WidgetFile, cacheControl: string): Response {
  const accepts = c.req.header('accept-encoding') ?? '';
  const encoding = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : null;
  const body = encoding === 'br' ? file.brotli : encoding === 'gzip' ? file.gzip : file.plain;
  return new Response(body, {
    headers: {
      ...BASE_HEADERS,
      'content-type': file.type,
      'cache-control': cacheControl,
      vary: 'accept-encoding',
      ...(encoding === null ? {} : { 'content-encoding': encoding }),
    },
  });
}

/** The panel's policy: our own files only, framed only by the widget's own websites. */
export function framePolicy(websites: readonly string[], check: Pick<HumanCheck, 'script'> | null): string {
  const service = check === null ? '' : ` ${new URL(check.script).origin}`;
  return [
    "default-src 'none'",
    `script-src 'self'${service}`,
    "style-src 'self'",
    `connect-src 'self'${service}`,
    "img-src 'self'",
    ...(check === null ? [] : [`frame-src${service}`]),
    `frame-ancestors ${websites.length === 0 ? "'none'" : websites.join(' ')}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

/** The human check's own script, in the page itself: the panel only waits for it. */
export function checkScript(check: Pick<HumanCheck, 'script'> | null): string {
  if (check === null) return '';
  const src = new URL(check.script).href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `\n<script async id="check" src="${src}"></script>`;
}

export function frameResponse(c: Context, files: WidgetFiles, live: LiveWidget, check: HumanCheck | null): Response {
  const widget = publicWidgetJson(live, check?.siteKey ?? null);
  const data = JSON.stringify({
    widget,
    message_max_chars: CHAT_LIMITS.MESSAGE_MAX_CHARS,
    human_check: check === null ? null : { object: check.object },
    // In a script element that isn't run, where only `</script` and `<!--` could end or change it.
  }).replaceAll('<', '\\u003c');
  // Relative addresses, so the chat also works behind a proxy under another path.
  const html = `<!doctype html>
<html lang="${widget.texts[0]?.language ?? 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">
<meta name="robots" content="noindex">
<title>Chat</title>
<link rel="stylesheet" href="../assets/${files.style}">
<script type="module" src="../assets/${files.script}"></script>${checkScript(check)}
</head>
<body><div id="app"></div><script type="application/json" id="data">${data}</script></body>
</html>
`;
  return c.body(html, 200, {
    ...BASE_HEADERS,
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy': framePolicy(live.widget.websites, check),
    'referrer-policy': 'no-referrer',
  });
}
