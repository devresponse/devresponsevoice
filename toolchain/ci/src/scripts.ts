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

/**
 * F4's package (design 20.2). F4's card (design 20.5) requires the OpenAPI generator and the
 * OpenAPI diff in CI, so once this package exists the scripts in REQUIRED_WITH_API_KIT must exist
 * too (QUESTIONS.md in this folder, Q1).
 */
export const API_KIT_PACKAGE = 'packages/api-kit';

/** The scripts at least one package must define from the moment F4's package exists. */
export const REQUIRED_WITH_API_KIT: readonly string[] = ['generate', 'openapi:check'];

/**
 * Null when no package has to define `script` yet, or one does. Otherwise why the script is
 * required and missing, so a step that would run it fails where it used to pass with a note.
 */
export function missingRequiredScript(root: string, script: string): string | null {
  if (!REQUIRED_WITH_API_KIT.includes(script)) return null;
  if (!existsSync(join(root, API_KIT_PACKAGE, 'package.json'))) return null;
  if (packagesWithScript(root, script).length > 0) return null;
  return `No package defines "${script}", and ${API_KIT_PACKAGE} exists: F4's card (design 20.5) requires the script. Add it to the "scripts" of the package that owns it, spelled exactly "${script}".`;
}

export function run(command: string, args: readonly string[], cwd: string): void {
  console.log(`$ ${command} ${args.join(' ')}${cwd === process.cwd() ? '' : `   (in ${cwd})`}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
}

/**
 * Runs `bun run <script>` in each package that has it. Returns how many ran. Throws when the
 * script is required by now and no package defines it (missingRequiredScript).
 */
export function runEverywhere(root: string, script: string): number {
  const missing = missingRequiredScript(root, script);
  if (missing !== null) throw new Error(missing);
  const packages = packagesWithScript(root, script);
  for (const pkg of packages) run('bun', ['run', script], join(root, pkg.path));
  return packages.length;
}
