// The parser role's own rules (7.7 "Parser service"): its private endpoints answer 400 for parameters
// the schemas refuse, before reading the file; a deploying parser finishes the file in hand and takes
// no new one; pdf.js and mammoth are past their known CVEs, with no older pdf.js anywhere in
// node_modules (7.7 "Versions").

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { findRepoRoot } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { LocalDocumentExtractor } from '../src/client.ts';
import { PARSE_REQUEST_HEADER } from '../src/protocol.ts';
import { startHarness } from './harness.ts';

const LIMITS = {
  timeoutMs: 10_000,
  ocrPageTimeoutMs: 10_000,
  memoryMb: 512,
  maxPages: 10,
  maxChars: 10_000,
  maxImagePixels: 16_000_000,
};
const FILE = new TextEncoder().encode('Open daily from 9 to 5');

/** Compares dotted versions: negative when a is older. */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

describe('the parser role', () => {
  it('answers 400 for a request without parameters, or with limits the schema refuses', async () => {
    const harness = await startHarness();
    try {
      const post = (header: string | null) =>
        fetch(`${harness.url}/extract`, {
          method: 'POST',
          headers: header === null ? {} : { [PARSE_REQUEST_HEADER]: header },
          body: FILE,
        });
      expect((await post(null)).status).toBe(400);
      expect((await post('not json')).status).toBe(400);
      expect((await post(JSON.stringify({ type: 'txt', langs: [], limits: { ...LIMITS, timeoutMs: 0 } }))).status).toBe(
        400,
      );
      expect((await post(JSON.stringify({ type: 'exe', langs: [], limits: LIMITS }))).status).toBe(400);
    } finally {
      await harness.close();
    }
  });

  it('finishes the file in hand once draining, and refuses new files with 503 (7.7 "Limits")', async () => {
    const harness = await startHarness();
    try {
      const extractor = new LocalDocumentExtractor({ url: harness.url, fetch: harness.fetch });
      const inHand = extractor.extract({ bytes: FILE, type: 'txt', langs: [] }, LIMITS);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const drained = harness.parser.drain();
      expect((await inHand).ok).toBe(true);
      await drained;
      await expect(extractor.extract({ bytes: FILE, type: 'txt', langs: [] }, LIMITS)).rejects.toMatchObject({
        name: 'VendorError',
        kind: 'unavailable',
      });
      await expect(extractor.check()).rejects.toMatchObject({ name: 'VendorError', kind: 'unavailable' });
    } finally {
      await harness.close();
    }
  });

  it('answers every call with VendorError unavailable when no parser URL is set (brief, "Settings")', async () => {
    const extractor = new LocalDocumentExtractor({ url: null });
    await expect(extractor.check()).rejects.toMatchObject({
      name: 'VendorError',
      kind: 'unavailable',
      adapter: 'local',
    });
    await expect(extractor.extract({ bytes: FILE, type: 'txt', langs: [] }, LIMITS)).rejects.toMatchObject({
      kind: 'unavailable',
    });
  });

  it('runs pdf.js 6.2.108 or later, with no older pdf.js in node_modules, and mammoth 1.11.0 or later (7.7 "Versions")', async () => {
    const { getResolvedPDFJS } = await import('unpdf');
    const pdfjs = (await getResolvedPDFJS()) as unknown as { version: string };
    expect(compareVersions(pdfjs.version, '6.2.108')).toBeGreaterThanOrEqual(0);

    const require = createRequire(import.meta.url);
    const mammoth = JSON.parse(readFileSync(require.resolve('mammoth/package.json'), 'utf8')) as { version: string };
    expect(compareVersions(mammoth.version, '1.11.0')).toBeGreaterThanOrEqual(0);

    const old: string[] = [];
    for (const found of pdfjsCopies(join(findRepoRoot(), 'node_modules'))) {
      if (compareVersions(found.version, '6.2.108') < 0) old.push(`${found.path} ${found.version}`);
    }
    expect(old).toEqual([]);
  });
});

/** Every pdfjs-dist package under node_modules, Bun's store included (unpdf's bundled build is checked above). */
function pdfjsCopies(root: string): Array<{ path: string; version: string }> {
  const out: Array<{ path: string; version: string }> = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 6) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(path).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      if (name === 'pdfjs-dist') {
        const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) as { version: string };
        out.push({ path, version: pkg.version });
      } else if (name === 'node_modules' || name.startsWith('@') || name.startsWith('.') || depth < 2) {
        visit(path, depth + 1);
      }
    }
  };
  visit(root, 0);
  return out;
}
