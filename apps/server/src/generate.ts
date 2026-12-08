// `bun run generate` (AGENTS.md, "Self-registering scripts"): writes the OpenAPI document
// (apps/server/openapi.json) and the API client (packages/api-client) from the routes. The merge bot
// runs it on main after each merge and commits the result; a pull request never commits either.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findRepoRoot } from '@devresponse/voice-core';
import { CLIENT_DIR, clientFiles } from './client.ts';
import { buildDocument, documentText, OPENAPI_FILE } from './document.ts';

export async function generate(root: string = findRepoRoot()): Promise<string[]> {
  const document = await buildDocument(root);
  writeFileSync(join(root, OPENAPI_FILE), documentText(document));
  const clientDir = join(root, CLIENT_DIR);
  rmSync(join(clientDir, 'src'), { recursive: true, force: true });
  const written = [OPENAPI_FILE];
  for (const [path, content] of Object.entries(await clientFiles(document))) {
    const file = join(clientDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    written.push(`${CLIENT_DIR}/${path}`);
  }
  return written;
}

if (import.meta.main) {
  const written = await generate();
  console.log(`Wrote:\n${written.join('\n')}`);
}
