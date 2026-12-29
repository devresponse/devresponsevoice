// Starts apps/server in every role on the runtime running this script and checks /healthz
// (F1 done-when: "an empty service builds and starts in every role on both runtimes"). The edge,
// the runner and the chat need a migrated database to start, so each start of one first applies the
// migrations to the database it gets (packages/db `migrate`, as Railway's pre-deploy command does).
//   bun toolchain/ci/src/smoke.ts     node toolchain/ci/src/smoke.ts

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { type Env, readCheckEnv, serverEnv } from './env.ts';

export const ROLES = ['edge', 'runner', 'parser', 'chat'] as const;
const repo = resolve(import.meta.dirname, '../../..');
const entry = resolve(repo, 'apps/server/src/main.ts');
const migrateCli = resolve(repo, 'packages/db/src/cli.ts');

/** The roles that open the database at start. */
export const ROLES_WITH_DATABASE: readonly string[] = ['edge', 'runner', 'chat'];

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (typeof address === 'object' && address ? done(address.port) : fail(new Error('no port'))));
    });
  });
}

async function waitForHealth(port: number, child: ChildProcess, timeoutMs: number): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the server exited with code ${child.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return await res.json();
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no healthy answer within ${timeoutMs} ms: ${String(lastError)}`);
}

/**
 * What to do about a migration run that failed because the database was migrated with other copies
 * of the baselines (db/migrations): while the module baselines are a first build they are edited in
 * place (db/README.md), so a database kept from an earlier build refuses them. Null for any other
 * failure.
 */
export function staleDatabaseHint(output: string): string | null {
  if (!/changed after it was applied|was applied but its file is gone/.test(output)) return null;
  return 'the database in DATABASE_URL was migrated with other copies of db/migrations: give the smoke a new, empty database (DROP DATABASE … WITH (FORCE); CREATE DATABASE …) and run it again';
}

/**
 * Applies every package's migrations to the database in `env` (DATABASE_URL), on `runtime`. Resolves
 * once they are applied; rejects with the command's output otherwise, and with what to do when the
 * database holds another build's baselines (`staleDatabaseHint`).
 */
export async function migrateDatabase(runtime: string, env: Env): Promise<void> {
  const child = spawn(runtime, [migrateCli, 'migrate'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    output += String(chunk);
  });
  const [code] = (await once(child, 'exit')) as [number | null];
  if (code !== 0) {
    const hint = staleDatabaseHint(output);
    throw new Error(`the migrations failed (exit ${code})${hint === null ? '' : `: ${hint}`}:\n${output}`);
  }
}

/**
 * Starts the server in a role and returns what /healthz answers. The server gets this process's
 * environment and the values in apps/server/check-env.json (./env.ts); `own` replaces this
 * process's environment in tests. Before the edge or the runner starts, the migrations are applied
 * to the database it gets.
 */
export async function smokeRole(
  role: string,
  runtime: string = process.execPath,
  own: Env = process.env,
): Promise<unknown> {
  const port = await freePort();
  if (ROLES_WITH_DATABASE.includes(role)) {
    try {
      await migrateDatabase(runtime, serverEnv(own, readCheckEnv(repo), role, port));
    } catch (error) {
      throw new Error(`${role}: ${(error as Error).message}`);
    }
  }
  const child = spawn(runtime, [entry], {
    cwd: repo,
    env: serverEnv(own, readCheckEnv(repo), role, port),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    output += String(chunk);
  });
  try {
    return await waitForHealth(port, child, 15_000);
  } catch (error) {
    throw new Error(`${role}: ${(error as Error).message}\n${output}`);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
  }
}

async function main(): Promise<number> {
  const runtime = typeof process.versions.bun === 'string' ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
  let failed = 0;
  for (const role of ROLES) {
    try {
      const health = await smokeRole(role);
      console.log(`ok   ${role} on ${runtime}: ${JSON.stringify(health)}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${role} on ${runtime}: ${(error as Error).message}`);
    }
  }
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
