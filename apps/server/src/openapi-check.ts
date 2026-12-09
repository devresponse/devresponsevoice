// `bun run openapi:check` (AGENTS.md, "Self-registering scripts"; 10.8): compares the document on
// main, apps/server/openapi.json as the merge bot last wrote it, with the one this checkout
// generates, and fails on a breaking change inside /v1 (openapi-diff.ts). Pull requests never commit
// the document, so in CI the file on disk is always main's. Before the merge bot first writes it
// there is nothing to compare with, and the check passes with a note. Only the operations a router
// implements are compared: one that answers 501 has never served a client (QUESTIONS.md Q9).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { routeKey } from '@devresponse/voice-api-kit';
import { findRepoRoot } from '@devresponse/voice-core';
import { buildApi, OPENAPI_FILE } from './document.ts';
import { breakingChanges, type OpenApiLike } from './openapi-diff.ts';

export async function openapiCheck(root: string = findRepoRoot()): Promise<{ ok: boolean; lines: string[] }> {
  const file = join(root, OPENAPI_FILE);
  if (!existsSync(file)) {
    return {
      ok: true,
      lines: [
        `${OPENAPI_FILE} is not on main yet: nothing to compare with. The merge bot writes it after the first merge.`,
      ],
    };
  }
  const base = JSON.parse(readFileSync(file, 'utf8')) as OpenApiLike;
  const { document, implemented } = await buildApi(root);
  let skipped = 0;
  const changes = breakingChanges(base, document as unknown as OpenApiLike, {
    compares: (method, path) => {
      const compared = implemented.has(routeKey(method, path));
      if (!compared) skipped += 1;
      return compared;
    },
  });
  if (changes.length === 0) {
    return {
      ok: true,
      lines: [`No breaking change to /v1 against main (${skipped} operation(s) that answer 501 not compared).`],
    };
  }
  return {
    ok: false,
    lines: [
      `${changes.length} breaking change(s) to /v1 against main (design 10.4: a breaking change means /v2):`,
      ...changes.map((change) => `  ${change}`),
    ],
  };
}

if (import.meta.main) {
  const result = await openapiCheck();
  for (const line of result.lines) (result.ok ? console.log : console.error)(line);
  if (!result.ok) process.exitCode = 1;
}
