// `bun src/cli.ts migrate`: applies db/migrations to DATABASE_URL.
// `bun src/cli.ts types`: rewrites src/schema/*.ts from the database at DATABASE_URL, which must be
// built from db/migrations (codegen.ts).
// Both run on Node 24 too: `node packages/db/src/cli.ts migrate`.

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRepoRoot } from '@devresponse/voice-core';
import { writeTypes } from './codegen.ts';
import { env } from './env.ts';
import { discoverMigrations, migrate } from './migrations.ts';

const command = process.argv[2];

if (command === 'migrate') {
  const { DATABASE_URL } = env.read();
  const applied = await migrate(DATABASE_URL, discoverMigrations(), {
    onApplied: (m) => process.stdout.write(`applied ${m.path}\n`),
  });
  process.stdout.write(`${applied.length} migration${applied.length === 1 ? '' : 's'} applied\n`);
} else if (command === 'types') {
  const { DATABASE_URL } = env.read();
  const written = await writeTypes(DATABASE_URL, fileURLToPath(new URL('./schema', import.meta.url)));
  // Formatted as the rest of the repository, so `biome ci` passes on a fresh run.
  const root = findRepoRoot();
  execFileSync(join(root, 'node_modules/.bin/biome'), ['check', '--write', ...written], { cwd: root, stdio: 'ignore' });
  process.stdout.write(`wrote ${written.length} files in packages/db/src/schema\n`);
} else {
  process.stderr.write('usage: cli.ts migrate | types\n');
  process.exitCode = 2;
}
