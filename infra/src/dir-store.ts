// A local copy of the deletion log as a `DeletionLogSource`: the restore runbook copies the bucket
// to a folder (`rclone copy`, infra/runbook.md) and the replay reads it from there, so the restore
// needs no storage key on the machine that runs it beyond the copy's.

import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { DeletionLogSource } from './deletion-log.ts';

function walk(root: string, dir: string, out: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(root, full, out);
    else out.push(relative(root, full).split(sep).join('/'));
  }
}

export function directoryLogSource(root: string): DeletionLogSource {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`the deletion log copy ${root} is not a folder`);
  }
  return {
    async *list(prefix: string) {
      const keys: string[] = [];
      walk(root, root, keys);
      for (const key of keys) if (key.startsWith(prefix)) yield { key };
    },
    async get(key: string) {
      if (key.split('/').includes('..')) throw new Error(`not a key of the log: ${key}`);
      const path = join(root, ...key.split('/'));
      if (!existsSync(path)) return null;
      return Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
    },
  };
}
