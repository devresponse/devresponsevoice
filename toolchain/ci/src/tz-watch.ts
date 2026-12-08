// Fails when a tz release newer than the pinned one is published as ICU files, so somebody updates
// toolchain/ci/tz (runbook "Updating the time zone data"). The weekly workflow
// .github/workflows/tz-watch.yml lists the release folders and pipes their names in, one per line:
//   gh api repos/unicode-org/icu-data/contents/tzdata/icunew --jq '.[].name' | bun toolchain/ci/src/tz-watch.ts

import { readFileSync } from 'node:fs';
import { newerReleases, TZ_VERSION } from './tz.ts';

function main(): number {
  const names = readFileSync(0, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (names.length === 0) {
    console.error('No release names on standard input: the list of releases could not be read.');
    return 2;
  }
  if (!names.includes(TZ_VERSION)) {
    console.error(
      `The pinned release ${TZ_VERSION} is not in the list, so the list is not the one this script expects.`,
    );
    return 2;
  }
  const newer = newerReleases(TZ_VERSION, names);
  if (newer.length === 0) {
    console.log(`tz ${TZ_VERSION} is the newest release among ${names.length} folder(s).`);
    return 0;
  }
  console.error(
    `Newer time zone data exists: ${newer.join(', ')} (pinned: ${TZ_VERSION}). Read what changed for Canada and the United States and update toolchain/ci/tz (toolchain/ci/runbook.md, "Updating the time zone data").`,
  );
  return 1;
}

if (import.meta.main) process.exitCode = main();
