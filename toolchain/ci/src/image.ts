// Checks a built image (F1 done-when: "an empty service builds and starts in every role on both
// runtimes"): the image's migrations apply (Railway's pre-deploy command), then each role starts,
// answers /healthz on the expected runtime and stops cleanly on SIGTERM; the image refuses to start
// without ROLE; the OCR data is in place; the runtime reads the pinned time zone data (./tz.ts);
// nothing runs as root.
//   docker build --build-arg RUNTIME=bun -t voice:bun .  &&  bun toolchain/ci/src/image.ts voice:bun bun

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { containerEnv, dockerRunArgs, migrateArgs, readCheckEnv } from './env.ts';
import { ROLES } from './smoke.ts';
import { CANARY_SCRIPT, TZ_CANARY, TZ_VERSION } from './tz.ts';

const repo = resolve(import.meta.dirname, '../../..');

export const OCR_FILES = ['eng.traineddata.gz', 'fra.traineddata.gz'] as const;

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function docker(args: readonly string[]): Run {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

async function health(port: string, timeoutMs: number): Promise<{ role?: string; runtime?: string }> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return (await res.json()) as { role?: string; runtime?: string };
      last = new Error(`HTTP ${res.status}`);
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no healthy answer within ${timeoutMs} ms: ${String(last)}`);
}

async function checkRole(image: string, runtime: string, role: string): Promise<string | null> {
  // The container gets the role and the checks' environment (./env.ts), such as DATABASE_URL.
  const started = docker(dockerRunArgs(image, containerEnv(process.env, readCheckEnv(repo), role)));
  if (started.status !== 0) return `${role}: docker run failed: ${started.stderr}`;
  const id = started.stdout;
  try {
    const port = docker(['port', id, '8080/tcp']).stdout.split('\n')[0]?.split(':').pop() ?? '';
    const body = await health(port, 30_000);
    if (body.role !== role || body.runtime !== runtime) {
      return `${role}: /healthz said ${JSON.stringify(body)}; expected role ${role} on ${runtime}`;
    }
    if (role === 'edge' || role === 'chat') {
      // The website chat's files are built into the image (Dockerfile).
      const loader = await fetch(`http://127.0.0.1:${port}/chat/v1/loader.js`);
      if (!loader.ok) return `${role}: /chat/v1/loader.js answered ${loader.status}; expected the chat widget's loader`;
    }
    docker(['stop', '--time', '10', id]);
    const exit = docker(['wait', id]).stdout;
    if (exit !== '0') return `${role}: exited with ${exit} after SIGTERM; expected a clean stop (0)`;
    console.log(`ok   ${role}: ${JSON.stringify(body)}, stopped cleanly`);
    return null;
  } catch (error) {
    return `${role}: ${(error as Error).message}\n${docker(['logs', id]).stderr}`;
  } finally {
    docker(['rm', '--force', id]);
  }
}

export async function checkImage(image: string, runtime: string): Promise<string[]> {
  const failures: string[] = [];
  // The edge and the runner open the database at start, as on Railway after its pre-deploy command.
  const migrated = docker(migrateArgs(image, containerEnv(process.env, readCheckEnv(repo), 'migrate')));
  if (migrated.status !== 0) {
    failures.push(
      `the migrations failed in the image (exit ${migrated.status}): ${migrated.stderr || migrated.stdout}`,
    );
    return failures;
  }
  console.log(`ok   migrations: ${migrated.stdout.split('\n').at(-1) ?? ''}`);
  for (const role of ROLES) {
    const failure = await checkRole(image, runtime, role);
    if (failure) failures.push(failure);
  }

  const noRole = docker(['run', '--rm', image]);
  if (noRole.status === 0 || !noRole.stderr.includes('ROLE')) {
    failures.push(`started without ROLE (exit ${noRole.status}); it must refuse and name ROLE`);
  } else console.log('ok   refuses to start without ROLE');

  const ocr = docker(['run', '--rm', '--entrypoint', 'ls', image, '/opt/ocr']);
  const missing = OCR_FILES.filter((file) => !ocr.stdout.split('\n').includes(file));
  if (missing.length > 0) failures.push(`OCR data missing from /opt/ocr: ${missing.join(', ')}`);
  else console.log(`ok   OCR data: ${OCR_FILES.join(', ')}`);

  const tz = docker(['run', '--rm', '--entrypoint', runtime, image, '-e', CANARY_SCRIPT]);
  if (tz.stdout !== TZ_CANARY.offset) {
    failures.push(
      `${TZ_CANARY.zone} at ${TZ_CANARY.at} is ${JSON.stringify(tz.stdout || tz.stderr)} in the image; tz ${TZ_VERSION} says ${TZ_CANARY.offset} (ICU_TIMEZONE_FILES_DIR=/opt/icu-tz)`,
    );
  } else console.log(`ok   time zone data: tz ${TZ_VERSION} (${TZ_CANARY.zone} ${TZ_CANARY.offset})`);

  const uid = docker(['run', '--rm', '--entrypoint', 'id', image, '-u']).stdout;
  if (uid === '0' || uid === '') failures.push(`runs as uid ${JSON.stringify(uid)}; expected a non-root user`);
  else console.log(`ok   runs as uid ${uid}`);

  return failures;
}

async function main(image: string | undefined, runtime: string | undefined): Promise<number> {
  if (!image || (runtime !== 'bun' && runtime !== 'node')) {
    console.error('Usage: bun toolchain/ci/src/image.ts <image> <bun|node>');
    return 2;
  }
  const failures = await checkImage(image, runtime);
  for (const failure of failures) console.error(`FAIL ${failure}`);
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv[2], process.argv[3]);
