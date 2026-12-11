// Runs a program found on PATH, the same way on Linux, macOS and Windows.
//
// On Windows a program installed by npm (`npm install --global @railway/cli`) is a `.cmd` shim, which
// `spawnSync` can't start without a shell: Node refuses `.cmd` and `.bat` files (EINVAL) and finds no
// `railway` without an extension (ENOENT). `windowsCommand` looks the program up through PATH and
// PATHEXT, starts an `.exe` directly, and starts a `.cmd` or `.bat` through `cmd.exe` with each
// argument quoted. The prototype passes only names, IDs and flags; a secret goes through stdin.

import { win32 } from 'node:path';

export interface Command {
  file: string;
  args: string[];
  /** Pass the arguments to cmd.exe as written: they are quoted already. */
  verbatim: boolean;
}

/** cmd.exe reads these even inside double quotes, so an argument holding one is refused. */
const UNSAFE_FOR_CMD = /["%!\r\n]/;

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
      if (!/\.(bat|cmd)$/i.test(file)) return { file, args: [...args], verbatim: false };
      for (const arg of [file, ...args]) {
        if (UNSAFE_FOR_CMD.test(arg)) throw new Error(`Can't pass ${JSON.stringify(arg)} to ${file} through cmd.exe.`);
      }
      const line = [file, ...args].map((arg) => `"${arg}"`).join(' ');
      return { file: env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
    }
  }
  // Not found: let spawnSync report ENOENT, which the deploy command turns into a hint.
  return { file: program, args: [...args], verbatim: false };
}

/** The command to start: unchanged except on Windows. */
export function commandFor(
  program: string,
  args: readonly string[],
  platform: string,
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean,
): Command {
  if (platform !== 'win32') return { file: program, args: [...args], verbatim: false };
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
