// `bun src/cli.ts migrate`: applies every package's pending migrations to DATABASE_URL.
// `bun src/cli.ts spec`: writes SCHEMA.md from the schema spec.
// `bun src/cli.ts drift`: lists where the migrated database at DATABASE_URL and the spec differ
// (spec/drift.ts), and exits 1 when they do.
// All run on Node 24 too: `node packages/db/src/cli.ts migrate`.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { env } from './env.ts';
import { discoverMigrations, migrate } from './migrations.ts';
import { schemaDrift } from './spec/drift.ts';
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
} else if (command === 'drift') {
  const { DATABASE_URL } = env.read();
  const differences = await schemaDrift(DATABASE_URL);
  for (const line of differences) process.stdout.write(`${line}\n`);
  process.stdout.write(
    differences.length === 0 ? 'the spec matches the database\n' : `${differences.length} differences\n`,
  );
  if (differences.length > 0) process.exitCode = 1;
} else {
  process.stderr.write('usage: cli.ts migrate | spec | drift\n');
  process.exitCode = 2;
}
