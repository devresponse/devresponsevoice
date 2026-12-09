// The environment the checks give the server they start (smoke.ts on this machine, image.ts in a
// container). The server's own configuration decides what it needs at start, and F4 and F2 own
// that, not this folder. So the names and the values the checks use come from two places a
// package owner can reach without editing toolchain/ci:
//   1. apps/server/check-env.json, an optional file F4 owns: { "NAME": "value for the checks" }.
//      It holds values for local and CI checks only, never a secret.
//   2. This process's environment, which wins over the file. CI sets DATABASE_URL there.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Relative to the repository root. */
export const CHECK_ENV_FILE = 'apps/server/check-env.json';

/** Forwarded into a container even when CHECK_ENV_FILE does not name them. */
export const ALWAYS_FORWARDED: readonly string[] = ['DATABASE_URL'];

/** The name a container uses for the machine that runs it, where CI's Postgres listens. */
export const CONTAINER_HOST = 'host.docker.internal';

export type Env = Record<string, string | undefined>;

/** The values in CHECK_ENV_FILE; none when the file does not exist. Throws when it is malformed. */
export function readCheckEnv(root: string): Record<string, string> {
  const file = join(root, CHECK_ENV_FILE);
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${CHECK_ENV_FILE} must hold one JSON object of names and string values`);
  }
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') throw new Error(`${CHECK_ENV_FILE}: the value of ${name} must be a string`);
    values[name] = value;
  }
  return values;
}

/**
 * The environment of a server started on this machine: everything this process has (PATH, the
 * pinned time zone data, DATABASE_URL in CI), the file's values for names this process lacks, and
 * the role and port of this run, which win over both.
 */
export function serverEnv(own: Env, fromFile: Record<string, string>, role: string, port: number): Env {
  return { ...fromFile, ...definedOnly(own), ROLE: role, PORT: String(port) };
}

function definedOnly(env: Env): Record<string, string> {
  const defined: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined) defined[name] = value;
  return defined;
}

/**
 * The variables of a server started in a container: the names in the file and in
 * ALWAYS_FORWARDED, each with this process's value when it has one and the file's otherwise.
 * Nothing else of this machine's environment enters the container. A value that points at this
 * machine (localhost or 127.0.0.1 as a URL's host) is rewritten to CONTAINER_HOST, because inside
 * the container those names mean the container itself.
 */
export function containerEnv(own: Env, fromFile: Record<string, string>, role: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of [...Object.keys(fromFile), ...ALWAYS_FORWARDED]) {
    const value = own[name] ?? fromFile[name];
    if (value !== undefined)
      result[name] = value.replace(/(:\/\/(?:[^/@]*@)?)(?:localhost|127\.0\.0\.1)(?=[:/]|$)/, `$1${CONTAINER_HOST}`);
  }
  return { ...result, ROLE: role };
}

/**
 * The `docker run` arguments that apply the migrations from the image, as Railway's pre-deploy
 * command does (infra/railway/migrate.sh), before the edge and the runner start: both need a
 * migrated database. `env` is a role's container environment; the migrations read DATABASE_URL.
 */
export function migrateArgs(image: string, env: Record<string, string>): string[] {
  const variables = Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
  return [
    'run',
    '--rm',
    ...variables,
    '--add-host',
    `${CONTAINER_HOST}:host-gateway`,
    '--entrypoint',
    'sh',
    image,
    '/app/infra/railway/migrate.sh',
  ];
}

/** The `docker run` arguments that start the image in a role with the checks' environment. */
export function dockerRunArgs(image: string, env: Record<string, string>): string[] {
  const variables = Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
  return ['run', '-d', ...variables, '--add-host', `${CONTAINER_HOST}:host-gateway`, '-p', '127.0.0.1::8080', image];
}
