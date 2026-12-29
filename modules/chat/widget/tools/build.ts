// Bundles the widget with Bun's bundler, into dist/ (or the folder named on the command line):
//   bun run build            (in this folder; the image's build runs it)
// The panel's files carry a hash of their content, so a browser may keep them for good; manifest.json
// names them for the server (modules/chat/service, src/assets.ts). Fails when a file is over its limit in
// design 21.2.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

export const LOADER_MAX_BYTES = 4_096;
export const PANEL_MAX_BYTES = 40_960;

export interface Built {
  loader: string;
  script: string;
  style: string;
  /** Compressed bytes. */
  sizes: { loader: number; panel: number };
}

export function build(out: string): Built {
  const src = resolve(import.meta.dirname, '../src');
  const work = mkdtempSync(join(tmpdir(), 'voice-chat-widget-'));
  try {
    const bundle = (entry: string, format: 'iife' | 'esm', name: string): string => {
      const outfile = join(work, name);
      const args = ['build', join(src, entry), '--minify', '--target=browser', `--format=${format}`];
      execFileSync('bun', [...args, `--outfile=${outfile}`], { stdio: ['ignore', 'ignore', 'inherit'] });
      return readFileSync(outfile, 'utf8');
    };
    const loader = bundle('loader.ts', 'iife', 'loader.js');
    const script = bundle('panel.tsx', 'esm', 'panel.js');
    const style = bundle('panel.css', 'esm', 'panel.css');
    const size = (text: string): number => gzipSync(text, { level: 9 }).length;
    const named = (text: string, ext: string): string =>
      `panel.${createHash('sha256').update(text).digest('hex').slice(0, 16)}.${ext}`;
    const built: Built = {
      loader: 'loader.js',
      script: named(script, 'js'),
      style: named(style, 'css'),
      sizes: { loader: size(loader), panel: size(script) + size(style) },
    };
    if (built.sizes.loader > LOADER_MAX_BYTES || built.sizes.panel > PANEL_MAX_BYTES) {
      throw new Error(`the widget is over its limits (design 21.2): ${JSON.stringify(built.sizes)}`);
    }
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, built.loader), loader);
    writeFileSync(join(out, built.script), script);
    writeFileSync(join(out, built.style), style);
    writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(built, null, 2)}\n`);
    return built;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const out = resolve(process.argv[2] ?? join(import.meta.dirname, '../dist'));
  const { sizes } = build(out);
  console.log(`the chat widget is in ${out}: loader ${sizes.loader} bytes, panel ${sizes.panel} bytes, compressed`);
}
