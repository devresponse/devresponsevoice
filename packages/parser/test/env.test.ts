// The parser holds no secret (7.7 "Where": no database URL, no storage or model keys; 12 "Hostile
// files"): the variables any package declares for the `parser` role are only those listed here, none
// of them secret, and each child's environment holds only PATH (7.7 "Each file").

import { discoverEnv, findRepoRoot } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { childEnvironment } from '../src/children.ts';
import { LocalDocumentExtractor } from '../src/client.ts';
import { env } from '../src/env.ts';
import { ENV_CHILD, startHarness } from './harness.ts';

/** Every variable the parser role may read, and why it is no secret. */
const PARSER_VARIABLES: Readonly<Record<string, string>> = {
  LOG_LEVEL: 'the lowest level written to the log (core)',
  VOICE_VERSION: 'the build the copy runs, which it logs at start (core)',
};

const LIMITS = {
  timeoutMs: 10_000,
  ocrPageTimeoutMs: 10_000,
  memoryMb: 512,
  maxPages: 10,
  maxChars: 10_000,
  maxImagePixels: 16_000_000,
};

describe('the parser holds no secret', () => {
  it('reads no variable but those listed, none of them secret (7.7 "Where")', async () => {
    const declared = (await discoverEnv(findRepoRoot()))
      .filter((found) => found.declaration.roles.includes('parser'))
      .flatMap((found) => Object.keys(found.declaration.vars));
    expect(declared.filter((name) => PARSER_VARIABLES[name] === undefined)).toEqual([]);
  });

  it('declares its URL for the edge and the runner only, and optional', () => {
    expect([...env.roles].sort()).toEqual(['edge', 'runner']);
    expect(env.read({}).PARSER_URL).toBeUndefined();
  });

  it('gives a child an environment holding only PATH (7.7 "Each file")', async () => {
    expect(Object.keys(childEnvironment())).toEqual(['PATH']);
    const previous = process.env.VOICE_TEST_MARKER;
    process.env.VOICE_TEST_MARKER = 'marker';
    const harness = await startHarness();
    try {
      const extractor = new LocalDocumentExtractor({ url: harness.url, fetch: harness.fetch });
      const seen = await harnessWithEntry(harness, extractor);
      expect(seen).toBe('PATH');
    } finally {
      if (previous === undefined) delete process.env.VOICE_TEST_MARKER;
      else process.env.VOICE_TEST_MARKER = previous;
      await harness.close();
    }
  });
});

async function harnessWithEntry(
  harness: Awaited<ReturnType<typeof startHarness>>,
  extractor: LocalDocumentExtractor,
): Promise<string> {
  harness.nextChild({ entry: ENV_CHILD });
  const result = await extractor.extract({ bytes: new TextEncoder().encode('x'), type: 'txt', langs: [] }, LIMITS);
  if (!result.ok) throw new Error(`expected the environment's names, got ${result.code}`);
  return result.pages[0]?.text ?? '';
}
