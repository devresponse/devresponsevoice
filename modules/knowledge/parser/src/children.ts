// Each file in a child process (7.7 "Parser service"; 12 "Hostile files"): started with
// `node:child_process` (never `Bun.spawn`) on the parent's own runtime, `process.execPath`, with an
// environment holding only PATH, the file on stdin, JSON on stdout up to a byte cap, and plain pipes,
// no IPC channel. A timer kills it with SIGKILL; a watchdog reading its resident memory from /proc
// kills it past the cap. The container's own memory limit is the backstop.
//
// Bun loads a `.env` file from the working directory into a child's environment by itself, so a Bun
// child gets `--no-env-file`, and every child runs in this package's child folder, which holds none.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PARSER_LIMITS } from '@devresponse/voice-contracts';
import { WATCHDOG_INTERVAL_MS } from './limits.ts';

const CHILD_DIR = join(dirname(fileURLToPath(import.meta.url)), 'child');
/** The child's entry: reads a frame, answers one job. */
export const CHILD_ENTRY = join(CHILD_DIR, 'main.ts');

export interface ChildLimits {
  timeoutMs: number;
  memoryBytes: number;
  outputBytes: number;
}

/**
 * How a child ended:
 * - `answered`: it wrote its answer (stdout, as text) and exited;
 * - `timer` or `watchdog`: the parser killed it (a kill, contracts Q16);
 * - `output`: it wrote past the output cap and was killed: `content_too_large`, not a kill;
 * - `crashed`: it died without an answer, by a signal or an exit code of its own (QUESTIONS.md Q9).
 */
export type ChildEnd =
  | { end: 'answered'; stdout: string }
  | { end: 'timer' | 'watchdog' | 'output' }
  | { end: 'crashed'; detail: string };

/** What a run may change, for tests only: another entry file, or other limits (README, "Tests"). */
export interface ChildOverride {
  entry?: string;
  limits?: Partial<ChildLimits>;
}

/** Whether the parent runs on Bun: the child runs on the same runtime (brief, "Each file in a child"). */
function onBun(): boolean {
  return typeof (process.versions as Record<string, string | undefined>).bun === 'string';
}

/** The environment a child gets: PATH and nothing else (7.7 "Each file"). */
export function childEnvironment(): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' };
}

export function runChild(input: Uint8Array, limits: ChildLimits, override: ChildOverride = {}): Promise<ChildEnd> {
  const entry = override.entry ?? CHILD_ENTRY;
  const effective = { ...limits, ...override.limits };
  const args = onBun() ? ['--no-env-file', entry] : [entry];
  const child = spawn(process.execPath, args, {
    cwd: CHILD_DIR,
    env: childEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: false,
  });

  return new Promise<ChildEnd>((resolve) => {
    let settled: ChildEnd | null = null;
    const out: Buffer[] = [];
    let outBytes = 0;
    let errTail = '';
    const kill = (end: ChildEnd): void => {
      settled ??= end;
      child.kill('SIGKILL');
    };

    const timer = setTimeout(() => kill({ end: 'timer' }), effective.timeoutMs);
    const watchdog = setInterval(() => {
      const rss = residentBytes(child.pid);
      if (rss !== null && rss > effective.memoryBytes) kill({ end: 'watchdog' });
    }, WATCHDOG_INTERVAL_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > effective.outputBytes) kill({ end: 'output' });
      else out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errTail = (errTail + chunk.toString('utf8')).slice(-2000);
    });
    // A child that dies before it read the whole file closes the pipe: its end says why.
    child.stdin.on('error', () => {});
    child.on('error', (error) => kill({ end: 'crashed', detail: error.message }));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearInterval(watchdog);
      if (settled === null) {
        const stdout = Buffer.concat(out).toString('utf8');
        settled =
          stdout.trim() !== '' && signal === null
            ? { end: 'answered', stdout }
            : { end: 'crashed', detail: `exit ${code ?? signal}: ${errTail.trim().slice(-500)}` };
      }
      resolve(settled);
    });
    child.stdin.end(input);
  });
}

/** A process's resident memory from /proc, in bytes; null when it can't be read (it ended, or no /proc). */
export function residentBytes(pid: number | undefined): number | null {
  if (pid === undefined) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    return match === null ? null : Number(match[1]) * 1024;
  } catch {
    return null;
  }
}

/** The memory cap for a request: its `memoryMb`, never above PARSER_LIMITS.CHILD_MEMORY_MAX_BYTES (QUESTIONS.md Q10). */
export function memoryCap(memoryMb: number): number {
  return Math.min(memoryMb * 1_000_000, PARSER_LIMITS.CHILD_MEMORY_MAX_BYTES);
}
