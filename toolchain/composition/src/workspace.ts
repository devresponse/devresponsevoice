// Finds the workspace packages the way Bun does: the root package.json "workspaces" globs, each
// matching folder that holds a package.json. Only "dir" and "dir/*" patterns are supported, which
// is all the root uses; anything else is reported instead of guessed.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const DependencyMap = z.record(z.string(), z.string()).optional();

export const PackageJsonSchema = z.looseObject({
  name: z.string().optional(),
  private: z.boolean().optional(),
  license: z.string().optional(),
  workspaces: z.array(z.string()).optional(),
  dependencies: DependencyMap,
  devDependencies: DependencyMap,
  peerDependencies: DependencyMap,
  optionalDependencies: DependencyMap,
});
export type PackageJson = z.infer<typeof PackageJsonSchema>;

export function readPackageJson(dir: string): PackageJson {
  return PackageJsonSchema.parse(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')));
}

export interface WorkspacePackage {
  /** Relative to the repository root, with forward slashes. */
  path: string;
  json: PackageJson;
}

export interface Workspace {
  globs: string[];
  packages: WorkspacePackage[];
  unsupportedGlobs: string[];
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

/**
 * Expands a workspace glob as Bun does for the shapes this repository uses: a plain folder, or a
 * folder followed by one or more whole `*` segments (packages/*, or modules/ then two stars). Anything else
 * is unsupported (null).
 */
export function expandGlob(repo: string, glob: string): string[] | null {
  if (!glob.includes('*')) return isDirectory(join(repo, glob)) ? [glob] : [];
  const parts = glob.split('/');
  const first = parts.indexOf('*');
  if (
    first <= 0 ||
    parts.slice(first).some((part) => part !== '*') ||
    parts.slice(0, first).some((p) => p.includes('*'))
  )
    return null;
  let found = [parts.slice(0, first).join('/')];
  for (let level = first; level < parts.length; level += 1) {
    const next: string[] = [];
    for (const parent of found) {
      if (!isDirectory(join(repo, parent))) continue;
      for (const entry of readdirSync(join(repo, parent), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== 'node_modules') next.push(`${parent}/${entry.name}`);
      }
    }
    found = next;
  }
  return found.sort();
}

export function discoverWorkspace(repo: string): Workspace {
  const globs = readPackageJson(repo).workspaces ?? [];
  const seen = new Set<string>();
  const packages: WorkspacePackage[] = [];
  const unsupportedGlobs: string[] = [];
  for (const glob of globs) {
    const dirs = expandGlob(repo, glob);
    if (dirs === null) {
      unsupportedGlobs.push(glob);
      continue;
    }
    for (const dir of dirs) {
      if (seen.has(dir) || !existsSync(join(repo, dir, 'package.json'))) continue;
      seen.add(dir);
      packages.push({ path: dir, json: readPackageJson(join(repo, dir)) });
    }
  }
  packages.sort((a, b) => a.path.localeCompare(b.path));
  return { globs, packages, unsupportedGlobs };
}

/** Whether a folder would be a workspace member if it held a package.json. */
export function coveredByGlobs(globs: readonly string[], path: string): boolean {
  const pathParts = path.split('/');
  return globs.some((glob) => {
    if (!glob.includes('*')) return glob === path;
    const parts = glob.split('/');
    if (parts.length !== pathParts.length) return false;
    return parts.every((part, i) => (part === '*' ? (pathParts[i] ?? '') !== '' : part === pathParts[i]));
  });
}

export function declaredDependencies(json: PackageJson): Map<string, string> {
  const all = new Map<string, string>();
  for (const map of [json.dependencies, json.devDependencies, json.peerDependencies, json.optionalDependencies]) {
    for (const [name, range] of Object.entries(map ?? {})) all.set(name, range);
  }
  return all;
}
