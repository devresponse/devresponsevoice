// `bun src/cli.ts migrate`: applies every package's pending migrations to DATABASE_URL.
// `bun src/cli.ts spec`: writes SCHEMA.md from the schema spec.
// Both run on Node 24 too: `node packages/db/src/cli.ts migrate`.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { env } from './env.ts';
import { discoverMigrations, migrate } from './migrations.ts';
import { renderSchema } from './spec/render.ts';

const command = process.argv[2];

if (command === 'migrate') {
  const { DATABASE_URL } = env.read();
  const applied = await migrate(DATABASE_URL, discoverMigrations(), {
    onApplied: (m) => process.stdout.write(`applied ${m.path}\n`),
  });
  process.stdout.write(`${applied.length} migration${applied.length === 1 ? '' : 's'} applied\n`);
} else if (command === 'spec') {
  writeFileSync(fileURLToPath(new URL('../SCHEMA.md', import.meta.url)), renderSchema());
  process.stdout.write('wrote packages/db/SCHEMA.md\n');
} else {
  process.stderr.write('usage: cli.ts migrate | spec\n');
  process.exitCode = 2;
}
