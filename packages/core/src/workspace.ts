// The workspace's packages, found the way Bun finds them: the root package.json "workspaces" globs,
// each matching folder that holds a package.json. Env schema discovery (config.ts) and migration
// discovery (@devresponse/voice-db) both start here, so a package registers itself by its files alone
// and nobody edits a central list (AGENTS.md rule 4). Only "dir" and "dir/*" patterns are supported,
// which is all the root uses; any other pattern throws instead of being guessed.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const RootPackageJsonSchema = z.looseObject({ workspaces: z.array(z.string()).optional() });
const PackageJsonSchema = z.looseObject({ name: z.string().min(1) });

export interface WorkspacePackage {
  /** The package's name, such as `@devresponse/voice-db`. */
  name: string;
  /** Its folder, relative to the repository root, with forward slashes, such as `packages/db`. */
  path: string;
  /** Its folder, absolute. */
  dir: string;
}

const NAME_PREFIX = '@devresponse/voice-';

/**
 * A package's short name: its npm name without `@devresponse/voice-`, such as `db`, `knowledge` or
 * `calls-setup`. Migration files carry it (`<timestamp>_<package>_<what>.sql`, AGENTS.md rule 5).
 */
export function shortName(name: string): string {
  return name.startsWith(NAME_PREFIX) ? name.slice(NAME_PREFIX.length) : name;
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

function isWorkspaceRoot(dir: string): boolean {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return false;
  const parsed = RootPackageJsonSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  return parsed.success && parsed.data.workspaces !== undefined;
}

/**
 * The repository root: the nearest folder at or above `from` whose package.json lists workspaces.
 * `from` defaults to this file's own folder, which is inside the repository on every machine and in
 * the image. Throws when there is none.
 */
export function findRepoRoot(from: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = resolve(from);
  for (;;) {
    if (isWorkspaceRoot(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no package.json with "workspaces" at or above ${from}`);
    dir = parent;
  }
}

function expandGlob(root: string, glob: string): string[] {
  if (!glob.includes('*')) return isDirectory(join(root, glob)) ? [glob] : [];
  const parts = glob.split('/');
  const fixed = parts.findIndex((part) => part === '*');
  if (
    fixed < 1 ||
    parts.slice(fixed).some((part) => part !== '*') ||
    parts.slice(0, fixed).some((p) => p.includes('*'))
  ) {
    throw new Error(`unsupported workspaces pattern "${glob}": only "dir", "dir/*" and "dir/*/*" are supported`);
  }
  let dirs = [parts.slice(0, fixed).join('/')];
  for (let depth = fixed; depth < parts.length; depth++) {
    dirs = dirs.flatMap((parent) =>
      isDirectory(join(root, parent))
        ? readdirSync(join(root, parent), { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules')
            .map((entry) => `${parent}/${entry.name}`)
        : [],
    );
  }
  return dirs;
}

/** Every workspace package under `root`, sorted by path. */
export function listPackages(root: string = findRepoRoot()): WorkspacePackage[] {
  const json = RootPackageJsonSchema.parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
  const seen = new Set<string>();
  const packages: WorkspacePackage[] = [];
  for (const glob of json.workspaces ?? []) {
    for (const path of expandGlob(root, glob)) {
      const dir = join(root, path);
      if (seen.has(path) || !existsSync(join(dir, 'package.json'))) continue;
      seen.add(path);
      const { name } = PackageJsonSchema.parse(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')));
      packages.push({ name, path, dir });
    }
  }
  return packages.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
