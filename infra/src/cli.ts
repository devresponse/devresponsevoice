// infra's commands, on Bun or Node 24:
//
//   bun infra/src/cli.ts replay --log <folder> --after <ISO time> [--apply]
//       Reads the copy of the deletion log in <folder> and replays, into DATABASE_URL, every deletion
//       logged after the restore point, from REPLAY_MARGIN_MS (10 minutes) before it. Without --apply
//       it only reports (infra/runbook.md, step 6).
//   bun infra/src/cli.ts r2
//       Writes infra/r2/*.json from src/r2.ts.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createDatabase } from '@devresponse/voice-db';
import { readDeletionLog, replayFrom } from './deletion-log.ts';
import { directoryLogSource } from './dir-store.ts';
import { R2_FILES, renderR2 } from './r2.ts';
import { replayDeletions } from './replay.ts';

const [command, ...rest] = process.argv.slice(2);

if (command === 'replay') {
  const { values } = parseArgs({
    args: rest,
    options: { log: { type: 'string' }, after: { type: 'string' }, apply: { type: 'boolean', default: false } },
  });
  if (!values.log || !values.after || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(values.after)) {
    process.stderr.write('usage: cli.ts replay --log <folder> --after 2026-12-09T14:05:00Z [--apply]\n');
    process.exit(2);
  }
  const entries = await readDeletionLog(directoryLogSource(values.log), replayFrom(new Date(values.after)));
  const db = createDatabase();
  try {
    const report = await replayDeletions(db, entries, { apply: values.apply });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!values.apply) process.stdout.write('dry run: nothing was written; run again with --apply\n');
  } finally {
    await db.destroy();
  }
} else if (command === 'r2') {
  for (const name of Object.keys(R2_FILES) as (keyof typeof R2_FILES)[]) {
    writeFileSync(fileURLToPath(new URL(`../r2/${name}`, import.meta.url)), renderR2(name));
    process.stdout.write(`wrote infra/r2/${name}\n`);
  }
} else {
  process.stderr.write('usage: cli.ts replay … | r2\n');
  process.exitCode = 2;
}
