// Package scripts are discovered, not listed (AGENTS.md rule 4): CI runs a script by name in every
// workspace package that defines it, in workspace-layout.json order. F4 adds "generate" (the
// OpenAPI document, then the client built from it) and "openapi:check" (the breaking-change diff).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ScriptPackage {
  path: string;
  name: string;
}

interface LayoutFile {
  packages: ScriptPackage[];
}

export function packagesWithScript(root: string, script: string): ScriptPackage[] {
  const layout = JSON.parse(readFileSync(join(root, 'workspace-layout.json'), 'utf8')) as LayoutFile;
  return layout.packages.filter((pkg) => {
    const file = join(root, pkg.path, 'package.json');
    if (!existsSync(file)) return false;
    const json = JSON.parse(readFileSync(file, 'utf8')) as { scripts?: Record<string, unknown> };
    return typeof json.scripts?.[script] === 'string';
  });
}

export function run(command: string, args: readonly string[], cwd: string): void {
  console.log(`$ ${command} ${args.join(' ')}${cwd === process.cwd() ? '' : `   (in ${cwd})`}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
}

/** Runs `bun run <script>` in each package that has it. Returns how many ran. */
export function runEverywhere(root: string, script: string): number {
  const packages = packagesWithScript(root, script);
  for (const pkg of packages) run('bun', ['run', script], join(root, pkg.path));
  return packages.length;
}
