// Which DevResponse Kit commit the prototype job builds (.github/workflows/prototype.yml), written as
// `repository=…`, `commit=…` and `source=…` lines for $GITHUB_OUTPUT:
//   - every run but the daily one: the commit pinned in infra/railway/prototype-kit.json, which is
//     what main publishes and Railway runs;
//   - the daily run (EVENT=schedule): the kit's newest commit on main, so a kit change that would
//     break the prototype shows before anyone moves the pin (docs/deployment/railway-prototype.md).
//   EVENT=<github.event_name> bun toolchain/ci/src/prototype-kit.ts
// Imports only node: modules: it runs before nothing else is checked.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PIN_FILE = 'infra/railway/prototype-kit.json';
const COMMIT = /^[0-9a-f]{40}$/;

export interface KitPin {
  repository: string;
  commit: string;
}

/** The pin, refused unless it names the kit's repository on GitHub and a full commit. */
export function readPin(root: string): KitPin {
  const pin = JSON.parse(readFileSync(join(root, PIN_FILE), 'utf8')) as Partial<KitPin>;
  if (pin.repository !== 'https://github.com/devresponse/devresponsekit.git') {
    throw new Error(`${PIN_FILE}: repository must be https://github.com/devresponse/devresponsekit.git`);
  }
  if (typeof pin.commit !== 'string' || !COMMIT.test(pin.commit)) {
    throw new Error(`${PIN_FILE}: commit must be a full 40-character commit hash`);
  }
  return { repository: pin.repository, commit: pin.commit };
}

/** The commit `git ls-remote` names for refs/heads/main. */
export function newestCommit(lsRemote: string): string {
  const line = lsRemote.split('\n').find((l) => l.endsWith('\trefs/heads/main'));
  const commit = line?.split('\t')[0] ?? '';
  if (!COMMIT.test(commit)) throw new Error("git ls-remote named no commit for the kit's main");
  return commit;
}

export function kitToBuild(event: string, root: string, lsRemote: (repository: string) => string): string {
  const pin = readPin(root);
  const daily = event === 'schedule';
  const commit = daily ? newestCommit(lsRemote(pin.repository)) : pin.commit;
  return [`repository=${pin.repository}`, `commit=${commit}`, `source=${daily ? 'main' : 'pinned'}`].join('\n');
}

if (import.meta.main) {
  const root = join(import.meta.dirname, '../../..');
  const lsRemote = (repository: string): string => {
    const result = spawnSync('git', ['ls-remote', repository, 'refs/heads/main'], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ls-remote ${repository} failed: ${result.stderr.trim()}`);
    return result.stdout;
  };
  process.stdout.write(`${kitToBuild(process.env.EVENT ?? '', root, lsRemote)}\n`);
}
