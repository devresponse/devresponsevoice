// Discovery (AGENTS.md rule 4; 20.5 F4): routes, jobs and runbooks come from conventional files in
// each package, never from a central list.
//   src/routes.ts      exports `routes`, an OpenAPIHono router (or as its default export)
//   src/jobs.ts        exports `jobs`, the package's job definitions (F5 runs them)
//   src/consumers.ts   exports `consumers`, the module events it applies (the event relay runs them)
//   runbook.md         the package's runbook (W1-OPS indexes them)
// The workspace's packages, the environment declarations (`src/env.ts`) and the service folders come
// from @devresponse/voice-core; migrations from @devresponse/voice-db. The toolchain and the phase 0
// scripts are not part of the service and are never discovered.

import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ApiEnv } from '@devresponse/voice-api-kit';
import { findRepoRoot, listPackages, SERVICE_FOLDERS, type WorkspacePackage } from '@devresponse/voice-core';
import type { OpenAPIHono } from '@hono/zod-openapi';

/** The workspace packages the service is built from: those under core's SERVICE_FOLDERS, by path. */
export function servicePackages(root: string = findRepoRoot()): WorkspacePackage[] {
  return listPackages(root).filter((pkg) => SERVICE_FOLDERS.some((folder) => pkg.path.startsWith(folder)));
}

async function importIfExists(pkg: WorkspacePackage, file: string): Promise<Record<string, unknown> | null> {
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
export async function discoverRouters(packages: readonly WorkspacePackage[]): Promise<DiscoveredRouter[]> {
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

export interface DiscoveredJobs {
  package: string;
  jobs: unknown;
}

/** Every package's `src/jobs.ts` export `jobs`. Their shape is F5's (the jobs library); this only finds them. */
export async function discoverJobs(packages: readonly WorkspacePackage[]): Promise<DiscoveredJobs[]> {
  const out: DiscoveredJobs[] = [];
  for (const pkg of packages) {
    const module = await importIfExists(pkg, 'src/jobs.ts');
    if (module === null) continue;
    if (!('jobs' in module)) throw new Error(`${pkg.path}/src/jobs.ts must export \`jobs\` (AGENTS.md rule 4)`);
    out.push({ package: pkg.name, jobs: module.jobs });
  }
  return out;
}

export interface DiscoveredConsumers {
  package: string;
  consumers: unknown;
}

/** Every package's `src/consumers.ts` export `consumers`: the module events it applies (the relay's). */
export async function discoverConsumers(packages: readonly WorkspacePackage[]): Promise<DiscoveredConsumers[]> {
  const out: DiscoveredConsumers[] = [];
  for (const pkg of packages) {
    const module = await importIfExists(pkg, 'src/consumers.ts');
    if (module === null) continue;
    if (!('consumers' in module)) throw new Error(`${pkg.path}/src/consumers.ts must export \`consumers\``);
    out.push({ package: pkg.name, consumers: module.consumers });
  }
  return out;
}

/** Every package's `runbook.md`, relative to the root. */
export function discoverRunbooks(packages: readonly WorkspacePackage[], root: string = findRepoRoot()): string[] {
  return packages
    .filter((pkg) => existsSync(join(pkg.dir, 'runbook.md')))
    .map((pkg) => relative(root, join(pkg.dir, 'runbook.md')));
}
