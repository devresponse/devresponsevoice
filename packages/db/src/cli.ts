// `bun src/cli.ts migrate`: applies db/migrations to DATABASE_MIGRATE_URL, or without it to
// DATABASE_DIRECT_URL or DATABASE_URL, under the runner's advisory lock and
// honouring `-- voice:no-transaction` (migrations.ts). With APP_LOGIN set, it then sets up that login
// as the app's: granted the roles the app switches to, never their rights (db/README.md, "The app
// login"); with APP_LOGIN_PASSWORD too, it creates the login, or sets its password, first. db/apply.sh
// runs this command.
// `bun src/cli.ts types`: rewrites src/schema/*.ts from the database at DATABASE_URL, which must be
// built from db/migrations (codegen.ts).
// Both run on Node 24 too: `node packages/db/src/cli.ts migrate`.

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRepoRoot } from '@devresponse/voice-core';
import { writeTypes } from './codegen.ts';
import { directUrl, env } from './env.ts';
import { discoverMigrations, migrate, setUpAppLogin } from './migrations.ts';

const command = process.argv[2];

if (command === 'migrate') {
  const values = env.read();
  const url = values.DATABASE_MIGRATE_URL ?? directUrl(values);
  const applied = await migrate(url, discoverMigrations(), {
    onApplied: (m) => process.stdout.write(`applied ${m.path}\n`),
  });
  process.stdout.write(`${applied.length} migration${applied.length === 1 ? '' : 's'} applied\n`);
  // Read here, not in env.ts: only this command reads them, never the edge or the runner.
  const login = process.env.APP_LOGIN;
  if (login !== undefined && login !== '') {
    const password = process.env.APP_LOGIN_PASSWORD;
    await setUpAppLogin(url, login, password === undefined || password === '' ? {} : { password });
    process.stdout.write(`app login ${login} may switch to the Voice roles\n`);
  }
} else if (command === 'types') {
  const written = await writeTypes(directUrl(env.read()), fileURLToPath(new URL('./schema', import.meta.url)));
  // Formatted as the rest of the repository, so `biome ci` passes on a fresh run.
  const root = findRepoRoot();
  execFileSync(join(root, 'node_modules/.bin/biome'), ['check', '--write', ...written], { cwd: root, stdio: 'ignore' });
  process.stdout.write(`wrote ${written.length} files in packages/db/src/schema\n`);
} else {
  process.stderr.write('usage: cli.ts migrate | types\n');
  process.exitCode = 2;
}
