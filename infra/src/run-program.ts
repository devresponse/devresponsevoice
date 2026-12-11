// Runs a program found on PATH, the same way on Linux, macOS and Windows, never through a shell.
//
// On Windows, `npm install --global @railway/cli` puts a `railway.cmd` shim on PATH, which `spawnSync`
// can't start without a shell (Node refuses `.cmd` and `.bat` files), and finds no `railway` without
// an extension. The package also downloads the CLI itself, `railway.exe`, into its `bin` folder beside
// the shim's `node_modules`. `windowsCommand` looks the program up through PATH and PATHEXT and starts
// an `.exe` directly, or, for npm's shim, the `.exe` the shim would start.

import { win32 } from 'node:path';

export interface Command {
  file: string;
  args: string[];
}

/** The npm package that installs each program the prototype runs, for finding its .exe behind a shim. */
const NPM_PACKAGES: Record<string, string> = { railway: '@railway/cli' };

export function windowsCommand(
  program: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean,
): Command {
  const path = env.PATH ?? env.Path ?? '';
  const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  for (const dir of path.split(';').filter(Boolean)) {
    for (const ext of extensions) {
      const file = win32.join(dir, `${program}${ext.toLowerCase()}`);
      if (!exists(file)) continue;
      if (/\.(exe|com)$/i.test(file)) return { file, args: [...args] };
      const pkg = NPM_PACKAGES[program];
      const native =
        pkg === undefined ? null : win32.join(dir, 'node_modules', ...pkg.split('/'), 'bin', `${program}.exe`);
      if (native !== null && exists(native)) return { file: native, args: [...args] };
      throw new Error(
        `Found ${file}, which can only run through a shell, and no ${program}.exe beside it. Reinstall the Railway CLI (npm install --global @railway/cli), or install its .exe with Scoop or from its releases page.`,
      );
    }
  }
  // Not found: let spawnSync report ENOENT, which the deploy command turns into a hint.
  return { file: program, args: [...args] };
}

/** The command to start: unchanged except on Windows. */
export function commandFor(
  program: string,
  args: readonly string[],
  platform: string,
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean,
): Command {
  if (platform !== 'win32') return { file: program, args: [...args] };
  return windowsCommand(program, args, env, exists);
}

/** A clear hint when a package isn't installed, or null for any other error. */
export function installHint(error: unknown): string | null {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  const missing = /Cannot find (?:module|package) '([^']+)'/.exec(message ?? '')?.[1];
  if (code !== 'ERR_MODULE_NOT_FOUND' && missing === undefined) return null;
  return [
    `The repository's packages aren't installed${missing ? ` (${missing} is missing)` : ''}.`,
    'Run `bun install` at the repository root, then run this command again.',
  ].join('\n');
}

/**
 * The environment to start a command with. Railway's IaC SDK checks the CLI's version by running
 * `process.env._ || "railway"` (railway/iac, `assertMinimumIacCliVersion`). A Unix shell sets `_` to
 * the program it started; Windows sets nothing, and Node can't start a bare `railway` there, so the
 * check fails on every Windows apply. Naming the resolved .exe in `_` lets it find the CLI.
 */
export function childEnv(
  run: Command,
  env: Record<string, string | undefined>,
  platform: string,
): Record<string, string | undefined> {
  if (platform !== 'win32' || !win32.isAbsolute(run.file)) return env;
  return { ...env, _: run.file };
}
