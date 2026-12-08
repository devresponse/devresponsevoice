// Discovery (AGENTS.md rule 4; 20.5 F4): routes, jobs, migrations, environment variables and
// runbooks come from conventional files in each package, never from a central list.
//   src/routes.ts      exports `routes`, an OpenAPIHono router (or as its default export)
//   src/jobs.ts        exports `jobs`, the package's job definitions (F5 runs them)
//   migrations/*.sql   named <UTC timestamp>_<package>_<what>.sql (rule 5; F2's runner applies them)
//   src/env.ts         exports `EnvSchema`, a Zod object of the variables the package reads
//   runbook.md         the package's runbook (W1-OPS indexes them)
// Product packages live under apps/ and packages/ (the root package.json's workspaces); the
// toolchain and the phase 0 scripts are not part of the service and are never discovered.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ApiEnv } from '@devresponse/voice-api-kit';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { z } from 'zod';

/** The repository root, from this file's place in it. */
export const REPO_ROOT = resolve(import.meta.dirname, '../../..');

/** The workspace folders that hold product code (root package.json `workspaces`). */
const PRODUCT_PREFIXES = ['apps/', 'packages/'];

/** A migration file name: `<UTC timestamp>_<package>_<what>.sql` (AGENTS.md rule 5). */
export const MIGRATION_NAME = /^(\d{14})_([a-z0-9-]+)_([a-z0-9_]+)\.sql$/;

export interface DiscoveredPackage {
  /** The package's name, such as @devresponse/voice-agents. */
  name: string;
  /** Its folder, relative to the root, such as packages/agents. */
  path: string;
  dir: string;
}

function workspacePatterns(root: string): string[] {
  const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { workspaces?: string[] };
  return (json.workspaces ?? []).filter((pattern) => PRODUCT_PREFIXES.some((prefix) => pattern.startsWith(prefix)));
}

/** Folders matching a workspace pattern of the form `a/b` or `a/*` (the only forms the root uses). */
function expand(root: string, pattern: string): string[] {
  if (!pattern.endsWith('/*')) return [pattern];
  const base = pattern.slice(0, -2);
  const dir = join(root, base);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => statSync(join(dir, entry)).isDirectory())
    .map((entry) => `${base}/${entry}`);
}

/** Every product package, in a stable order (by path). */
export function productPackages(root: string = REPO_ROOT): DiscoveredPackage[] {
  const seen = new Map<string, DiscoveredPackage>();
  for (const pattern of workspacePatterns(root)) {
    for (const path of expand(root, pattern)) {
      const file = join(root, path, 'package.json');
      if (!existsSync(file) || seen.has(path)) continue;
      const json = JSON.parse(readFileSync(file, 'utf8')) as { name?: string };
      if (typeof json.name !== 'string') continue;
      seen.set(path, { name: json.name, path, dir: join(root, path) });
    }
  }
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path));
}

async function importIfExists(pkg: DiscoveredPackage, file: string): Promise<Record<string, unknown> | null> {
  const full = join(pkg.dir, file);
  if (!existsSync(full)) return null;
  return (await import(pathToFileURL(full).href)) as Record<string, unknown>;
}

function isRouter(value: unknown): value is OpenAPIHono<ApiEnv> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'openAPIRegistry' in value &&
    'routes' in value &&
    typeof (value as { fetch?: unknown }).fetch === 'function'
  );
}

export interface DiscoveredRouter {
  package: string;
  router: OpenAPIHono<ApiEnv>;
}

/** Every package's `src/routes.ts` router. Throws for a `routes.ts` that exports none. */
export async function discoverRouters(packages: readonly DiscoveredPackage[]): Promise<DiscoveredRouter[]> {
  const out: DiscoveredRouter[] = [];
  for (const pkg of packages) {
    const module = await importIfExists(pkg, 'src/routes.ts');
    if (module === null) continue;
    const router = module.routes ?? module.default;
    if (!isRouter(router)) {
      throw new Error(`${pkg.path}/src/routes.ts must export \`routes\`, an OpenAPIHono router (AGENTS.md rule 4)`);
    }
    out.push({ package: pkg.name, router });
  }
  return out;
}

export interface DiscoveredEnv {
  package: string;
  schema: z.ZodObject;
}

function isZodObject(value: unknown): value is z.ZodObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    'shape' in value &&
    typeof (value as { safeParse?: unknown }).safeParse === 'function'
  );
}

/** Every package's `src/env.ts` schema. Throws for an `env.ts` that exports no `EnvSchema` object. */
export async function discoverEnv(packages: readonly DiscoveredPackage[]): Promise<DiscoveredEnv[]> {
  const out: DiscoveredEnv[] = [];
  for (const pkg of packages) {
    const module = await importIfExists(pkg, 'src/env.ts');
    if (module === null) continue;
    if (!isZodObject(module.EnvSchema)) {
      throw new Error(`${pkg.path}/src/env.ts must export \`EnvSchema\`, a Zod object (AGENTS.md rule 4)`);
    }
    out.push({ package: pkg.name, schema: module.EnvSchema });
  }
  return out;
}

export interface DiscoveredJobs {
  package: string;
  jobs: unknown;
}

/** Every package's `src/jobs.ts` export `jobs`. Their shape is F5's (the jobs library); this only finds them. */
export async function discoverJobs(packages: readonly DiscoveredPackage[]): Promise<DiscoveredJobs[]> {
  const out: DiscoveredJobs[] = [];
  for (const pkg of packages) {
    const module = await importIfExists(pkg, 'src/jobs.ts');
    if (module === null) continue;
    if (!('jobs' in module)) throw new Error(`${pkg.path}/src/jobs.ts must export \`jobs\` (AGENTS.md rule 4)`);
    out.push({ package: pkg.name, jobs: module.jobs });
  }
  return out;
}

export interface DiscoveredMigration {
  package: string;
  /** Relative to the root. */
  file: string;
  name: string;
}

/**
 * Every package's `migrations/*.sql`, in the order they apply: by file name, whose UTC timestamp
 * comes first. Throws for a name that breaks rule 5, or two files with the same name.
 */
export function discoverMigrations(
  packages: readonly DiscoveredPackage[],
  root: string = REPO_ROOT,
): DiscoveredMigration[] {
  const out: DiscoveredMigration[] = [];
  for (const pkg of packages) {
    const dir = join(pkg.dir, 'migrations');
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.sql'))) {
      if (!MIGRATION_NAME.test(name)) {
        throw new Error(
          `${pkg.path}/migrations/${name}: name it <UTC timestamp>_<package>_<what>.sql (AGENTS.md rule 5)`,
        );
      }
      out.push({ package: pkg.name, file: relative(root, join(dir, name)), name });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  for (let i = 1; i < out.length; i += 1) {
    if (out[i]?.name === out[i - 1]?.name) throw new Error(`two migrations are named ${out[i]?.name}`);
  }
  return out;
}

/** Every package's `runbook.md`, relative to the root. */
export function discoverRunbooks(packages: readonly DiscoveredPackage[], root: string = REPO_ROOT): string[] {
  return packages
    .filter((pkg) => existsSync(join(pkg.dir, 'runbook.md')))
    .map((pkg) => relative(root, join(pkg.dir, 'runbook.md')));
}
