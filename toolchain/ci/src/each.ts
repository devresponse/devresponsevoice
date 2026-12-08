// `bun toolchain/ci/src/each.ts <script>`: runs a package script in every workspace package that
// defines it (see scripts.ts). CI uses it for "openapi:check" on pull requests. Passes, with a
// note, while no package defines the script and F4's package does not exist. Once packages/api-kit
// exists, a missing "openapi:check" fails the step (scripts.ts, missingRequiredScript).

import { resolve } from 'node:path';
import { runEverywhere } from './scripts.ts';

const repo = resolve(import.meta.dirname, '../../..');

function main(script: string | undefined): number {
  if (!script) {
    console.error('Usage: bun toolchain/ci/src/each.ts <script>');
    return 2;
  }
  const count = runEverywhere(repo, script);
  console.log(count === 0 ? `No package defines "${script}" yet.` : `"${script}" passed in ${count} package(s).`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv[2]);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
